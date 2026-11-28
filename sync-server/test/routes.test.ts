import { test, expect, beforeAll, afterAll, describe } from "bun:test";
import type { FastifyInstance } from "fastify";
import crypto from "node:crypto";
import { buildServer } from "../src/server";

// >= 32 chars (minimum for new registrations).
const API_KEY = "test-api-key-0123456789-abcdef-XYZ";
const WRONG_KEY = "wrong-api-key-0123456789-xyz";

// A 12-byte AES-GCM nonce, base64-encoded.
const NONCE = "AAAAAAAAAAAAAAAA";
const b64 = (s: string): string => Buffer.from(s).toString("base64");

interface Conflict {
  key: string;
  remote_updated_at: number;
  remote_machine: string;
}
interface SyncFile {
  key: string;
  ciphertext: string;
  nonce: string;
  tag: string;
  machine_id: string;
  updated_at: number;
}
interface PersonaStatus {
  persona_id: string;
  files: number;
  last_sync: number | null;
  machines: string[];
}
interface Resp {
  error?: string;
  ok?: boolean;
  user_id?: string;
  conflicts?: Conflict[];
  files?: SyncFile[];
  personas?: PersonaStatus[];
}

// Route the inject response's .json() (typed `any` by light-my-request) through
// a concrete return type so bun-types' expect() infers a real T instead of
// collapsing to its `(actual?: never): Matchers<undefined>` overload.
function resp(r: { json: () => unknown }): Resp {
  return r.json() as Resp;
}

let app: FastifyInstance;
const auth = (key: string = API_KEY): { Authorization: string } => ({
  Authorization: `Bearer ${key}`,
});

beforeAll(async () => {
  app = await buildServer({ dataDir: ":memory:" });
  await app.ready();
  const r = await app.inject({
    method: "POST",
    url: "/sync/register",
    payload: { api_key: API_KEY },
  });
  expect(r.statusCode).toBe(201);
  const body = resp(r);
  expect(body.ok).toBe(true);
  expect(body.user_id).toBeUndefined();
});

afterAll(async () => {
  await app.close();
});

describe("auth", () => {
  test("request without Bearer token returns 401", async () => {
    const r = await app.inject({ method: "GET", url: "/sync/status" });
    expect(r.statusCode).toBe(401);
    expect(resp(r)).toEqual({ error: "unauthorized" });
  });

  test("request with wrong api key returns 401", async () => {
    const r = await app.inject({
      method: "GET",
      url: "/sync/status",
      headers: auth(WRONG_KEY),
    });
    expect(r.statusCode).toBe(401);
    expect(resp(r)).toEqual({ error: "unauthorized" });
  });

  test("malformed Authorization header returns 401", async () => {
    const r = await app.inject({
      method: "GET",
      url: "/sync/status",
      headers: { Authorization: "Basic abc" },
    });
    expect(r.statusCode).toBe(401);
  });

  test("authenticated status returns 200 with empty personas", async () => {
    const r = await app.inject({
      method: "GET",
      url: "/sync/status",
      headers: auth(),
    });
    expect(r.statusCode).toBe(200);
    expect(resp(r)).toEqual({ personas: [] });
  });
});

describe("registration", () => {
  test("duplicate register with same api_key returns uniform 201", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/sync/register",
      payload: { api_key: API_KEY },
    });
    expect(r.statusCode).toBe(201);
    expect(resp(r)).toEqual({ ok: true });
    expect(resp(r).user_id).toBeUndefined();
  });

  test("register with short api_key returns 400", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/sync/register",
      payload: { api_key: "short-key-0123456789" },
    });
    expect(r.statusCode).toBe(400);
    expect(resp(r)).toEqual({
      error: "api_key must be at least 32 characters",
    });
  });
});

describe("push / pull lifecycle", () => {
  test("push two files then pull returns both", async () => {
    const persona = crypto.randomUUID();
    const push = await app.inject({
      method: "POST",
      url: "/sync/push",
      headers: auth(),
      payload: {
        persona_id: persona,
        machine_id: "laptop-1",
        files: [
          { key: "memory.md", ciphertext: b64("c1"), nonce: NONCE, tag: "", updated_at: 1000 },
          { key: "memories.jsonl", ciphertext: b64("c2"), nonce: NONCE, tag: "", updated_at: 1001 },
        ],
      },
    });
    expect(push.statusCode).toBe(200);
    expect(resp(push)).toEqual({ ok: true, conflicts: [] });

    const pull = await app.inject({
      method: "POST",
      url: "/sync/pull",
      headers: auth(),
      payload: { persona_id: persona },
    });
    expect(pull.statusCode).toBe(200);
    const pulled = resp(pull);
    expect(pulled.files).toHaveLength(2);
    expect(pulled.files!.map((f) => f.key).sort()).toEqual([
      "memories.jsonl",
      "memory.md",
    ]);
  });

  test("pushing an older updated_at reports a conflict and keeps remote", async () => {
    const persona = crypto.randomUUID();

    const first = await app.inject({
      method: "POST",
      url: "/sync/push",
      headers: auth(),
      payload: {
        persona_id: persona,
        machine_id: "desktop-7",
        files: [
          { key: "memory.md", ciphertext: b64("newer"), nonce: NONCE, tag: "", updated_at: 2000 },
        ],
      },
    });
    expect(resp(first).conflicts).toEqual([]);

    const older = await app.inject({
      method: "POST",
      url: "/sync/push",
      headers: auth(),
      payload: {
        persona_id: persona,
        machine_id: "laptop-1",
        files: [
          { key: "memory.md", ciphertext: b64("older"), nonce: NONCE, tag: "", updated_at: 1500 },
        ],
      },
    });
    expect(older.statusCode).toBe(200);
    const body = resp(older);
    expect(body.ok).toBe(true);
    expect(body.conflicts).toEqual([
      { key: "memory.md", remote_updated_at: 2000, remote_machine: "desktop-7" },
    ]);

    const pull = await app.inject({
      method: "POST",
      url: "/sync/pull",
      headers: auth(),
      payload: { persona_id: persona },
    });
    const files = resp(pull).files!;
    expect(files).toHaveLength(1);
    expect(files[0].updated_at).toBe(2000);
    expect(files[0].ciphertext).toBe(b64("newer"));
    expect(files[0].machine_id).toBe("desktop-7");
  });

  test("duplicate keys within one batch keep the newest and report the older", async () => {
    const newer = {
      key: "memory.md",
      ciphertext: b64("newer"),
      nonce: NONCE,
      tag: "",
      updated_at: 2000,
    };
    const older = {
      key: "memory.md",
      ciphertext: b64("older"),
      nonce: NONCE,
      tag: "",
      updated_at: 1500,
    };

    // Newest first: the older duplicate must be reported as a conflict and
    // the stored row must remain the newest.
    const personaA = crypto.randomUUID();
    const newestFirst = await app.inject({
      method: "POST",
      url: "/sync/push",
      headers: auth(),
      payload: {
        persona_id: personaA,
        machine_id: "dup-1",
        files: [newer, older],
      },
    });
    expect(newestFirst.statusCode).toBe(200);
    expect(resp(newestFirst).conflicts).toEqual([
      { key: "memory.md", remote_updated_at: 2000, remote_machine: "dup-1" },
    ]);

    const filesA = resp(
      await app.inject({
        method: "POST",
        url: "/sync/pull",
        headers: auth(),
        payload: { persona_id: personaA },
      }),
    ).files!;
    expect(filesA).toHaveLength(1);
    expect(filesA[0].updated_at).toBe(2000);
    expect(filesA[0].ciphertext).toBe(b64("newer"));

    // Oldest first: the newer duplicate overwrites the staged row and no
    // conflict is reported.
    const personaB = crypto.randomUUID();
    const oldestFirst = await app.inject({
      method: "POST",
      url: "/sync/push",
      headers: auth(),
      payload: {
        persona_id: personaB,
        machine_id: "dup-1",
        files: [older, newer],
      },
    });
    expect(oldestFirst.statusCode).toBe(200);
    expect(resp(oldestFirst).conflicts).toEqual([]);

    const filesB = resp(
      await app.inject({
        method: "POST",
        url: "/sync/pull",
        headers: auth(),
        payload: { persona_id: personaB },
      }),
    ).files!;
    expect(filesB).toHaveLength(1);
    expect(filesB[0].updated_at).toBe(2000);
    expect(filesB[0].ciphertext).toBe(b64("newer"));
  });

  test("three same-key entries compare against the staged row, not the DB", async () => {
    const persona = crypto.randomUUID();
    const v = (updatedAt: number): {
      key: string;
      ciphertext: string;
      nonce: string;
      tag: string;
      updated_at: number;
    } => ({
      key: "memory.md",
      ciphertext: b64(`v${updatedAt}`),
      nonce: NONCE,
      tag: "",
      updated_at: updatedAt,
    });

    // Seed the DB row at 1000 so a DB-first comparison would be visible.
    const seed = await app.inject({
      method: "POST",
      url: "/sync/push",
      headers: auth(),
      payload: {
        persona_id: persona,
        machine_id: "dup-2",
        files: [v(1000)],
      },
    });
    expect(seed.statusCode).toBe(200);

    // Batch [1500, 2000, 1800]: 1800 must conflict against the staged 2000,
    // not against the stale DB row (1000).
    const batch = await app.inject({
      method: "POST",
      url: "/sync/push",
      headers: auth(),
      payload: {
        persona_id: persona,
        machine_id: "dup-2",
        files: [v(1500), v(2000), v(1800)],
      },
    });
    expect(batch.statusCode).toBe(200);
    expect(resp(batch).conflicts).toEqual([
      { key: "memory.md", remote_updated_at: 2000, remote_machine: "dup-2" },
    ]);

    const files = resp(
      await app.inject({
        method: "POST",
        url: "/sync/pull",
        headers: auth(),
        payload: { persona_id: persona },
      }),
    ).files!;
    expect(files).toHaveLength(1);
    expect(files[0].updated_at).toBe(2000);
    expect(files[0].ciphertext).toBe(b64("v2000"));
  });

  test("pull with since filter returns only newer files", async () => {
    const persona = crypto.randomUUID();
    await app.inject({
      method: "POST",
      url: "/sync/push",
      headers: auth(),
      payload: {
        persona_id: persona,
        machine_id: "laptop-1",
        files: [
          { key: "memories.jsonl", ciphertext: b64("a"), nonce: NONCE, tag: "", updated_at: 1000 },
          { key: "topics.jsonl", ciphertext: b64("b"), nonce: NONCE, tag: "", updated_at: 2000 },
          { key: "candidates.jsonl", ciphertext: b64("c"), nonce: NONCE, tag: "", updated_at: 3000 },
        ],
      },
    });

    const pull = await app.inject({
      method: "POST",
      url: "/sync/pull",
      headers: auth(),
      payload: { persona_id: persona, since: 1500 },
    });
    const keys = resp(pull).files!.map((f) => f.key).sort();
    expect(keys).toEqual(["candidates.jsonl", "topics.jsonl"]);
  });
});

describe("status", () => {
  test("status aggregates per persona across machines", async () => {
    const personaA = crypto.randomUUID();
    const personaB = crypto.randomUUID();

    await app.inject({
      method: "POST",
      url: "/sync/push",
      headers: auth(),
      payload: {
        persona_id: personaA,
        machine_id: "laptop-1",
        files: [
          { key: "memories.jsonl", ciphertext: b64("x"), nonce: NONCE, tag: "", updated_at: 1000 },
          { key: "topics.jsonl", ciphertext: b64("x"), nonce: NONCE, tag: "", updated_at: 2000 },
        ],
      },
    });
    await app.inject({
      method: "POST",
      url: "/sync/push",
      headers: auth(),
      payload: {
        persona_id: personaA,
        machine_id: "desktop-7",
        files: [
          { key: "memory.md", ciphertext: b64("x"), nonce: NONCE, tag: "", updated_at: 3000 },
        ],
      },
    });
    await app.inject({
      method: "POST",
      url: "/sync/push",
      headers: auth(),
      payload: {
        persona_id: personaB,
        machine_id: "phone-9",
        files: [
          { key: "observations.jsonl", ciphertext: b64("x"), nonce: NONCE, tag: "", updated_at: 4000 },
        ],
      },
    });

    const r = await app.inject({
      method: "GET",
      url: "/sync/status",
      headers: auth(),
    });
    expect(r.statusCode).toBe(200);
    const personas = resp(r).personas!;
    const a = personas.find((p) => p.persona_id === personaA);
    const b = personas.find((p) => p.persona_id === personaB);

    expect(a).toBeDefined();
    expect(a!.files).toBe(3);
    expect(a!.last_sync).toBe(3000);
    expect([...a!.machines].sort()).toEqual(["desktop-7", "laptop-1"]);

    expect(b).toBeDefined();
    expect(b!.files).toBe(1);
    expect(b!.last_sync).toBe(4000);
    expect(b!.machines).toEqual(["phone-9"]);
  });
});

describe("delete persona", () => {
  test("delete removes all blobs for that persona only", async () => {
    const persona = crypto.randomUUID();
    const other = crypto.randomUUID();

    await app.inject({
      method: "POST",
      url: "/sync/push",
      headers: auth(),
      payload: {
        persona_id: persona,
        machine_id: "laptop-1",
        files: [
          { key: "memory.md", ciphertext: b64("x"), nonce: NONCE, tag: "", updated_at: 1000 },
        ],
      },
    });
    await app.inject({
      method: "POST",
      url: "/sync/push",
      headers: auth(),
      payload: {
        persona_id: other,
        machine_id: "laptop-1",
        files: [
          { key: "user-profile.md", ciphertext: b64("x"), nonce: NONCE, tag: "", updated_at: 1000 },
        ],
      },
    });

    const del = await app.inject({
      method: "DELETE",
      url: `/sync/persona/${persona}`,
      headers: auth(),
    });
    expect(del.statusCode).toBe(200);
    expect(resp(del)).toEqual({ ok: true });

    const pull = await app.inject({
      method: "POST",
      url: "/sync/pull",
      headers: auth(),
      payload: { persona_id: persona },
    });
    expect(resp(pull).files).toEqual([]);

    const otherPull = await app.inject({
      method: "POST",
      url: "/sync/pull",
      headers: auth(),
      payload: { persona_id: other },
    });
    expect(resp(otherPull).files).toHaveLength(1);
  });
});
