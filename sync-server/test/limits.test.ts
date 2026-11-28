import { test, expect, beforeAll, afterAll, describe } from "bun:test";
import type { FastifyInstance } from "fastify";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "../src/server";
import { createLimiter } from "../src/rate-limit";
import {
  MAX_MACHINE_ID_CHARS,
  MAX_PERSONA_ID_CHARS,
  MAX_TAG_CHARS,
  SYNC_FILE_KEYS,
} from "../src/validate";

const NONCE = "AAAAAAAAAAAAAAAA"; // 12 zero bytes, base64
const b64 = (s: string): string => Buffer.from(s).toString("base64");
const auth = (key: string): { Authorization: string } => ({
  Authorization: `Bearer ${key}`,
});

interface PushFileInput {
  key: string;
  ciphertext: string;
  nonce: string;
  tag: string;
  updated_at: unknown;
}
interface PushResp {
  ok?: boolean;
  error?: string;
  key?: string | null;
  reason?: string;
  conflicts?: Array<{ key: string }>;
  files?: Array<{ key: string; ciphertext: string; updated_at: number }>;
  personas?: Array<{ persona_id: string; files: number }>;
}

const resp = (r: { json: () => unknown }): PushResp => r.json() as PushResp;

function fileFor(
  key: string,
  overrides: Partial<PushFileInput> = {},
): PushFileInput {
  return {
    key,
    ciphertext: b64("payload"),
    nonce: NONCE,
    tag: "",
    updated_at: 1000,
    ...overrides,
  };
}

async function push(
  app: FastifyInstance,
  key: string,
  persona: string,
  files: unknown[],
  ip: string,
  machineId: string = "laptop-1",
): Promise<{ statusCode: number; body: PushResp }> {
  const r = await app.inject({
    method: "POST",
    url: "/sync/push",
    headers: auth(key),
    remoteAddress: ip,
    payload: { persona_id: persona, machine_id: machineId, files },
  });
  return { statusCode: r.statusCode, body: resp(r) };
}

async function pull(
  app: FastifyInstance,
  key: string,
  persona: string,
  ip: string,
): Promise<PushResp> {
  const r = await app.inject({
    method: "POST",
    url: "/sync/pull",
    headers: auth(key),
    remoteAddress: ip,
    payload: { persona_id: persona },
  });
  expect(r.statusCode).toBe(200);
  return resp(r);
}

async function register(
  app: FastifyInstance,
  apiKey: string,
  ip: string,
): Promise<void> {
  const r = await app.inject({
    method: "POST",
    url: "/sync/register",
    remoteAddress: ip,
    payload: { api_key: apiKey },
  });
  expect(r.statusCode).toBe(201);
}

let app: FastifyInstance;
let USER: string;

beforeAll(async () => {
  app = await buildServer({ dataDir: ":memory:" });
  await app.ready();
  USER = crypto.randomUUID();
  await register(app, USER, "10.0.0.1");
});

afterAll(async () => {
  await app.close();
});

describe("payload caps", () => {
  test("33 files is rejected and nothing is stored", async () => {
    const persona = crypto.randomUUID();
    const files = Array.from({ length: 33 }, (_, i) =>
      fileFor(SYNC_FILE_KEYS[i % SYNC_FILE_KEYS.length]),
    );
    const r = await push(app, USER, persona, files, "10.0.0.1");
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe("too many files");
    expect((await pull(app, USER, persona, "10.0.0.1")).files).toEqual([]);
  });

  test("key outside the allowlist is rejected", async () => {
    const persona = crypto.randomUUID();
    const r = await push(app, USER, persona, [fileFor("../evil")], "10.0.0.1");
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe("invalid file");
    expect(r.body.key).toBe("../evil");
    expect(typeof r.body.reason).toBe("string");
    expect((await pull(app, USER, persona, "10.0.0.1")).files).toEqual([]);
  });

  test("string updated_at is rejected", async () => {
    const persona = crypto.randomUUID();
    const r = await push(
      app,
      USER,
      persona,
      [fileFor("memory.md", { updated_at: "123" })],
      "10.0.0.1",
    );
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe("invalid file");
    expect((await pull(app, USER, persona, "10.0.0.1")).files).toEqual([]);
  });

  test("nonce that decodes to 8 bytes is rejected", async () => {
    const persona = crypto.randomUUID();
    const r = await push(
      app,
      USER,
      persona,
      [fileFor("memory.md", { nonce: Buffer.alloc(8).toString("base64") })],
      "10.0.0.1",
    );
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe("invalid file");
    expect((await pull(app, USER, persona, "10.0.0.1")).files).toEqual([]);
  });

  test("ciphertext above the per-file cap is rejected", async () => {
    const persona = crypto.randomUUID();
    const oversized = "A".repeat(9 * 1024 * 1024);
    const r = await push(
      app,
      USER,
      persona,
      [fileFor("memory.md", { ciphertext: oversized })],
      "10.0.0.1",
    );
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe("invalid file");
    expect((await pull(app, USER, persona, "10.0.0.1")).files).toEqual([]);
  });

  test("oversized persona_id is rejected before any write", async () => {
    const persona = "p".repeat(MAX_PERSONA_ID_CHARS + 1);
    const r = await push(
      app,
      USER,
      persona,
      [fileFor("memory.md")],
      "10.0.0.1",
    );
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe("invalid request");
    expect((await pull(app, USER, persona, "10.0.0.1")).files).toEqual([]);
  });

  test("oversized machine_id is rejected before any write", async () => {
    const persona = crypto.randomUUID();
    const r = await push(
      app,
      USER,
      persona,
      [fileFor("memory.md")],
      "10.0.0.1",
      "m".repeat(MAX_MACHINE_ID_CHARS + 1),
    );
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe("invalid request");
    expect((await pull(app, USER, persona, "10.0.0.1")).files).toEqual([]);
  });

  test("oversized tag is rejected before any write", async () => {
    const persona = crypto.randomUUID();
    const r = await push(
      app,
      USER,
      persona,
      [fileFor("memory.md", { tag: "t".repeat(MAX_TAG_CHARS + 1) })],
      "10.0.0.1",
    );
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe("invalid file");
    expect((await pull(app, USER, persona, "10.0.0.1")).files).toEqual([]);
  });
});

describe("per-user quota", () => {
  test("push above the quota is 413 and writes nothing", async () => {
    const quota = 8 * 1024 * 1024;
    process.env.AUTOLEARN_SYNC_QUOTA_BYTES = String(quota);
    try {
      const persona = crypto.randomUUID();
      const blob = "A".repeat(5 * 1024 * 1024);

      const first = await push(
        app,
        USER,
        persona,
        [fileFor("memories.jsonl", { ciphertext: blob })],
        "10.0.0.1",
      );
      expect(first.statusCode).toBe(200);

      const overflow = await push(
        app,
        USER,
        persona,
        [fileFor("topics.jsonl", { ciphertext: blob })],
        "10.0.0.1",
      );
      expect(overflow.statusCode).toBe(413);
      expect(overflow.body.error).toBe("quota exceeded");

      const files = (await pull(app, USER, persona, "10.0.0.1")).files!;
      expect(files.map((f) => f.key)).toEqual(["memories.jsonl"]);
      expect(files[0].ciphertext.length).toBe(blob.length);
    } finally {
      delete process.env.AUTOLEARN_SYNC_QUOTA_BYTES;
    }
  });

  test("same-size replacement under quota is not a false 413", async () => {
    const quota = 8 * 1024 * 1024;
    process.env.AUTOLEARN_SYNC_QUOTA_BYTES = String(quota);
    try {
      // Fresh user: an earlier test already filled USER's quota.
      const key = `quota-replace-${crypto.randomUUID()}`;
      await register(app, key, "10.0.0.16");
      const persona = crypto.randomUUID();
      const blob = "A".repeat(5 * 1024 * 1024);

      const first = await push(
        app,
        key,
        persona,
        [fileFor("memories.jsonl", { ciphertext: blob, updated_at: 1000 })],
        "10.0.0.16",
      );
      expect(first.statusCode).toBe(200);

      // Same row, same size: delta is zero, so this must not 413.
      const replace = await push(
        app,
        key,
        persona,
        [fileFor("memories.jsonl", { ciphertext: blob, updated_at: 2000 })],
        "10.0.0.16",
      );
      expect(replace.statusCode).toBe(200);

      const files = (await pull(app, key, persona, "10.0.0.16")).files!;
      expect(files).toHaveLength(1);
      expect(files[0].updated_at).toBe(2000);

      // A genuinely new row still trips the quota.
      const overflow = await push(
        app,
        key,
        persona,
        [fileFor("topics.jsonl", { ciphertext: blob, updated_at: 3000 })],
        "10.0.0.16",
      );
      expect(overflow.statusCode).toBe(413);
      expect(overflow.body.error).toBe("quota exceeded");
    } finally {
      delete process.env.AUTOLEARN_SYNC_QUOTA_BYTES;
    }
  });

  test("quota counts metadata, not just ciphertext", async () => {
    process.env.AUTOLEARN_SYNC_QUOTA_BYTES = "512";
    try {
      const key = `quota-meta-${crypto.randomUUID()}`;
      await register(app, key, "10.0.0.17");
      const persona = "p".repeat(MAX_PERSONA_ID_CHARS);
      const machine = "m".repeat(MAX_MACHINE_ID_CHARS);
      // ciphertext is tiny; persona + machine + tag alone exceed the quota.
      const r = await push(
        app,
        key,
        persona,
        [fileFor("memory.md", { tag: "t".repeat(MAX_TAG_CHARS) })],
        "10.0.0.17",
        machine,
      );
      expect(r.statusCode).toBe(413);
      expect(r.body.error).toBe("quota exceeded");
      expect((await pull(app, key, persona, "10.0.0.17")).files).toEqual([]);
    } finally {
      delete process.env.AUTOLEARN_SYNC_QUOTA_BYTES;
    }
  });
});

describe("cross-user isolation", () => {
  test("user B cannot pull, overwrite, or delete user A's persona", async () => {
    const keyA = `user-a-${crypto.randomUUID()}`;
    const keyB = `user-b-${crypto.randomUUID()}`;
    await register(app, keyA, "10.0.0.12");
    await register(app, keyB, "10.0.0.13");

    const persona = crypto.randomUUID();

    const pushA = await push(
      app,
      keyA,
      persona,
      [fileFor("memory.md", { ciphertext: b64("secret-a"), updated_at: 5000 })],
      "10.0.0.12",
    );
    expect(pushA.statusCode).toBe(200);

    // B pulling the same persona_id sees B's namespace, which is empty.
    const pullB = await pull(app, keyB, persona, "10.0.0.13");
    expect(pullB.files).toEqual([]);

    // B pushing the same persona_id and key cannot overwrite A's row.
    const pushB = await push(
      app,
      keyB,
      persona,
      [fileFor("memory.md", { ciphertext: b64("evil-b"), updated_at: 9000 })],
      "10.0.0.13",
    );
    expect(pushB.statusCode).toBe(200);

    const pullA = await pull(app, keyA, persona, "10.0.0.12");
    expect(pullA.files).toHaveLength(1);
    expect(pullA.files![0].ciphertext).toBe(b64("secret-a"));

    // B's delete deletes zero of A's rows.
    const del = await app.inject({
      method: "DELETE",
      url: `/sync/persona/${persona}`,
      headers: auth(keyB),
      remoteAddress: "10.0.0.13",
    });
    expect(del.statusCode).toBe(200);
    expect(resp(del)).toEqual({ ok: true });

    const afterDelete = await pull(app, keyA, persona, "10.0.0.12");
    expect(afterDelete.files).toHaveLength(1);
    expect(afterDelete.files![0].ciphertext).toBe(b64("secret-a"));

    const statusB = await app.inject({
      method: "GET",
      url: "/sync/status",
      headers: auth(keyB),
      remoteAddress: "10.0.0.13",
    });
    expect(statusB.statusCode).toBe(200);
    expect(resp(statusB).personas).toEqual([]);
  });
});

describe("rate limiting", () => {
  test("token bucket allows the burst, refuses the overflow, and resets", () => {
    const limiter = createLimiter({ capacity: 2, windowMs: 60_000 });
    expect(limiter.take("k")).toBe(true);
    expect(limiter.take("k")).toBe(true);
    expect(limiter.take("k")).toBe(false);
    limiter.reset();
    expect(limiter.take("k")).toBe(true);
  });

  test("11th rapid register from one IP is 429 with Retry-After", async () => {
    const ip = "10.0.0.9";
    for (let i = 0; i < 10; i++) {
      const r = await app.inject({
        method: "POST",
        url: "/sync/register",
        remoteAddress: ip,
        payload: { api_key: crypto.randomUUID() },
      });
      expect(r.statusCode).toBe(201);
    }
    const limited = await app.inject({
      method: "POST",
      url: "/sync/register",
      remoteAddress: ip,
      payload: { api_key: crypto.randomUUID() },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("60");
    expect(resp(limited)).toEqual({ error: "rate limited" });
  });

  test("21st auth failure from one IP is 429; another IP still authenticates", async () => {
    const badIp = "10.0.0.10";
    for (let i = 0; i < 20; i++) {
      const r = await app.inject({
        method: "GET",
        url: "/sync/status",
        headers: auth(`unknown-key-${i}-${crypto.randomUUID()}`),
        remoteAddress: badIp,
      });
      expect(r.statusCode).toBe(401);
    }
    const limited = await app.inject({
      method: "GET",
      url: "/sync/status",
      headers: auth(`unknown-key-last-${crypto.randomUUID()}`),
      remoteAddress: badIp,
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("60");

    // The limiter is per-IP: a correct key from another address is unaffected.
    const goodKey = `good-${crypto.randomUUID()}`;
    await register(app, goodKey, "10.0.0.11");
    const ok = await app.inject({
      method: "GET",
      url: "/sync/status",
      headers: auth(goodKey),
      remoteAddress: "10.0.0.11",
    });
    expect(ok.statusCode).toBe(200);
  });
});

describe("filesystem modes", () => {
  test("data dir is 0700 and sync.db is 0600", async () => {
    if (process.platform === "win32") return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autolearn-sync-"));
    const tmpApp = await buildServer({ dataDir: dir });
    try {
      await tmpApp.ready();
      // umask-independent: the server chmods both.
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(dir, "sync.db")).mode & 0o777).toBe(0o600);
    } finally {
      await tmpApp.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
