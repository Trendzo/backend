/**
 * Voice notes for the product chat: a short recording in, an EDITABLE transcript out.
 *
 * The transcript is returned to the app, which places it in the message box for the retailer
 * to correct before sending — speech recognition never writes to a draft on its own, and the
 * audio is never stored.
 *
 * Whatever the phone recorded (AAC, M4A, 3GP, …) is re-encoded to 16 kHz mono WAV with the
 * bundled ffmpeg first. That removes any doubt about which containers the provider accepts,
 * rejects files that are not audio, and gives an authoritative duration for the length cap.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';
import { fileTypeFromBuffer } from 'file-type';
import { z } from 'zod';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { generateStructured } from '@/shared/ai-text.js';

const exec = promisify(execFile);

export const MAX_VOICE_BYTES = 3 * 1024 * 1024;
export const MAX_VOICE_SECONDS = 65;
const MIN_VOICE_SECONDS = 0.5;
const TRANSCODE_TIMEOUT_MS = 20_000;
const TRANSCRIBE_TIMEOUT_MS = 45_000;
/** 16 kHz mono 16-bit PCM. */
const WAV_BYTES_PER_SECOND = 16_000 * 2;
const WAV_HEADER_BYTES = 44;

/**
 * What a phone voice recorder produces, keyed by what the BYTES say (the client's declared type
 * is ignored). The value is the ffmpeg demuxer to force, so ffmpeg never auto-detects a format:
 * a text playlist or concat script cannot make it open other files or URLs.
 */
const DEMUXER_BY_MIME: Record<string, 'aac' | 'mov'> = {
  'audio/aac': 'aac',
  'audio/x-m4a': 'mov',
  'audio/mp4': 'mov',
  'video/mp4': 'mov', // some recorders brand audio-only MP4 as isom/mp42
  'video/3gpp': 'mov',
};

const Transcript = z.object({
  text: z.string().default(''),
  language: z.enum(['en', 'hi', 'hinglish', 'other']).default('other'),
  noSpeech: z.boolean().default(false),
});

const JSON_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string' },
    language: { type: 'string', enum: ['en', 'hi', 'hinglish', 'other'] },
    noSpeech: { type: 'boolean' },
  },
  required: ['text', 'language', 'noSpeech'],
} as const;

const SYSTEM = [
  'You transcribe a short voice note from an Indian clothing shop owner describing a product (name, colours, sizes, price, stock, category).',
  'Return the words exactly as spoken. Keep the spoken language and script: Hindi in Devanagari, Hinglish (Hindi in Roman letters) in Roman letters, English in English. Do not translate, summarise, or add words.',
  'Write numbers as digits (for example "five hundred ninety nine rupees" becomes "599 rupees").',
  'If there is no intelligible speech, set noSpeech to true and text to an empty string.',
  'Set language to en, hi, hinglish or other, for the language mostly spoken.',
].join('\n');

type Logger = { info: (obj: object, msg?: string) => void };

/** Re-encode to 16 kHz mono WAV with a forced demuxer, no network/protocol access, and a hard length cap. */
async function toWav(buffer: Buffer, demuxer: 'aac' | 'mov'): Promise<Buffer> {
  if (ffmpegPath === null) throw AppError.internal('Audio processing is not available on this server');
  const dir = await mkdtemp(join(tmpdir(), 'closetx-voice-'));
  const input = join(dir, 'input.bin');
  const out = join(dir, 'voice.wav');
  try {
    await writeFile(input, buffer);
    await exec(ffmpegPath, [
      '-v', 'error', '-nostdin', '-protocol_whitelist', 'file', '-f', demuxer, '-i', input,
      '-vn', '-sn', '-dn', '-t', String(MAX_VOICE_SECONDS + 1), '-ac', '1', '-ar', '16000', '-f', 'wav', '-y', out,
    ], { timeout: TRANSCODE_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
    return await readFile(out);
  } catch {
    throw AppError.validation('I could not read that recording. Please record it again.');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function transcribeVoiceNote(
  buffer: Buffer, declaredMime: string | undefined, log?: Logger,
): Promise<{ text: string; language: 'en' | 'hi' | 'hinglish' | 'other' }> {
  if (buffer.length === 0) throw AppError.validation('That recording is empty. Please record it again.');
  if (buffer.length > MAX_VOICE_BYTES) {
    throw AppError.validation('That recording is too large. Keep voice messages under a minute.');
  }
  // Positive identification from the bytes; never fall back to what the client claims.
  const detected = await fileTypeFromBuffer(buffer);
  log?.info({ detectedMime: detected?.mime ?? null, declaredMime, bytes: buffer.length }, 'product chat voice note');
  const demuxer = detected ? DEMUXER_BY_MIME[detected.mime] : undefined;
  if (!demuxer) throw AppError.validation('That file is not a voice recording.');

  const wav = await toWav(buffer, demuxer);
  // Exact duration from the decoded samples (a probe of raw AAC only estimates it from the bitrate).
  const seconds = Math.max(0, wav.length - WAV_HEADER_BYTES) / WAV_BYTES_PER_SECOND;
  if (seconds > MAX_VOICE_SECONDS) throw AppError.validation('That recording is too long. Keep voice messages under a minute.');
  if (seconds < MIN_VOICE_SECONDS) throw AppError.validation('That recording is too short. Hold the button a little longer.');

  const result = await generateStructured({
    label: 'product_chat_transcribe', system: SYSTEM,
    parts: [{ audio: { data: wav.toString('base64'), mimeType: 'audio/wav' } }, { text: 'Transcribe this voice note.' }],
    jsonSchema: JSON_SCHEMA, validate: Transcript,
    signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS), maxOutputTokens: 1024,
  });
  const text = result.text.trim();
  if (result.noSpeech || !text) {
    throw new AppError(422, ErrorCode.ValidationError, 'I could not hear anything in that recording. Please try again, or type your message.');
  }
  return { text: text.slice(0, 1500), language: result.language };
}
