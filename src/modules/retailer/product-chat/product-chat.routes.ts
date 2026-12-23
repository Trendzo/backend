import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { allowanceOf } from '@/shared/allowance/principal.js';
import { consumeAllowance, withAllowance } from '@/shared/allowance/quota.js';
import { assertProductSlot } from '@/shared/allowance/limits.js';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '@/db/client.js';
import { productChatSessions, productListings, retailerAccounts } from '@/db/schema/index.js';
import type { ProductChatMessage } from '@/db/schema/product-chat.js';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { requirePermission } from '@/shared/permissions.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { newId } from '@/shared/ids.js';
import { ok } from '@/shared/http/envelope.js';
import { isTrustedMediaUrl } from '@/shared/storage/trusted-hosts.js';
import { cancel as cancelMockup, dismiss as dismissMockup } from '../bulk-mockups/bulk-mockups.controller.js';
import { getListingReadiness, patchListing } from '../listings/listings.controller.js';
import { PatchListingBody } from '../listings/listings.validators.js';
import { analyzePhotos, type AnalysisResult } from './analyze.js';
import { applyTurn } from './apply.js';
import { guideStateOf, loadGuideInput } from './context.js';
import { question } from './copy.js';
import { computePrompt } from './guide.js';
import { MockupBody, isActiveJob, queueSessionMockup, sessionMockupJob } from './mockups.js';
import { MAX_VOICE_BYTES, transcribeVoiceNote } from './transcribe.js';
import { ChatAction, type GuideField, type GuideState } from './types.js';
import { understand, type Understanding } from './understand.js';
import { buildView, listView } from './view.js';

type Auth = AccessTokenPayload;
type Session = typeof productChatSessions.$inferSelect;

const SessionParam = z.object({ id: z.string().min(1) });
const MessageBody = z.object({
  /** What the retailer typed, said, or — for a chip tap — the chip's label (shown in the log). */
  text: z.string().trim().max(4000).default(''),
  imageUrls: z.array(z.string().url()).max(20).default([])
    .refine((urls) => urls.every(isTrustedMediaUrl), 'Photos must be uploaded through the app first'),
  action: ChatAction.optional(),
}).refine((v) => v.text.length > 0 || v.imageUrls.length > 0 || !!v.action, 'Add a message or photo');
const AdoptMockupsBody = z.object({ imageUrls: z.array(z.string().url()).min(1).max(20) });

/** The lease outlives the model timeout, which outlives nothing: see `TurnRun.settle`. */
const TURN_LEASE_MS = 150_000;
const TURN_TIMEOUT_MS = 90_000;
const TURN_SETTLE_MS = 20_000;

/**
 * Tracks the work a turn has in flight so that, after a timeout abort, the route can wait for
 * it to actually stop before releasing the lease. Without this a "timed out" turn could keep
 * writing to the draft while the retailer's next message was already being processed.
 */
class TurnRun {
  private pending = new Set<Promise<unknown>>();
  constructor(readonly signal: AbortSignal) {}
  track<T>(work: () => Promise<T>): Promise<T> {
    const promise = work();
    this.pending.add(promise);
    const forget = () => { this.pending.delete(promise); };
    promise.then(forget, forget);
    return promise;
  }
  async settle(ms: number): Promise<void> {
    await Promise.race([
      Promise.allSettled([...this.pending]),
      new Promise((resolve) => setTimeout(resolve, ms)),
    ]);
  }
}
const turnOf = (config: RunnableConfig): TurnRun => {
  const turn = (config.configurable as { turn?: TurnRun } | undefined)?.turn;
  if (!turn) throw AppError.internal('Chat turn context missing');
  return turn;
};

const ChatState = Annotation.Root({
  auth: Annotation<Auth>(),
  session: Annotation<Session>(),
  message: Annotation<string>(),
  imageUrls: Annotation<string[]>(),
  action: Annotation<ChatAction | null>(),
  guide: Annotation<GuideState>(),
  listingId: Annotation<string | null>(),
  mockupJobId: Annotation<string | null>(),
  currentField: Annotation<GuideField>(),
  understood: Annotation<Understanding | null>(),
  analysis: Annotation<AnalysisResult | null>(),
  saved: Annotation<string[]>(),
  notes: Annotation<string[]>(),
  succeeded: Annotation<boolean>(),
  /** The product is already live: edits are staged, not written. */
  live: Annotation<boolean>(),
});
type ChatStateValue = typeof ChatState.State;

/** Node 1: work out what the retailer meant. Actions skip the model entirely. */
async function understandNode(state: ChatStateValue, config: RunnableConfig) {
  return turnOf(config).track(async () => {
    const { signal } = turnOf(config);
    const { input } = await loadGuideInput(state.auth, state.session, { mockupActive: false });
    const currentField = (state.guide.focus
      ? (state.guide.focus === 'description' ? 'name' : state.guide.focus) as GuideField
      : computePrompt(input).field);
    if (state.action) return { currentField, understood: null, analysis: null };
    const gallery = input.listing?.galleryUrls ?? [];
    // New photos: look at them together with the ones already on the draft, so "same item,
    // different colour" is judged across the whole set. A failed analysis must never fail the
    // turn: the plain chat flow below still works.
    let analysis: AnalysisResult | null = null;
    if (state.imageUrls.length && !state.live) {
      try {
        analysis = await analyzePhotos({ urls: [...gallery, ...state.imageUrls], signal });
      } catch (error) {
        if (signal.aborted) throw error;
        console.warn(`[product-chat] photo analysis failed, continuing without it: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (analysis && !state.message.trim()) return { currentField, understood: null, analysis };
    // With an analysis the photos were already read; the message is understood as text only.
    const toLookAt = analysis ? []
      : state.imageUrls.length ? state.imageUrls
        : !input.listing?.categoryId && gallery[0] ? [gallery[0]] : [];
    const understood = await understand({
      field: currentField, focus: state.guide.focus, history: state.session.messages,
      message: state.message, imageUrls: toLookAt, signal,
    });
    return { currentField, understood, analysis };
  });
}

/** Node 2: write the facts to the draft. */
async function applyNode(state: ChatStateValue, config: RunnableConfig) {
  return turnOf(config).track(async () => {
    const result = await applyTurn({
      auth: state.auth, sessionId: state.session.id, listingId: state.listingId, mockupJobId: state.mockupJobId,
      guide: state.guide, currentField: state.currentField, message: state.message, imageUrls: state.imageUrls,
      action: state.action, understood: state.understood, analysis: state.analysis, signal: turnOf(config).signal,
      stage: state.live,
    });
    return {
      listingId: result.listingId, mockupJobId: result.mockupJobId, guide: result.guide,
      saved: result.saved, notes: result.notes, succeeded: result.succeeded,
    };
  });
}

const graph = new StateGraph(ChatState)
  .addNode('understand', understandNode)
  .addNode('apply', applyNode)
  .addEdge(START, 'understand')
  .addEdge('understand', 'apply')
  .addEdge('apply', END)
  .compile();

async function owner(auth: Auth) {
  const retailer = await db.query.retailerAccounts.findFirst({ where: eq(retailerAccounts.id, auth.sub) });
  if (!retailer?.storeId) throw AppError.notFound('Create a store before starting a product chat');
  return retailer;
}

async function ownedSession(auth: Auth, id: string) {
  const retailer = await owner(auth);
  const session = await db.query.productChatSessions.findFirst({
    where: and(eq(productChatSessions.id, id), eq(productChatSessions.retailerId, auth.sub),
      eq(productChatSessions.storeId, retailer.storeId!)),
  });
  if (!session) throw AppError.notFound('Product chat not found');
  return session;
}

/**
 * Refuse while another turn owns the session; the lease expires by itself if a server died
 * mid-turn. Returns the row AS CLAIMED: reading the session before the claim can hand back a
 * stale `listingId` (the previous turn may finish in between) and make this turn create a
 * second draft.
 */
async function claimTurn(auth: Auth, id: string) {
  await ownedSession(auth, id); // ownership + 404 before touching the lease
  const lease = new Date(Date.now() + TURN_LEASE_MS);
  const [claimed] = await db.update(productChatSessions).set({ turnLockedUntil: lease })
    .where(and(eq(productChatSessions.id, id),
      or(isNull(productChatSessions.turnLockedUntil), lt(productChatSessions.turnLockedUntil, new Date()))))
    .returning();
  if (!claimed) {
    throw new AppError(409, ErrorCode.InvalidState,
      'Your previous message is still being processed. Wait a moment, then send again.');
  }
  return { session: claimed, lease };
}

/** Only the turn that holds the lease may release it. */
const releaseTurn = (id: string, lease: Date) =>
  db.update(productChatSessions).set({ turnLockedUntil: null })
    .where(and(eq(productChatSessions.id, id), eq(productChatSessions.turnLockedUntil, lease)));

/** Actions that change the draft must not interleave with a running chat turn. */
function assertNoTurnRunning(session: Session) {
  if (session.turnLockedUntil && session.turnLockedUntil.getTime() > Date.now()) {
    throw new AppError(409, ErrorCode.InvalidState, 'Your last message is still being processed. Try again in a moment.');
  }
}

const lockSession = (tx: Pick<typeof db, 'execute'>, id: string) =>
  tx.execute(sql`SELECT id FROM product_chat_sessions WHERE id = ${id} FOR UPDATE`);

/** Per-retailer voice-note limit: a transcript costs a model call. */
const VOICE_WINDOW_MS = 10 * 60_000;
const VOICE_MAX_PER_WINDOW = 20;
const voiceCalls = new Map<string, number[]>();
function assertVoiceQuota(retailerId: string) {
  const now = Date.now();
  const recent = (voiceCalls.get(retailerId) ?? []).filter((t) => now - t < VOICE_WINDOW_MS);
  if (recent.length >= VOICE_MAX_PER_WINDOW) {
    throw new AppError(429, ErrorCode.RateLimited,
      'You have sent many voice messages in a short time. Please type your message, or try again in a few minutes.');
  }
  voiceCalls.set(retailerId, [...recent, now]);
}

const routes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('retailer'));

  app.post('/product-chat/sessions', { preHandler: requirePermission('listings.create') }, async (req) => {
    const auth = getAuth(req);
    const retailer = await owner(auth);
    // A store at its tier's product cap cannot start another product: stop them before they type.
    const who = allowanceOf(req);
    if (who) await assertProductSlot(db, who);
    const [session] = await db.insert(productChatSessions).values({
      id: newId('pcs'), retailerId: auth.sub, storeId: retailer.storeId!,
      // The first question, so the app has something to show above the photo chips.
      messages: [{ role: 'assistant', text: question('photos', 'en', { issues: [] }), at: new Date().toISOString() }],
    }).returning();
    return ok(await buildView(auth, session!));
  });

  app.get('/product-chat/sessions', { preHandler: requirePermission('listings.view') }, async (req) => {
    const auth = getAuth(req);
    const retailer = await owner(auth);
    const sessions = await db.query.productChatSessions.findMany({
      where: and(eq(productChatSessions.retailerId, auth.sub), eq(productChatSessions.storeId, retailer.storeId!)),
      orderBy: [desc(productChatSessions.updatedAt)], limit: 20,
    });
    const ids = sessions.map((s) => s.listingId).filter((id): id is string => !!id);
    const listings = ids.length ? await db.query.productListings.findMany({
      where: inArray(productListings.id, ids), columns: { id: true, name: true, galleryUrls: true },
    }) : [];
    const byId = new Map(listings.map((l) => [l.id, l]));
    return ok(sessions.map((s) => listView(s, s.listingId ? byId.get(s.listingId) : null)));
  });

  app.get('/product-chat/sessions/:id', {
    preHandler: requirePermission('listings.view'), schema: { params: SessionParam },
  }, async (req) => {
    const auth = getAuth(req);
    const session = await ownedSession(auth, req.params.id);
    const { reply: _reply, ...view } = await buildView(auth, session);
    return ok(view);
  });

  app.post('/product-chat/sessions/:id/messages', {
    preHandler: [requirePermission('listings.create'), requirePermission('listings.edit')],
    schema: { params: SessionParam, body: MessageBody },
  }, async (req) => {
    const auth = getAuth(req);
    const { session, lease } = await claimTurn(auth, req.params.id);
    try {
      // Guest / unverified: a first draft needs a free product slot (surfaced as a 403, not a chat note),
      // and a model-backed turn spends one of the tier's chat turns. Chip taps are free.
      const who = allowanceOf(req);
      if (who && !session.listingId) await assertProductSlot(db, who);
      const costsAi = !req.body.action || !!req.body.text || req.body.imageUrls.length > 0;
      const refundTurn = costsAi ? await consumeAllowance(who, 'chat_turn') : async () => {};
      const linked = session.listingId
        ? await db.query.productListings.findFirst({ where: eq(productListings.id, session.listingId), columns: { status: true } })
        : null;
      // A live product keeps its chat open: edits are staged until the retailer confirms them.
      const live = !!session.publishedAt || linked?.status === 'active';

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TURN_TIMEOUT_MS);
      const turn = new TurnRun(controller.signal);
      let outcome: Pick<ChatStateValue, 'guide' | 'listingId' | 'mockupJobId' | 'saved' | 'notes' | 'succeeded'>;
      try {
        const result = await graph.invoke({
          auth, session, message: req.body.text, imageUrls: req.body.imageUrls, action: req.body.action ?? null,
          guide: guideStateOf(session), listingId: session.listingId, mockupJobId: session.mockupJobId,
          currentField: 'photos' as GuideField, understood: null, analysis: null, saved: [], notes: [], succeeded: true,
          live,
        }, { signal: controller.signal, configurable: { turn } });
        outcome = {
          guide: result.guide, listingId: result.listingId, mockupJobId: result.mockupJobId,
          saved: result.saved, notes: result.notes, succeeded: result.succeeded,
        };
      } catch (error) {
        const timedOut = controller.signal.aborted;
        if (!(error instanceof AppError) && !(error instanceof z.ZodError)) {
          req.log.error({ err: error, timedOut }, 'Product chat turn failed');
        }
        const message = error instanceof AppError ? error.message
          : error instanceof z.ZodError ? 'I could not save one of those values. Please check it and try again.'
          : timedOut ? 'That took too long to process. Your saved draft is safe. Please try again.'
          : 'I could not process that message just now. Your saved draft is safe. Please try again.';
        // A draft created earlier in this turn is already linked to the session; re-read it.
        const current = await ownedSession(auth, session.id);
        outcome = {
          guide: guideStateOf(current), listingId: current.listingId, mockupJobId: current.mockupJobId,
          saved: [], notes: [message], succeeded: false,
        };
      } finally {
        clearTimeout(timer);
        // After an abort, wait for in-flight writes to stop before the lease is released.
        if (controller.signal.aborted) await turn.settle(TURN_SETTLE_MS);
      }
      if (!outcome.succeeded) await refundTurn(); // a failed model turn does not burn a free turn

      const stateAfter: Session = {
        ...session, listingId: outcome.listingId, mockupJobId: outcome.mockupJobId, guideState: outcome.guide,
      };
      const view = await buildView(auth, stateAfter, outcome.succeeded,
        { saved: outcome.saved, notes: outcome.notes });
      const now = new Date().toISOString();
      const userText = req.body.text || (req.body.imageUrls.length ? `Added ${req.body.imageUrls.length} photo(s)` : 'Selected');
      const nextMessages: ProductChatMessage[] = [
        { role: 'user', text: userText, at: now, ...(req.body.imageUrls.length && { imageUrls: req.body.imageUrls }) },
        { role: 'assistant', text: view.reply ?? outcome.notes.join(' '), at: now },
      ];
      // Append to the freshest history under a short row lock (mockup actions also write messages).
      const updated = await db.transaction(async (tx) => {
        await lockSession(tx, session.id);
        const fresh = await tx.query.productChatSessions.findFirst({ where: eq(productChatSessions.id, session.id) });
        const [row] = await tx.update(productChatSessions).set({
          listingId: outcome.listingId ?? fresh?.listingId ?? session.listingId,
          mockupJobId: outcome.mockupJobId ?? fresh?.mockupJobId ?? session.mockupJobId,
          guideState: outcome.guide,
          messages: [...(fresh?.messages ?? session.messages), ...nextMessages].slice(-60),
          updatedAt: new Date(),
        }).where(eq(productChatSessions.id, session.id)).returning();
        return row!;
      });
      const { reply: _reply, ...rest } = view;
      return ok({ ...rest, messages: updated.messages });
    } finally {
      await releaseTurn(session.id, lease).catch((error) => req.log.error({ err: error }, 'Could not release chat turn'));
    }
  });

  app.post('/product-chat/sessions/:id/transcribe', {
    preHandler: [requirePermission('listings.create'), requirePermission('listings.edit')],
    schema: { params: SessionParam },
  }, async (req) => {
    const auth = getAuth(req);
    await ownedSession(auth, req.params.id);
    assertVoiceQuota(auth.sub);
    const file = await req.file({ limits: { fileSize: MAX_VOICE_BYTES } });
    if (!file) throw AppError.validation('Attach a voice recording to transcribe');
    const tooLarge = AppError.validation('That recording is too large. Keep voice messages under a minute.');
    const buffer = await file.toBuffer().catch(() => { throw tooLarge; });
    if (file.file.truncated) throw tooLarge;
    return ok(await withAllowance(allowanceOf(req), 'voice', () => transcribeVoiceNote(buffer, file.mimetype, req.log)));
  });

  app.post('/product-chat/sessions/:id/mockups', {
    preHandler: [requirePermission('listings.edit'), requirePermission('ai_catalog.generate')],
    schema: { params: SessionParam, body: MockupBody },
  }, async (req) => {
    const auth = getAuth(req);
    // Guest / unverified: one AI run of the tier's allowance, taken up front and refunded if the job could not be queued.
    const refundMockup = await consumeAllowance(allowanceOf(req), 'mockup');
    const updated = await db.transaction(async (tx) => {
      await lockSession(tx, req.params.id);
      const session = await ownedSession(auth, req.params.id);
      assertNoTurnRunning(session);
      const job = await queueSessionMockup({ auth, session, body: req.body });
      const guide = guideStateOf(session);
      const messages = [...session.messages, {
        role: 'assistant' as const,
        text: 'Mockup generation started. Review the results here before adding them to your product.',
        at: new Date().toISOString(),
      }].slice(-60);
      const [row] = await tx.update(productChatSessions).set({
        mockupJobId: job.id, messages, guideState: { ...guide, skipped: guide.skipped.filter((f) => f !== 'mockups') },
        updatedAt: new Date(),
      }).where(eq(productChatSessions.id, session.id)).returning();
      return row!;
    }).catch(async (error) => {
      await refundMockup();
      throw error;
    });
    const { reply: _reply, ...view } = await buildView(auth, updated);
    return ok(view);
  });

  app.post('/product-chat/sessions/:id/mockups/adopt', {
    preHandler: requirePermission('listings.edit'),
    schema: { params: SessionParam, body: AdoptMockupsBody },
  }, async (req) => {
    const auth = getAuth(req);
    const updated = await db.transaction(async (tx) => {
      await lockSession(tx, req.params.id);
      const session = await ownedSession(auth, req.params.id);
      assertNoTurnRunning(session);
      if (!session.listingId) {
        throw new AppError(409, ErrorCode.InvalidState, 'Add product details before adding mockups');
      }
      const job = await sessionMockupJob(session);
      if (!job || job.status !== 'ready') {
        throw new AppError(409, ErrorCode.InvalidState, 'Mockups are not ready for review yet');
      }
      const allowed = new Set(job.outputUrls);
      const selected = [...new Set(req.body.imageUrls)];
      if (selected.some((url) => !allowed.has(url))) throw AppError.validation('Choose images from this mockup set');
      const listing = await db.query.productListings.findFirst({
        where: and(eq(productListings.id, session.listingId), eq(productListings.storeId, session.storeId)),
      });
      if (!listing) throw AppError.notFound('Product draft not found');
      const gallery = [...new Set([...listing.galleryUrls, ...selected])];
      if (gallery.length > 20) {
        throw AppError.validation(`Choose at most ${20 - listing.galleryUrls.length} more photos, or remove existing photos first`);
      }
      await patchListing({ auth, id: listing.id, body: PatchListingBody.parse({ galleryUrls: gallery }) });
      await dismissMockup({ auth, id: job.id });
      const messages = [...session.messages, {
        role: 'assistant' as const,
        text: `Added ${selected.length} selected mockup${selected.length === 1 ? '' : 's'} to your product photos.`,
        at: new Date().toISOString(),
      }].slice(-60);
      const [row] = await tx.update(productChatSessions).set({
        mockupJobId: null, messages, updatedAt: new Date(),
      }).where(eq(productChatSessions.id, session.id)).returning();
      return row!;
    });
    const { reply: _reply, ...view } = await buildView(auth, updated);
    return ok(view);
  });

  app.delete('/product-chat/sessions/:id/mockups', {
    preHandler: requirePermission('ai_catalog.generate'), schema: { params: SessionParam },
  }, async (req) => {
    const auth = getAuth(req);
    const updated = await db.transaction(async (tx) => {
      await lockSession(tx, req.params.id);
      const session = await ownedSession(auth, req.params.id);
      assertNoTurnRunning(session);
      const job = await sessionMockupJob(session);
      if (!job) return session;
      if (job.status === 'processing') {
        throw new AppError(409, ErrorCode.InvalidState, 'Generation is already running. You can discard the result when it is ready.');
      }
      if (job.status === 'queued') await cancelMockup({ auth, id: job.id });
      else if (['ready', 'failed', 'cancelled'].includes(job.status)) await dismissMockup({ auth, id: job.id });
      const [row] = await tx.update(productChatSessions).set({ mockupJobId: null, updatedAt: new Date() })
        .where(eq(productChatSessions.id, session.id)).returning();
      return row!;
    });
    const { reply: _reply, ...view } = await buildView(auth, updated);
    return ok(view);
  });

  app.post('/product-chat/sessions/:id/publish', {
    preHandler: [requirePermission('listings.edit'), requirePermission('listings.publish')],
    schema: { params: SessionParam },
  }, async (req) => {
    const auth = getAuth(req);
    const session = await ownedSession(auth, req.params.id);
    assertNoTurnRunning(session);
    if (!session.listingId) throw AppError.validation('Add product details before publishing');
    if (!session.publishedAt) {
      const job = await sessionMockupJob(session);
      if (isActiveJob(job)) {
        throw new AppError(409, ErrorCode.InvalidState, 'Review or discard your generated mockups before publishing');
      }
      const readiness = (await getListingReadiness({ auth, id: session.listingId })).data;
      if (!readiness.canPublish) {
        throw new AppError(409, ErrorCode.CannotPublishIncomplete,
          'Complete the listed product details before publishing.', { issues: readiness.publishIssues });
      }
      // The listing goes live and the session is marked published in ONE transaction: a failure
      // between the two can no longer leave a live product whose chat still says "draft".
      await patchListing({
        auth, id: session.listingId, body: PatchListingBody.parse({ status: 'active' }),
        inTx: async (tx) => {
          await lockSession(tx, session.id);
          const fresh = await tx.query.productChatSessions.findFirst({ where: eq(productChatSessions.id, session.id) });
          await tx.update(productChatSessions).set({
            messages: [...(fresh?.messages ?? session.messages), {
              role: 'assistant' as const, text: 'Product published. It is now live.', at: new Date().toISOString(),
            }].slice(-60),
            publishedAt: new Date(), updatedAt: new Date(),
          }).where(eq(productChatSessions.id, session.id));
        },
      });
    }
    const { reply: _reply, ...view } = await buildView(auth, await ownedSession(auth, session.id));
    return ok(view);
  });

  /** Apply the edits staged on a live product (see `guide.pending`). */
  app.post('/product-chat/sessions/:id/changes/apply', {
    preHandler: [requirePermission('listings.edit')], schema: { params: SessionParam },
  }, async (req) => {
    const auth = getAuth(req);
    const { session, lease } = await claimTurn(auth, req.params.id);
    try {
      const guide = guideStateOf(session);
      const pending = guide.pending;
      if (!pending) throw new AppError(409, ErrorCode.InvalidState, 'There are no pending changes to apply');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TURN_TIMEOUT_MS);
      let result: Awaited<ReturnType<typeof applyTurn>>;
      try {
        result = await applyTurn({
          auth, sessionId: session.id, listingId: session.listingId, mockupJobId: session.mockupJobId,
          guide: { ...guide, pending: null }, currentField: 'review', message: '', imageUrls: pending.addPhotos,
          action: null, understood: null, analysis: null, signal: controller.signal, factsOverride: pending.facts,
        });
      } catch (error) {
        const message = error instanceof AppError ? error.message
          : controller.signal.aborted ? 'That took too long. Your pending changes are kept. Please try again.'
          : 'I could not apply the changes just now. Your pending changes are kept. Please try again.';
        if (!(error instanceof AppError)) req.log.error({ err: error }, 'Applying staged product changes failed');
        result = { listingId: session.listingId, mockupJobId: session.mockupJobId, guide, saved: [], notes: [message], succeeded: false };
      } finally {
        clearTimeout(timer);
      }
      const text = result.succeeded
        ? `Updated your live product: ${pending.summary.join('; ')}.${result.notes.length ? ` ${result.notes.join(' ')}` : ''}`
        : `${result.notes.join(' ')} Your pending changes are still here.`;
      const updated = await db.transaction(async (tx) => {
        await lockSession(tx, session.id);
        const fresh = await tx.query.productChatSessions.findFirst({ where: eq(productChatSessions.id, session.id) });
        const [row] = await tx.update(productChatSessions).set({
          guideState: result.succeeded ? result.guide : { ...guide, pending },
          mockupJobId: result.mockupJobId,
          messages: [...(fresh?.messages ?? session.messages), { role: 'assistant' as const, text, at: new Date().toISOString() }].slice(-60),
          updatedAt: new Date(),
        }).where(eq(productChatSessions.id, session.id)).returning();
        return row!;
      });
      const { reply: _reply, ...view } = await buildView(auth, updated, result.succeeded);
      return ok(view);
    } finally {
      await releaseTurn(session.id, lease).catch((error) => req.log.error({ err: error }, 'Could not release chat turn'));
    }
  });

  app.post('/product-chat/sessions/:id/changes/discard', {
    preHandler: [requirePermission('listings.edit')], schema: { params: SessionParam },
  }, async (req) => {
    const auth = getAuth(req);
    const updated = await db.transaction(async (tx) => {
      await lockSession(tx, req.params.id);
      const session = await ownedSession(auth, req.params.id);
      assertNoTurnRunning(session);
      const guide = guideStateOf(session);
      if (!guide.pending) return session;
      const [row] = await tx.update(productChatSessions).set({
        guideState: { ...guide, pending: null, focus: null },
        messages: [...session.messages, { role: 'assistant' as const, text: 'Discarded the pending changes. Your live product is unchanged.', at: new Date().toISOString() }].slice(-60),
        updatedAt: new Date(),
      }).where(eq(productChatSessions.id, session.id)).returning();
      return row!;
    });
    const { reply: _reply, ...view } = await buildView(auth, updated);
    return ok(view);
  });
};

export default routes;
