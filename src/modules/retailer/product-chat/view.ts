/**
 * What the app receives: the session, its messages, readiness, and — new — the prompt, i.e.
 * the single next question with its chips. The prompt is recomputed from the real draft
 * every time, never stored, so it can't go stale.
 */
import { eq } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { productListings } from '@/db/schema/index.js';
import type { productChatSessions } from '@/db/schema/product-chat.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { env } from '@/config/env.js';
import { loadGuideInput, guideStateOf } from './context.js';
import { buildDetected, buildDraft, buildGrid, type DraftView } from './draft.js';
import { acknowledgement, copyPreview, editQuestion, question } from './copy.js';
import { computePrompt, promptFor } from './guide.js';
import { isActiveJob, sessionMockupJob } from './mockups.js';
import type { GuideField, GuideState, ProductChatPrompt } from './types.js';

type Session = typeof productChatSessions.$inferSelect;
type Auth = AccessTokenPayload;
type Job = Awaited<ReturnType<typeof sessionMockupJob>>;

const MOCKUPS_PENDING = {
  code: 'mockups_pending', field: 'mockups',
  message: 'Review or discard your generated mockups before publishing',
};

/** Readiness as the app should see it: unfinished mockups block publishing. */
function withMockupBlock<T extends { canPublish: boolean; publishIssues: Array<{ code: string; field: string; message: string }> }>(
  readiness: T | null, job: Job,
): T | null {
  if (!readiness || !isActiveJob(job)) return readiness;
  return { ...readiness, canPublish: false, publishIssues: [...readiness.publishIssues, MOCKUPS_PENDING] };
}

/** Sizes, price and stock are one combined step, so editing any of them reopens the grid. */
const GRID_FIELDS = ['price', 'stock', 'sizes', 'structure', 'colors'];
const editFieldToGuide = (field: string): GuideField =>
  (field === 'name' || field === 'description' ? 'name' : GRID_FIELDS.includes(field) ? 'variantGrid' : field) as GuideField;

/** A queued job older than this, or any queued job when no worker runs, will not start soon. */
const QUEUE_STALL_MS = 2 * 60_000;
const RUN_STALL_MS = 8 * 60_000;

export type SessionView = {
  id: string;
  listingId: string | null;
  messages: Session['messages'];
  isPublished: boolean;
  /** Published: the chat stays open, edits are staged until the retailer confirms them. */
  live: boolean;
  pending: { count: number; summary: string[] } | null;
  readiness: ReturnType<typeof withMockupBlock>;
  lastTurnSucceeded: boolean | null;
  mockupJob: {
    id: string; status: string; mode: string; outputUrls: string[]; referenceImageUrls: string[];
    errorMessage: string | null; createdAt: string; stalled: boolean;
  } | null;
  prompt: ProductChatPrompt | null;
  draft: DraftView | null;
  /** Session list only: the product's name and cover, so chats read as products rather than "Added 1 photo". */
  summary?: { name: string; heroUrl: string | null } | null;
  language: GuideState['language'];
};

/** True when the job will not finish on its own soon: nothing is working on it. */
function isStalled(job: NonNullable<Job>): boolean {
  const now = Date.now();
  if (job.status === 'queued') {
    return env.BACKGROUND_JOBS_ENABLED !== 'true' || now - job.createdAt.getTime() > QUEUE_STALL_MS;
  }
  if (job.status === 'processing') return now - (job.startedAt ?? job.createdAt).getTime() > RUN_STALL_MS;
  return false;
}

const jobView = (job: Job): SessionView['mockupJob'] =>
  job ? {
    id: job.id, status: job.status, mode: job.mode, outputUrls: job.outputUrls,
    referenceImageUrls: job.referenceImageUrls, errorMessage: job.errorMessage,
    createdAt: job.createdAt.toISOString(), stalled: isStalled(job),
  } : null;

/** Light view for the session list: no prompt, no readiness. */
export function listView(
  session: Session, listing?: { name: string; galleryUrls: string[] } | null,
): SessionView {
  return {
    summary: listing ? { name: listing.name, heroUrl: listing.galleryUrls[0] ?? null } : null,
    id: session.id, listingId: session.listingId, messages: session.messages,
    isPublished: session.publishedAt !== null, live: session.publishedAt !== null, pending: null, readiness: null, lastTurnSucceeded: null,
    mockupJob: null, prompt: null, draft: null, language: guideStateOf(session).language,
  };
}

/** The prompt for an edit request ("change the name"): a plain text/number step, never a confirm card. */
function editPrompt(focus: string, input: Parameters<typeof promptFor>[1]): ProductChatPrompt {
  const base = promptFor(editFieldToGuide(focus), input);
  if (focus === 'name' || focus === 'description') {
    return { ...base, field: focus, kind: 'text', chips: [], allowSkip: false, canSkipAll: false };
  }
  return base;
}

/** Full view of a session, with everything recomputed from the database. */
export async function buildView(
  auth: Auth, session: Session, lastTurnSucceeded: boolean | null = null,
  extra: { saved?: string[]; notes?: string[] } | null = null,
): Promise<SessionView & { reply: string | null }> {
  const job = await sessionMockupJob(session);
  const mockupActive = isActiveJob(job);
  const { input, readiness, rows } = await loadGuideInput(auth, session, { mockupActive });
  const listingStatus = session.listingId
    ? (await db.query.productListings.findFirst({
      where: eq(productListings.id, session.listingId), columns: { status: true },
    }))?.status : null;
  const isPublished = !!session.publishedAt || listingStatus === 'active';
  const guide = input.state;
  const basePrompt = guide.focus ? editPrompt(guide.focus, input)
    : isPublished ? promptFor('live', input) : computePrompt(input);
  // The cards a prompt renders are built from the real rows, so they are never stale.
  const prompt = basePrompt && {
    ...basePrompt,
    ...(basePrompt.kind === 'detected' && { detected: await buildDetected(input, rows) }),
    ...(basePrompt.kind === 'variantGrid' && { grid: buildGrid(input, rows) }),
  };
  const draft = await buildDraft(input, rows, computePrompt(input).progress);
  const blocked = withMockupBlock(readiness, job);

  let reply: string | null = null;
  if (extra && prompt) {
    const issues = prompt.field === 'review' && blocked && !blocked.canPublish
      ? blocked.publishIssues.map((i) => i.message) : [];
    const ask = guide.focus && !GRID_FIELDS.includes(guide.focus)
      ? editQuestion(guide.focus, guide.language) : question(prompt.field, guide.language, { issues });
    const preview = !guide.focus && prompt.field === 'copy' && input.listing
      ? `\n${copyPreview(input.listing.name, input.listing.description ?? '')}` : '';
    reply = `${acknowledgement(extra.saved ?? [], guide.language)}${(extra.notes ?? []).join(' ')}${extra.notes?.length ? ' ' : ''}${ask}${preview}`.trim();
  }
  return {
    id: session.id, listingId: session.listingId, messages: session.messages, isPublished,
    live: isPublished,
    pending: guide.pending?.summary.length ? { count: guide.pending.summary.length, summary: guide.pending.summary } : null,
    readiness: blocked, lastTurnSucceeded, mockupJob: jobView(job), prompt, draft,
    language: guide.language, reply,
  };
}
