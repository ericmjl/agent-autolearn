import { Database } from "bun:sqlite";
import path from "node:path";
import fs from "node:fs";

export type Db = Database;

/** chmod that tolerates odd filesystems (e.g. mounts without POSIX modes). */
function chmodBestEffort(target: string, mode: number): void {
  try {
    fs.chmodSync(target, mode);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP") return;
    throw err;
  }
}

export function openDb(dataDir: string): Db {
  let dbPath: string;
  if (dataDir === ":memory:") {
    dbPath = ":memory:";
  } else {
    // 0700 cannot be relied on from the mode alone: the process umask can
    // strip it, so chmod after creation (C10).
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    chmodBestEffort(dataDir, 0o700);
    dbPath = path.join(dataDir, "sync.db");
  }
  const db = new Database(dbPath);
  if (dbPath !== ":memory:") {
    // The DB holds user_id (= sha256 of API keys) and all ciphertext. The
    // WAL/SHM sidecars are created later (first write) with the process
    // umask; see README "File modes".
    chmodBestEffort(dbPath, 0o600);
  }
  // bun:sqlite has no .pragma() helper; set via exec. foreign_keys is
  // scoped to this connection (SQLite default), WAL persists in the db file.
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  initSchema(db);
  return db;
}

export function initSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      user_id       TEXT PRIMARY KEY,
      api_key_hash  TEXT NOT NULL,
      created_at    INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sync_store (
      user_id    TEXT NOT NULL,
      persona_id TEXT NOT NULL,
      file_key   TEXT NOT NULL,
      ciphertext TEXT NOT NULL,
      nonce      TEXT NOT NULL,
      tag        TEXT NOT NULL,
      machine_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, persona_id, file_key),
      FOREIGN KEY (user_id) REFERENCES users(user_id)
    );
  `);
  // The composite PRIMARY KEY covers user_id as a prefix, so the quota
  // SUM(LENGTH(ciphertext)) scan needs no extra index.
}
