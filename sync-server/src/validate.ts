// Wire-shape validation shared by the push route and its tests. Mirrors the
// limits in contracts.md C11; the client (C5) sends exactly these fields.

export const SYNC_FILE_KEYS = [
  "memories.jsonl",
  "topics.jsonl",
  "candidates.jsonl",
  "memory.context.md",
  "memory.md",
  "user-profile.md",
  "observations.jsonl",
  "config.yaml",
] as const;

export type SyncFileKey = (typeof SYNC_FILE_KEYS)[number];

export const MAX_FILES = 32;
/** Ciphertext is base64 text: 8 MiB encoded (~6 MiB of plaintext bytes). */
export const MAX_CIPHERTEXT_CHARS = 8 * 1024 * 1024;
/** AES-GCM nonce. */
export const MAX_NONCE_BYTES = 12;
/** Per-user quota, estimated from stored row bytes (all TEXT columns). */
export const MAX_USER_BYTES = 128 * 1024 * 1024;
/** Request-level metadata caps: bounded so quota accounting cannot be bypassed. */
export const MAX_PERSONA_ID_CHARS = 256;
export const MAX_MACHINE_ID_CHARS = 256;
/** `tag` is a dead compat field; still bounded because it is stored. */
export const MAX_TAG_CHARS = 128;

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const ALLOWED_KEYS: ReadonlySet<string> = new Set(SYNC_FILE_KEYS);

export interface PushFile {
  key: SyncFileKey;
  ciphertext: string;
  nonce: string;
  tag: string;
  updated_at: number;
}

export type ValidationResult =
  | { ok: true; file: PushFile }
  | { ok: false; reason: string };

/**
 * Per-user quota. `AUTOLEARN_SYNC_QUOTA_BYTES` exists so the quota test does
 * not have to push 128 MiB through the HTTP layer.
 */
export function quotaLimit(): number {
  const parsed = Number.parseInt(process.env.AUTOLEARN_SYNC_QUOTA_BYTES ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : MAX_USER_BYTES;
}

export function validateFile(input: unknown): ValidationResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, reason: "file must be an object" };
  }
  const f = input as Record<string, unknown>;

  if (typeof f.key !== "string" || !ALLOWED_KEYS.has(f.key)) {
    return { ok: false, reason: "key is not an allowed sync file" };
  }

  if (typeof f.ciphertext !== "string" || f.ciphertext.length === 0) {
    return { ok: false, reason: "ciphertext must be a non-empty base64 string" };
  }
  if (f.ciphertext.length > MAX_CIPHERTEXT_CHARS) {
    return {
      ok: false,
      reason: `ciphertext exceeds ${MAX_CIPHERTEXT_CHARS} characters`,
    };
  }
  if (!BASE64_RE.test(f.ciphertext)) {
    return { ok: false, reason: "ciphertext must be base64" };
  }

  if (typeof f.nonce !== "string" || f.nonce.length === 0) {
    return { ok: false, reason: "nonce must be a non-empty base64 string" };
  }
  if (!BASE64_RE.test(f.nonce)) {
    return { ok: false, reason: "nonce must be base64" };
  }
  if (Buffer.from(f.nonce, "base64").length !== MAX_NONCE_BYTES) {
    return {
      ok: false,
      reason: `nonce must decode to ${MAX_NONCE_BYTES} bytes`,
    };
  }

  if (!Number.isInteger(f.updated_at) || (f.updated_at as number) < 0) {
    return { ok: false, reason: "updated_at must be a non-negative integer" };
  }

  // `tag` is a dead protocol field (AES-GCM appends the tag to ciphertext);
  // kept for wire compatibility, never interpreted. Bounded because it is
  // stored and counted toward the quota.
  if (typeof f.tag !== "string") {
    return { ok: false, reason: "tag must be a string" };
  }
  if (f.tag.length > MAX_TAG_CHARS) {
    return { ok: false, reason: `tag exceeds ${MAX_TAG_CHARS} characters` };
  }

  return {
    ok: true,
    file: {
      key: f.key as SyncFileKey,
      ciphertext: f.ciphertext,
      nonce: f.nonce,
      tag: f.tag,
      updated_at: f.updated_at as number,
    },
  };
}
