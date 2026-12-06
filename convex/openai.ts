// LLM client. Despite the filename, this module routes chat calls to either
// OpenAI or OpenRouter based on the caller's provider argument. Audio
// transcription always goes to OpenAI because OpenRouter does not expose a
// compatible audio endpoint.

import {
  TRANSCRIBE_MODEL,
  TRANSCRIBE_PROMPT,
  TRANSCRIBE_TIMESTAMPS_MODEL,
} from "./models";
import { LONG_VOICE_SECTIONS_MIN_SEC } from "./prompts";
import {
  EMPTY_TRANSCRIPT_RETRY_MIN_SEC,
  acceptEmptyTranscriptFallback,
} from "./voicePolicy";

const OPENAI_BASE = "https://api.openai.com/v1";
const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

export type Provider = "openai" | "openrouter";

interface ChatCompleteOpts {
  provider: Provider;
  model: string;
  system: string;
  user: string;
  temperature?: number;
  jsonMode?: boolean;
}

function getOpenAIKey(): string {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("OPENAI_API_KEY is not set in Convex env");
  return key;
}

function getOpenRouterKey(): string {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) {
    throw new Error(
      "OPENROUTER_API_KEY is not set in Convex env, but a stage is configured to use OpenRouter. " +
        "Run `npm run setup` after adding it to .env.local.",
    );
  }
  return key;
}

// ---- Transcription (OpenAI only) ------------------------------------------

// One timed block of transcript. Times are in seconds from the start of
// the audio. Produced from Whisper's verbose_json segments.
export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export interface TranscriptionResult {
  text: string;
  // Present when the model returned segment timestamps (whisper-1 with
  // verbose_json). Empty for models that can't produce them.
  segments: TranscriptSegment[];
}

export async function transcribeAudio(
  audio: Blob,
  model: string,
  filename = "voice.ogg",
): Promise<string> {
  const { text } = await transcribeAudioWithTimestamps(audio, model, filename);
  return text;
}

// Transcribes and returns segment-level timestamps alongside the plain
// text. verbose_json is only supported by whisper-1 — for other models we
// transparently fall back to a plain text transcription with no segments.
export async function transcribeAudioWithTimestamps(
  audio: Blob,
  model: string,
  filename = "voice.ogg",
  opts: { prompt?: string; timeoutMs?: number } = {},
): Promise<TranscriptionResult> {
  const key = getOpenAIKey();
  const wantTimestamps = model.startsWith("whisper");
  const form = new FormData();
  form.append("file", audio, filename);
  form.append("model", model);
  if (wantTimestamps) {
    form.append("response_format", "verbose_json");
    form.append("timestamp_granularities[]", "segment");
  } else if (opts.prompt) {
    form.append("prompt", opts.prompt);
  }

  const res = await fetch(`${OPENAI_BASE}/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
    // A hung request must not outlive the action's 10-minute limit,
    // or the voice is left "transcribing" with no error recorded.
    signal: AbortSignal.timeout(opts.timeoutMs ?? 240_000),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(
      `Transcription failed (model=${model}): ${res.status} ${errText}`,
    );
  }
  if (!wantTimestamps) {
    // gpt-transcribe & co. answer {text, languages}; older callers asked
    // for plain text, so accept both.
    const raw = await res.text();
    try {
      const parsed = JSON.parse(raw) as { text?: string };
      return { text: (parsed.text ?? "").trim(), segments: [] };
    } catch {
      return { text: raw.trim(), segments: [] };
    }
  }
  const json = (await res.json()) as {
    text?: string;
    segments?: Array<{ start?: number; end?: number; text?: string }>;
  };
  const segments: TranscriptSegment[] = (json.segments ?? [])
    .filter(
      (s) =>
        typeof s.start === "number" &&
        typeof s.end === "number" &&
        typeof s.text === "string" &&
        s.text.trim().length > 0,
    )
    .map((s) => {
      const start = Math.max(0, s.start!);
      return {
        start,
        // end < start would give negative block durations downstream and
        // break timestamp-block flushing; clamp defensively.
        end: Math.max(start, s.end!),
        text: s.text!.trim(),
      };
    });
  return { text: (json.text ?? "").trim(), segments };
}

// The audio endpoint picks the decoder from the filename and rejects a
// mismatch, and Telegram's extension can lie (a "voice/file_1.mp3" that is
// really M4A/AAC). So the container is read from the file's magic bytes;
// the extension is only a fallback.
function sniffAudioExt(head: Uint8Array, mediaKind?: string): string | null {
  const ascii = (from: number, to: number) =>
    String.fromCharCode(...head.slice(from, to));
  if (ascii(0, 4) === "OggS") return "ogg";
  if (ascii(4, 8) === "ftyp") {
    return ascii(8, 11) === "M4A" || mediaKind !== "video_note" ? "m4a" : "mp4";
  }
  if (ascii(0, 3) === "ID3") return "mp3";
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return "mp3";
  if (ascii(0, 4) === "RIFF") return "wav";
  if (ascii(0, 4) === "fLaC") return "flac";
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3)
    return "webm";
  return null;
}

// Telegram file paths look like "voice/file_12.oga" or
// "video_notes/file_3.mp4" (sometimes without an extension), and
// gpt-transcribe accepts ".ogg" but not ".oga".
export function audioFilename(
  filePath: string,
  mediaKind?: string,
  head?: Uint8Array,
): string {
  const sniffed = head ? sniffAudioExt(head, mediaKind) : null;
  if (sniffed) return `voice.${sniffed}`;
  const ext = filePath.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  if (ext === "oga" || ext === "opus") return "voice.ogg";
  if (ext && ["ogg", "mp3", "mp4", "m4a", "wav", "webm", "mpeg", "mpga", "flac"].includes(ext)) {
    return `voice.${ext}`;
  }
  return mediaKind === "video_note" ? "voice.mp4" : "voice.ogg";
}

// Hard cap for the whisper-1 retry on an empty transcript. It is optional
// work, so it must never hold the voice in "transcribing": on 11-14 four
// voices that took this path stayed stuck there for hours.
const EMPTY_RETRY_CAP_MS = 90_000;

// Resolves to null when the promise does not settle in time.
export async function withinMs<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Transcribes a Telegram voice/video note/audio. Short voices go to
// gpt-transcribe (better accuracy, empty text on silence); long ones to
// whisper-1 for the segment timestamps the sections mode needs. Any
// gpt-transcribe failure falls back to whisper-1.
export async function transcribeVoice(
  audio: Blob,
  filePath: string,
  mediaKind?: string,
  durationSec?: number | null,
): Promise<TranscriptionResult> {
  // Each request gets its own Blob built from bytes read once: a second
  // upload of the downloaded Blob is not guaranteed to work in the Convex
  // runtime.
  const bytes = await audio.arrayBuffer();
  const fresh = () => new Blob([bytes], { type: audio.type });
  const head = new Uint8Array(bytes.slice(0, 12));
  const filename = audioFilename(filePath, mediaKind, head);
  if ((durationSec ?? 0) >= LONG_VOICE_SECTIONS_MIN_SEC) {
    return await transcribeAudioWithTimestamps(
      fresh(),
      TRANSCRIBE_TIMESTAMPS_MODEL,
      filename,
      { timeoutMs: 420_000 },
    );
  }
  let result: TranscriptionResult;
  try {
    result = await transcribeAudioWithTimestamps(
      fresh(),
      TRANSCRIBE_MODEL,
      filename,
      { prompt: TRANSCRIBE_PROMPT, timeoutMs: 150_000 },
    );
  } catch (err) {
    console.warn(
      `${TRANSCRIBE_MODEL} failed, falling back to ${TRANSCRIBE_TIMESTAMPS_MODEL}`,
      err instanceof Error ? err.message : String(err),
    );
    return await transcribeAudioWithTimestamps(
      fresh(),
      TRANSCRIBE_TIMESTAMPS_MODEL,
      filename,
    );
  }
  if (
    result.text.trim().length === 0 &&
    (durationSec ?? 0) >= EMPTY_TRANSCRIPT_RETRY_MIN_SEC
  ) {
    try {
      const retry = await withinMs(
        transcribeAudioWithTimestamps(
          fresh(),
          TRANSCRIBE_TIMESTAMPS_MODEL,
          filename,
          { timeoutMs: EMPTY_RETRY_CAP_MS - 5_000 },
        ),
        EMPTY_RETRY_CAP_MS,
      );
      if (retry === null) {
        console.warn(
          `${TRANSCRIBE_TIMESTAMPS_MODEL} retry on empty transcript timed out`,
        );
      } else if (acceptEmptyTranscriptFallback(retry.text)) {
        return retry;
      }
    } catch (err) {
      console.warn(
        `${TRANSCRIBE_TIMESTAMPS_MODEL} retry on empty transcript failed`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return result;
}

// ---- Chat completion (OpenAI or OpenRouter) -------------------------------
function chatEndpoint(provider: Provider): { base: string; key: string } {
  return {
    base: provider === "openrouter" ? OPENROUTER_BASE : OPENAI_BASE,
    key: provider === "openrouter" ? getOpenRouterKey() : getOpenAIKey(),
  };
}

function chatHeaders(provider: Provider, key: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${key}`,
  };
  if (provider === "openrouter") {
    headers["HTTP-Referer"] = "https://github.com/tg-voice-summarizer";
    headers["X-Title"] = "tg-voice-summarizer";
  }
  return headers;
}

function chatBody(
  opts: ChatCompleteOpts,
  stream = false,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: opts.model,
    temperature: opts.temperature ?? 0.3,
    messages: [
      { role: "system", content: opts.system },
      { role: "user", content: opts.user },
    ],
  };
  if (opts.jsonMode) body.response_format = { type: "json_object" };
  if (stream) body.stream = true;
  return body;
}

// OpenRouter answers 402 when the prepaid balance runs out (it hit $0.08 on
// 2026-12-06). Then the same request goes straight to OpenAI on the key the
// bot already uses for transcription and routing, so voices keep getting
// answered until the balance is topped up. OpenAI models keep their id;
// others (Grok, Gemini) fall back to Luna.
const OPENAI_DIRECT_FALLBACK_MODEL = "gpt-6-luna";
function outOfCreditsFallback<T extends ChatCompleteOpts>(opts: T, status: number): T | null {
  if (opts.provider !== "openrouter" || status !== 402) return null;
  const model = opts.model.startsWith("openai/")
    ? opts.model.slice("openai/".length)
    : OPENAI_DIRECT_FALLBACK_MODEL;
  console.warn(
    `OpenRouter is out of credits (402); retrying ${opts.model} as openai/${model}`,
  );
  // OpenAI-direct GPT-6 models only accept the default temperature.
  return { ...opts, provider: "openai", model, temperature: 1 };
}

export async function chatComplete(opts: ChatCompleteOpts): Promise<string> {
  const { provider, model } = opts;
  const { base, key } = chatEndpoint(provider);

  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: chatHeaders(provider, key),
    body: JSON.stringify(chatBody(opts)),
  });
  if (!res.ok) {
    const errText = await res.text();
    const fallback = outOfCreditsFallback(opts, res.status);
    if (fallback) return await chatComplete(fallback);
    throw new Error(
      `Chat completion failed (provider=${provider} model=${model}): ${res.status} ${errText}`,
    );
  }
  // OpenRouter sometimes returns 200 with `{error: {...}}` or no `choices`
  // at all when the underlying provider hiccups, so be defensive: don't
  // assume the body is well-formed just because the HTTP status was OK.
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    error?: { message?: string; code?: string | number } | string;
  };
  if (json.error) {
    const msg =
      typeof json.error === "string"
        ? json.error
        : (json.error.message ?? "unknown");
    throw new Error(
      `Chat completion failed (provider=${provider} model=${model}): provider error: ${msg}`,
    );
  }
  if (!json.choices || json.choices.length === 0) {
    throw new Error(
      `Chat completion failed (provider=${provider} model=${model}): no choices in response. Body: ${JSON.stringify(json).slice(0, 500)}`,
    );
  }
  const content = json.choices[0]?.message?.content?.trim() ?? "";
  return content;
}

export async function chatCompleteStream(
  opts: ChatCompleteOpts & {
    onDelta?: (delta: string, full: string) => Promise<void> | void;
  },
): Promise<string> {
  if (opts.jsonMode) {
    throw new Error("chatCompleteStream does not support jsonMode");
  }
  const { provider, model } = opts;
  const { base, key } = chatEndpoint(provider);
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: chatHeaders(provider, key),
    body: JSON.stringify(chatBody(opts, true)),
  });
  if (!res.ok) {
    const errText = await res.text();
    const fallback = outOfCreditsFallback(opts, res.status);
    if (fallback) return await chatCompleteStream(fallback);
    throw new Error(
      `Chat stream failed (provider=${provider} model=${model}): ${res.status} ${errText}`,
    );
  }
  if (!res.body) {
    throw new Error(
      `Chat stream failed (provider=${provider} model=${model}): empty response body`,
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice("data:".length).trim();
      if (!data || data === "[DONE]") continue;
      let parsed: {
        choices?: Array<{ delta?: { content?: string } }>;
        error?: { message?: string } | string;
      };
      try {
        parsed = JSON.parse(data);
      } catch {
        continue;
      }
      if (parsed.error) {
        const msg =
          typeof parsed.error === "string"
            ? parsed.error
            : (parsed.error.message ?? "unknown");
        throw new Error(
          `Chat stream failed (provider=${provider} model=${model}): provider error: ${msg}`,
        );
      }
      const delta = parsed.choices?.[0]?.delta?.content ?? "";
      if (!delta) continue;
      full += delta;
      await opts.onDelta?.(delta, full);
    }
  }

  buffer += decoder.decode();
  return full.trim();
}

// ---- Embeddings (OpenAI only) --------------------------------------------
export async function createEmbeddings(
  inputs: string[],
  model: string,
  dimensions: number,
): Promise<number[][]> {
  const cleaned = inputs.map((s) => s.trim());
  if (cleaned.some((s) => s.length === 0)) {
    throw new Error("Embedding input cannot be empty");
  }

  const res = await fetch(`${OPENAI_BASE}/embeddings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getOpenAIKey()}`,
    },
    body: JSON.stringify({
      model,
      input: cleaned,
      encoding_format: "float",
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(
      `Embedding failed (model=${model}): ${res.status} ${errText}`,
    );
  }

  const json = (await res.json()) as {
    data?: Array<{ index: number; embedding: number[] }>;
    error?: { message?: string } | string;
  };
  if (json.error) {
    const msg =
      typeof json.error === "string"
        ? json.error
        : (json.error.message ?? "unknown");
    throw new Error(
      `Embedding failed (model=${model}): provider error: ${msg}`,
    );
  }
  if (!json.data || json.data.length !== cleaned.length) {
    throw new Error(
      `Embedding failed (model=${model}): expected ${cleaned.length} vectors, got ${json.data?.length ?? 0}`,
    );
  }

  const sorted = json.data.slice().sort((a, b) => a.index - b.index);
  return sorted.map((item) => {
    if (
      !Array.isArray(item.embedding) ||
      item.embedding.length !== dimensions
    ) {
      throw new Error(
        `Embedding failed (model=${model}): expected vector length ${dimensions}, got ${item.embedding?.length ?? 0}`,
      );
    }
    return item.embedding;
  });
}

export async function createEmbedding(
  input: string,
  model: string,
  dimensions: number,
): Promise<number[]> {
  const [embedding] = await createEmbeddings([input], model, dimensions);
  return embedding;
}
