/**
 * One seam for "ask the model a question, get validated JSON back" — text, photos and
 * audio in; used by the retailer product chat (understanding a message, transcribing a
 * voice note).
 *
 * It deliberately goes through the SAME provider switch and credentials as mockup and
 * product-copy generation (`AI_IMAGE_PROVIDER`): gemini -> AI Studio key, vertex -> Google
 * Cloud ADC, openrouter -> OpenRouter key. One billing relationship, one place to rotate
 * a key, and chat can never be "up" while mockups are down for a credentials reason.
 *
 * The @google/genai SDK strips the response body from HTTP errors (see the Gemini 429
 * incident), so failures are logged with whatever detail survives and mapped to a short,
 * retailer-safe message — never the raw provider error.
 */
import type { z } from 'zod';
import { env } from '@/config/env.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { getClient } from '@/shared/gemini.js';
import { getVertexClient } from '@/shared/vertex-image.js';

export type AiPart =
  | { text: string }
  | { image: { data: string; mimeType: string } }
  | { audio: { data: string; mimeType: string } };

export type StructuredRequest<T> = {
  /** Short stable name, used in logs and as the OpenRouter schema name. */
  label: string;
  system: string;
  parts: AiPart[];
  /** Plain JSON Schema handed to the provider; `validate` is the authority on the result. */
  jsonSchema: Record<string, unknown>;
  validate: z.ZodType<T, z.ZodTypeDef, unknown>;
  signal?: AbortSignal | undefined;
  temperature?: number;
  maxOutputTokens?: number;
  /** Override the default chat model (`PRODUCT_CHAT_MODEL`). */
  model?: string;
};

const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

export const AI_UNAVAILABLE_MESSAGE =
  'The assistant is unavailable right now. Your saved draft is safe. Please try again in a moment.';

function unavailable(message = AI_UNAVAILABLE_MESSAGE): AppError {
  return new AppError(503, ErrorCode.InternalError, message);
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function viaGoogle(req: StructuredRequest<unknown>, model: string): Promise<string> {
  const ai = env.AI_IMAGE_PROVIDER === 'vertex' ? getVertexClient() : getClient();
  const parts = req.parts.map((part) => {
    if ('text' in part) return { text: part.text };
    const media = 'image' in part ? part.image : part.audio;
    return { inlineData: { data: media.data, mimeType: media.mimeType } };
  });
  const response = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts }],
    config: {
      systemInstruction: req.system,
      responseMimeType: 'application/json',
      responseJsonSchema: req.jsonSchema,
      temperature: req.temperature ?? 0,
      maxOutputTokens: req.maxOutputTokens ?? 2048,
      // Extraction and transcription don't need reasoning; skipping it keeps turns fast.
      thinkingConfig: { thinkingBudget: 0 },
      ...(req.signal && { abortSignal: req.signal }),
    },
  });
  return response.text ?? '';
}

async function viaOpenRouter(req: StructuredRequest<unknown>): Promise<string> {
  if (!env.OPENROUTER_API_KEY) throw unavailable();
  if (req.parts.some((part) => 'audio' in part)) {
    throw unavailable('Voice input is unavailable right now. Please type your message instead.');
  }
  const content = req.parts.map((part) =>
    'text' in part
      ? { type: 'text', text: part.text }
      : 'image' in part
        ? { type: 'image_url', image_url: { url: `data:${part.image.mimeType};base64,${part.image.data}` } }
        : { type: 'text', text: '' },
  );
  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
    'Content-Type': 'application/json',
    'X-Title': env.OPENROUTER_APP_NAME,
  };
  if (env.OPENROUTER_SITE_URL) headers['HTTP-Referer'] = env.OPENROUTER_SITE_URL;
  const res = await fetch(OPENROUTER_ENDPOINT, {
    method: 'POST',
    headers,
    ...(req.signal && { signal: req.signal }),
    body: JSON.stringify({
      model: env.OPENROUTER_TEXT_MODEL,
      temperature: req.temperature ?? 0,
      max_tokens: req.maxOutputTokens ?? 2048,
      response_format: {
        type: 'json_schema',
        json_schema: { name: req.label, strict: false, schema: req.jsonSchema },
      },
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content },
      ],
    }),
  });
  const json = (await res.json().catch(() => ({}))) as {
    choices?: Array<{ message?: { content?: string | null } }>;
    error?: { message?: string };
  };
  if (!res.ok || json.error) throw new Error(json.error?.message ?? `HTTP ${res.status}`);
  return json.choices?.[0]?.message?.content ?? '';
}

/** Strip a ```json fence if the model added one despite responseMimeType. */
function parseJson(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(trimmed);
}

/**
 * Run one structured request. Resolves to the validated value, or throws an AppError whose
 * message is safe to show a retailer. A caller-initiated abort is rethrown untouched so the
 * turn machinery can tell "timed out" from "provider failed".
 */
export async function generateStructured<T>(req: StructuredRequest<T>): Promise<T> {
  const useOpenRouter = env.AI_IMAGE_PROVIDER === 'openrouter';
  const model = req.model ?? env.PRODUCT_CHAT_MODEL;
  let text: string;
  try {
    text = await (useOpenRouter ? viaOpenRouter(req) : viaGoogle(req, model));
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (req.signal?.aborted) throw err;
    console.warn(`[ai-text] ${req.label} via ${useOpenRouter ? 'openrouter' : env.AI_IMAGE_PROVIDER}/${model} failed: ${describe(err)}`);
    throw unavailable();
  }
  let parsed: unknown;
  try {
    parsed = parseJson(text);
  } catch {
    console.warn(`[ai-text] ${req.label}: response was not JSON: ${text.slice(0, 200)}`);
    throw unavailable('I could not understand that message just now. Please try again.');
  }
  const result = req.validate.safeParse(parsed);
  if (!result.success) {
    console.warn(`[ai-text] ${req.label}: response failed validation: ${result.error.issues[0]?.message ?? 'invalid'}`);
    throw unavailable('I could not understand that message just now. Please try again.');
  }
  return result.data;
}
