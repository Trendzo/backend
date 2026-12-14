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
import { loadGuideInput, guideStateOf } from './context.js';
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

const editFieldToGuide = (field: string): GuideField =>
  (field === 'name' || field === 'description' ? 'name' : field) as GuideField;

export type SessionView = {
  id: string;
  listingId: string | null;
  messages: Session['messages'];
  isPublished: boolean;
  readiness: ReturnType<typeof withMockupBlock>;
  lastTurnSucceeded: boolean | null;
  mockupJob: { id: string; status: string; mode: string; outputUrls: string[]; referenceImageUrls: string[]; errorMessage: string | null } | null;
  prompt: ProductChatPrompt | null;
  language: GuideState['language'];
};

const jobView = (job: Job): SessionView['mockupJob'] =>
  job ? {
    id: job.id, status: job.status, mode: job.mode, outputUrls: job.outputUrls,
    referenceImageUrls: job.referenceImageUrls, errorMessage: job.errorMessage,
  } : null;

/** Light view for the session list: no prompt, no readiness. */
export function listView(session: Session): SessionView {
  return {
    id: session.id, listingId: session.listingId, messages: session.messages,
    isPublished: session.publishedAt !== null, readiness: null, lastTurnSucceeded: null,
    mockupJob: null, prompt: null, language: guideStateOf(session).language,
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
  const { input, readiness } = await loadGuideInput(auth, session, { mockupActive });
  const listingStatus = session.listingId
    ? (await db.query.productListings.findFirst({
      where: eq(productListings.id, session.listingId), columns: { status: true },
    }))?.status : null;
  const isPublished = !!session.publishedAt || listingStatus === 'active';
  const guide = input.state;
  const prompt = isPublished ? null
    : guide.focus ? editPrompt(guide.focus, input) : computePrompt(input);
  const blocked = withMockupBlock(readiness, job);

  let reply: string | null = null;
  if (extra && prompt) {
    const issues = prompt.field === 'review' && blocked && !blocked.canPublish
      ? blocked.publishIssues.map((i) => i.message) : [];
    const ask = guide.focus ? editQuestion(guide.focus, guide.language) : question(prompt.field, guide.language, { issues });
    const preview = !guide.focus && prompt.field === 'copy' && input.listing
      ? `\n${copyPreview(input.listing.name, input.listing.description ?? '')}` : '';
    reply = `${acknowledgement(extra.saved ?? [], guide.language)}${(extra.notes ?? []).join(' ')}${extra.notes?.length ? ' ' : ''}${ask}${preview}`.trim();
  }
  return {
    id: session.id, listingId: session.listingId, messages: session.messages, isPublished,
    readiness: blocked, lastTurnSucceeded, mockupJob: jobView(job), prompt,
    language: guide.language, reply,
  };
}
