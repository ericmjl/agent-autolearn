import type { FastifyInstance } from "fastify";
import type { Db } from "../db";
import {
  MAX_FILES,
  MAX_MACHINE_ID_CHARS,
  MAX_PERSONA_ID_CHARS,
  quotaLimit,
  validateFile,
  type PushFile,
} from "../validate";

interface PushBody {
  persona_id?: unknown;
  machine_id?: unknown;
  files?: unknown;
}

interface ExistingRow {
  updated_at: number;
  machine_id: string;
  row_bytes: number;
}

interface Conflict {
  key: string;
  remote_updated_at: number;
  remote_machine: string;
}

const pushPlugin = async (
  app: FastifyInstance,
  opts: { db: Db },
): Promise<void> => {
  app.post<{ Body: PushBody }>("/sync/push", async (req, reply) => {
    const userId = req.user!.user_id;
    const personaId = req.body?.persona_id;
    const machineId = req.body?.machine_id;
    const files = req.body?.files;

    if (
      typeof personaId !== "string" ||
      personaId.length === 0 ||
      typeof machineId !== "string" ||
      machineId.length === 0 ||
      !Array.isArray(files)
    ) {
      return reply
        .code(400)
        .send({ error: "persona_id, machine_id, and files[] are required" });
    }

    // Bound the stored metadata before anything is written: it is stored
    // TEXT and counted toward the per-user quota, so an unbounded value
    // would otherwise be a quota bypass.
    if (personaId.length > MAX_PERSONA_ID_CHARS) {
      return reply.code(400).send({
        error: "invalid request",
        reason: `persona_id exceeds ${MAX_PERSONA_ID_CHARS} characters`,
      });
    }
    if (machineId.length > MAX_MACHINE_ID_CHARS) {
      return reply.code(400).send({
        error: "invalid request",
        reason: `machine_id exceeds ${MAX_MACHINE_ID_CHARS} characters`,
      });
    }

    if (files.length > MAX_FILES) {
      return reply.code(400).send({ error: "too many files" });
    }

    // Validate the whole batch before touching the DB: a partially applied
    // push would leave the client's high-water mark inconsistent.
    const validated: PushFile[] = [];
    for (const raw of files) {
      const result = validateFile(raw);
      if (!result.ok) {
        const rawKey =
          typeof raw === "object" && raw !== null && !Array.isArray(raw)
            ? (raw as Record<string, unknown>).key
            : undefined;
        return reply.code(400).send({
          error: "invalid file",
          key: typeof rawKey === "string" ? rawKey : null,
          reason: result.reason,
        });
      }
      validated.push(result.file);
    }

    const selectExisting = opts.db.prepare(
      `SELECT updated_at, machine_id,
              LENGTH(CAST(ciphertext AS BLOB)) + LENGTH(CAST(nonce AS BLOB)) +
              LENGTH(CAST(tag AS BLOB)) + LENGTH(CAST(persona_id AS BLOB)) +
              LENGTH(CAST(machine_id AS BLOB)) + LENGTH(CAST(file_key AS BLOB))
                AS row_bytes
       FROM sync_store
       WHERE user_id = ? AND persona_id = ? AND file_key = ?`,
    );
    const upsert = opts.db.prepare(
      `INSERT INTO sync_store (user_id, persona_id, file_key, ciphertext, nonce, tag, machine_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, persona_id, file_key) DO UPDATE SET
         ciphertext = excluded.ciphertext,
         nonce      = excluded.nonce,
         tag        = excluded.tag,
         machine_id = excluded.machine_id,
         updated_at = excluded.updated_at`,
    );

    const conflicts: Conflict[] = [];
    const toUpsert: PushFile[] = [];
    // Running view of the rows this batch has already staged, so duplicate
    // keys inside one request behave like sequential pushes: the newest entry
    // wins, an older duplicate is reported as a conflict, and the quota delta
    // is measured against the staged row rather than the stale DB row.
    const pending = new Map<string, ExistingRow>();
    let delta = 0;

    // Conflict resolution first (unchanged semantics), then quota. The
    // quota delta is (new row bytes - current row bytes), so replacing a
    // row with the same or smaller payload never falsely trips the quota.
    for (const f of validated) {
      const stored = selectExisting.get(userId, personaId, f.key) as
        | ExistingRow
        | undefined;
      const existing = pending.get(f.key) ?? stored;
      // Conflict: remote is strictly newer than incoming -> keep remote.
      if (existing && existing.updated_at > f.updated_at) {
        conflicts.push({
          key: f.key,
          remote_updated_at: existing.updated_at,
          remote_machine: existing.machine_id,
        });
        continue;
      }
      const newRowBytes =
        Buffer.byteLength(f.ciphertext, "utf8") +
        Buffer.byteLength(f.nonce, "utf8") +
        Buffer.byteLength(f.tag, "utf8") +
        Buffer.byteLength(f.key, "utf8") +
        Buffer.byteLength(personaId, "utf8") +
        Buffer.byteLength(machineId, "utf8");
      delta += newRowBytes - (existing ? existing.row_bytes : 0);
      pending.set(f.key, {
        updated_at: f.updated_at,
        machine_id: machineId,
        row_bytes: newRowBytes,
      });
      toUpsert.push(f);
    }

    // Every stored TEXT column counts toward the quota, not just ciphertext:
    // per-file caps alone would otherwise leave persona/machine/tag as an
    // unbounded side channel.
    const totalRow = opts.db
      .prepare(
        `SELECT COALESCE(SUM(
           LENGTH(CAST(ciphertext AS BLOB)) + LENGTH(CAST(nonce AS BLOB)) +
           LENGTH(CAST(tag AS BLOB)) + LENGTH(CAST(persona_id AS BLOB)) +
           LENGTH(CAST(machine_id AS BLOB)) + LENGTH(CAST(file_key AS BLOB))
         ), 0) AS total
         FROM sync_store WHERE user_id = ?`,
      )
      .get(userId) as { total: number };

    if (totalRow.total + delta > quotaLimit()) {
      return reply.code(413).send({ error: "quota exceeded" });
    }

    for (const f of toUpsert) {
      upsert.run(
        userId,
        personaId,
        f.key,
        f.ciphertext,
        f.nonce,
        f.tag,
        machineId,
        f.updated_at,
      );
    }

    return reply.send({ ok: true, conflicts });
  });
};

export default pushPlugin;
