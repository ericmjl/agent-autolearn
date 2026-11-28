# autolearn-sync-server

A self-hosted backend for the autolearn sync protocol, implemented with Fastify, SQLite (via `bun:sqlite`, bun's built-in SQLite), and `bcrypt`-hashed API keys. The server is a dumb, E2E-encrypted key-value store: it never sees plaintext. All encryption/decryption happens client-side in `autolearn.py`. The same REST API is also implemented by the Convex backend; the CLI is backend-agnostic and needs only a `server_url` and API key.

## TLS is mandatory for remote deployments

The bearer API key is a **permanent credential** for every blob a user owns. Never send it over plaintext HTTP.

- Terminate TLS in front of this server (Caddy, nginx, or Traefik) and configure the CLI with an `https://` `server_url`.
- The CLI refuses `http://` for non-loopback hosts and only allows `http://localhost`, `http://127.0.0.1`, and `http://[::1]` (for local development).
- This container does **not** terminate TLS itself.

## Quick start

```bash
cd sync-server
bun install
bun run src/cli.ts
# -> autolearn-sync-server listening on :3001, data dir ./data
```

Defaults: `--port 3001`, `--data-dir ./data`. Run `bun run src/cli.ts --help` for flags. The server binds `0.0.0.0`; put it behind the TLS proxy described above for anything beyond loopback.

### Docker

The image runs as the unprivileged `bun` user (see `Dockerfile`), so the mounted data directory must be writable by that UID (or by the UID you pass explicitly):

```bash
docker run -d -p 3001:3001 \
  --user 1000:1000 \
  -v ./data:/data \
  ghcr.io/ericmjl/autolearn-sync
```

The image is built from `Dockerfile` (bun-based, exposes 3001, `/data` volume). `.dockerignore` keeps `node_modules`, local `data/`, env files, database files, and tests out of the build context. Then front it with TLS as described above.

## Scripts

| Script | Purpose |
|--------|---------|
| `bun run start` | Start the server (`src/cli.ts`) |
| `bun run dev` | Start with `--watch` (auto-reload on file changes) |
| `bun test` | Run the in-memory test suite |
| `bun run typecheck` | `tsc --noEmit` over `src/` and `test/` |

## API

All endpoints except `/sync/register` require `Authorization: Bearer <api_key>`. Unauthorized requests return `401 {"error":"unauthorized"}`. See [`../docs/designs/sync/protocol-LLD.md`](../docs/designs/sync/protocol-LLD.md) for the authoritative spec.

| Method & path | Body | Purpose |
|---------------|------|---------|
| `POST /sync/register` | `{ "api_key": "…" }` (≥ 32 chars) | Provision a user; always `201 {"ok":true}` (no `user_id`, no 409), `400` on short/missing key |
| `POST /sync/push` | `{ persona_id, machine_id, files: [{ key, ciphertext, nonce, tag, updated_at }] }` | Upsert blobs; returns `{ ok, conflicts: [{ key, remote_updated_at, remote_machine }] }` |
| `POST /sync/pull` | `{ persona_id, since?: number }` | Return blobs newer than `since` (or all if omitted) |
| `GET /sync/status` | — | One entry per persona: `{ persona_id, files, last_sync, machines: [] }` |
| `DELETE /sync/persona/:persona_id` | — | Delete all blobs for that persona; returns `{ ok: true }` |

Registration example:

```json
{ "ok": true }
```

The response is uniform whether or not the key was already registered, so the endpoint is not an oracle for "does this key exist?". New keys must be at least 32 characters; already-registered shorter keys keep authenticating (they are looked up by hash, not re-validated).

The `ciphertext`, `nonce`, and `tag` fields are stored verbatim — the server does not interpret them. In practice the Python `cryptography` AES-GCM API appends the tag to the ciphertext, so the CLI sends `tag: ""` and embeds the tag inside `ciphertext`. The server is agnostic to this. `key` must be one of the eight sync files (`memories.jsonl`, `topics.jsonl`, `candidates.jsonl`, `memory.context.md`, `memory.md`, `user-profile.md`, `observations.jsonl`, `config.yaml`).

## Limits

These are enforced before any row is written, so a rejected request leaves the store untouched.

| Limit | Value | Failure |
|-------|-------|---------|
| `files[]` length | ≤ 32 | `400 {"error":"too many files"}` |
| `persona_id` / `machine_id` | ≤ 256 characters each | `400 {"error":"invalid request","reason":…}` |
| `key` | must be one of the eight sync files | `400 {"error":"invalid file","key":…,"reason":…}` |
| `tag` | ≤ 128 characters (dead compat field, still stored) | `400 {"error":"invalid file",…}` |
| `nonce` | base64 decoding to 12 bytes | `400 {"error":"invalid file",…}` |
| `ciphertext` | base64, ≤ 8 MiB encoded per file | `400 {"error":"invalid file",…}` |
| `updated_at` | integer ≥ 0 (strings/floats/null rejected) | `400 {"error":"invalid file",…}` |
| request body | 64 MiB (`AUTOLEARN_SYNC_BODY_LIMIT_MB`) | `413` from Fastify |
| per-user quota | 128 MiB of stored row data — every TEXT column (ciphertext, nonce, tag, persona/machine ids, file key); replacements count as a delta (`AUTOLEARN_SYNC_QUOTA_BYTES`) | `413 {"error":"quota exceeded"}` |
| `POST /sync/register` | 10 requests/min/IP (`AUTOLEARN_REGISTER_LIMIT`), min key 32 chars | `429 {"error":"rate limited"}` + `Retry-After: 60` |
| auth failures | 20 failures/min/IP (`AUTOLEARN_AUTH_FAIL_LIMIT`), then 429 | `429 {"error":"rate limited"}` + `Retry-After: 60` |

**Single-process assumption:** the rate limiter is an in-process token bucket (a `Map`, no timers, no external store). Running multiple replicas behind a load balancer gives each replica its own budget; for the intended single-container deployment that is the whole limiter. Successful authentications never consume auth-failure tokens.

**Reverse-proxy IP caveat.** `req.ip` is the TCP peer, and this server leaves Fastify's `trustProxy` at its default (`false`). Deployed behind the TLS proxy described above, every request therefore appears to come from the proxy, so the per-IP register/auth-failure buckets become effectively **global** (a single shared burst budget). Enabling `trustProxy` makes `req.ip` follow `X-Forwarded-For`, which a client can spoof unless the proxy overwrites that header **and** the server port is unreachable from untrusted networks. This server does not enable `trustProxy`: keep it reachable only by the proxy and treat the limiter as a global burst cap in that topology.

## File modes

The data directory is created (and re-chmod-ed) `0700`; `sync.db` is `0600`. The SQLite WAL/SHM sidecars (`sync.db-wal`, `sync.db-shm`) are created on the first write by SQLite with the process umask, so they may be `0644` under a permissive umask — the containing `0700` directory is the access boundary. Back up the whole directory, not just the `.db` file.

## Deviations from LLD

Documented divergences from [`../docs/designs/sync/protocol-LLD.md`](../docs/designs/sync/protocol-LLD.md), recorded so the parent doc-coherence pass can reconcile them:

1. **Client-sent `updated_at`** (departs from LLD Edge Case 4, line 228). The LLD narrative says "updated_at is server-assigned on push, not client-reported", but the LLD request body on lines 27–35 shows `updated_at` as client-sent. This server implements **client-sent**: the value in the request body is stored verbatim and used for last-write-wins comparison. This matches what the CLI actually sends and keeps the server stateless w.r.t. client clocks (clock skew is the client's concern, surfaced via the `conflicts` array).

2. **`POST /sync/register`** (added; not in LLD). The LLD specifies bcrypt hashing (line 173, SYNC-PROTO-003) but never specifies *how* a user obtains an API key or gets their `user_id` row inserted. This endpoint fills that gap: the user chooses an API key of at least 32 characters, the server hashes it with bcrypt and stores `user_id = sha256(api_key)` (hex). The reply is a uniform `201 {"ok":true}` — it never reveals the `user_id` or whether the key already existed. This is the provisioning flow the CLI's `sync login` targets.

3. **bcrypt verification cache**. A per-process in-memory `Map` caches successful `bcrypt.compare` results, keyed by `user_id + ":" + sha256(api_key)`, bounded to 1024 entries with LRU eviction. bcrypt is intentionally slow (~100ms at cost 10); without caching every authenticated request would pay that cost. Only positive verifications are cached — failed attempts always fall through to bcrypt so brute-force is not accelerated — and failures are separately rate-limited per IP. The cache does not survive restart. Tunable via `AUTOLEARN_BCRYPT_COST` (default `10`).

4. **`bun:sqlite` instead of `better-sqlite3`** (departs from LLD line 168). The LLD specified `better-sqlite3`, but bun maintains a hard, name-based blocklist for that package ([oven-sh/bun#4290](https://github.com/oven-sh/bun/issues/4290)) because bun uses JavaScriptCore and cannot load better-sqlite3's V8/nan C++ addon. The server now uses `bun:sqlite`, which is built into bun, has a near-identical API (`prepare/get/all/run/exec`), and requires zero native build steps. The only observable difference is the absence of a `.pragma()` convenience method — pragmas are set via `db.exec("PRAGMA ...")` instead. The LLD has been updated to reflect this.

## Repo split migration

`sync-server/` has **zero source-level dependencies** on `autolearn.py`, `plugin/`, or `skills/`. To split it into its own repository while preserving history:

```bash
git filter-repo --subdirectory-filter sync-server/
```

The Docker image `ghcr.io/ericmjl/autolearn-sync` then publishes from that repo. Versioning tracks the **API spec** in [`../docs/designs/sync/protocol-LLD.md`](../docs/designs/sync/protocol-LLD.md), not autolearn's version. The contract between CLI and server is the REST API, so the two can release independently as long as the API shape stays stable.
