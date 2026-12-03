/**
 * Autolearn Plugin — shared core for all harness adapters.
 *
 * All harness-independent logic lives here: store management, config,
 * redaction, memory composition, sync, the review wrapper script, review
 * formatting, throttles, and detached subprocess spawning. The enforced
 * methodology (review every N user messages, idle + exit reviews, one
 * skill change per review, multi-layer throttle) is defined HERE so every
 * harness adapter gets identical behavior.
 *
 * Consumers (shells — each ~300 lines of harness-specific event plumbing):
 *   plugin/autolearn.js     — OpenCode v1 shell (function default export)
 *   plugin/autolearn-v2.js  — OpenCode v2 shell (plain-object plugin)
 *   plugin/autolearn-pi.ts  — pi shell (ExtensionAPI)
 *
 * No imports outside Node/Bun builtins so the module resolves under both
 * plugin loaders without a package.json or node_modules.
 *
 * Environment variables:
 *   AUTOLEARN_HOME     - Base directory (default: ~/.autolearn)
 *   AUTOLEARN_DISABLED - Set to "1" to disable
 *   AUTOLEARN_DEBUG    - Set to "1" for debug logging
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs"
import { spawn as nodeSpawn, execFileSync } from "child_process"
import { homedir } from "os"
import { dirname, join } from "path"

export const AL_HOME = process.env.AUTOLEARN_HOME || join(homedir(), ".autolearn")
export const PERSONAS_DIR = join(AL_HOME, "personas")
export const DEFAULT_PERSONA_DIR = join(PERSONAS_DIR, "default")
export const CONFIG_FILE = join(DEFAULT_PERSONA_DIR, "config.yaml")
export const MEMORY_FILE = join(DEFAULT_PERSONA_DIR, "memory.context.md")
export const LEGACY_MEMORY_FILE = join(DEFAULT_PERSONA_DIR, "memory.md")
export const USER_FILE = join(DEFAULT_PERSONA_DIR, "user-profile.md")
export const OBS_FILE = join(DEFAULT_PERSONA_DIR, "observations.jsonl")
export const BIN_DIR = join(DEFAULT_PERSONA_DIR, "bin")
export const REVIEWS_DIR = join(DEFAULT_PERSONA_DIR, "reviews")
export const SKILLS_DIR = join(DEFAULT_PERSONA_DIR, "skills")
export const ARCHIVE_DIR = join(SKILLS_DIR, ".archive")
export const WRAPPER_SCRIPT = join(BIN_DIR, "review-runner.sh")
// Activity-coupled curator trigger (issue #23). The state file is written by
// the Python CLI (`curator run` saves last_run on EVERY run, including
// no-transition runs); the JS side only reads it.
export const CURATOR_STATE_FILE = join(DEFAULT_PERSONA_DIR, ".curator_state.json")
// Machine-wide (like THROTTLE_FILE): written at spawn time so a curator run
// that dies before saving state cannot trigger a retry storm on every
// subsequent review.
export const CURATOR_COOLDOWN_FILE = join(AL_HOME, ".curator_cooldown")
export const CURATOR_COOLDOWN_MS = 3600000 // 1h
export const SYNC_CONFIG_FILE = join(AL_HOME, "sync.yaml")
export const SALT_FILE = join(AL_HOME, ".encryption_salt")
// Skills consolidated into a single `autolearn` skill (scripts/ moved from
// autolearn-reviewer). Resolve the new path, fall back to the legacy one for
// installs that predate the consolidation.
function resolveCli() {
  const fresh = join(homedir(), ".agents", "skills", "autolearn", "scripts", "autolearn.py")
  try { if (existsSync(fresh)) return fresh } catch {}
  return join(homedir(), ".agents", "skills", "autolearn-reviewer", "scripts", "autolearn.py")
}
export const AUTOLEARN_CLI = resolveCli()
export const THRESHOLD_DEFAULT = 5 // in USER messages (exchanges), not assistant turns
export const STALE_DAYS_DEFAULT = 30
export const IDLE_COOLDOWN_MS = 300000
export const MIN_INTERVAL_DEFAULT_MS = 180000 // 3 min between review starts, global (serializes bursts; dedupe handles same-content)
export const MAX_REVIEWS_PER_DAY_DEFAULT = 60 // hard ceiling across all projects (~2.5/hr sustained)
export const REVIEW_HEADING = "# Autolearn Review"
export const DEBUG = process.env.AUTOLEARN_DEBUG === "1"
export const DBG_FILE = join(AL_HOME, "debug.log")

export function dbg(...args) {
  if (!DEBUG) return
  const msg = args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ")
  try { appendFileSync(DBG_FILE, `[${new Date().toISOString()}] ${msg}\n`) } catch {}
}

// @spec CM-TC-006
export const SECRET_RE =
  /(api[_-]?key|token|secret|password|authorization|credentials?|auth)(["\s:=]+)([A-Za-z]+\s+)?([A-Za-z0-9_\-/.+=]{8,})/gi

// @spec CM-TC-006
export function redact(str) {
  if (!str) return str
  return str.replace(SECRET_RE, "$1$2$3[REDACTED]")
}

// @spec KS-MEM-001 (ensures directory tree exists before any operation)
export function ensureStore() {
  migrateToPersonas()
  mkdirSync(DEFAULT_PERSONA_DIR, { recursive: true })
  mkdirSync(BIN_DIR, { recursive: true })
  mkdirSync(SKILLS_DIR, { recursive: true })
  mkdirSync(ARCHIVE_DIR, { recursive: true })
  mkdirSync(REVIEWS_DIR, { recursive: true })
  if (!existsSync(MEMORY_FILE)) {
    writeFileSync(MEMORY_FILE, "# Autolearn Memory\n\n<!-- Managed by autolearn. -->\n\n")
  }
  if (!existsSync(USER_FILE)) {
    writeFileSync(USER_FILE, "# User Profile\n\n<!-- Managed by autolearn. -->\n\n")
  }
  if (!existsSync(CONFIG_FILE)) {
    writeFileSync(CONFIG_FILE, `review_threshold: ${THRESHOLD_DEFAULT}\nsession_review_on_idle: true\nmax_conversation_buffer: 50\nmin_interval_ms: ${MIN_INTERVAL_DEFAULT_MS}\ncurator_interval_days: 7\nstale_after_days: 30\narchive_after_days: 90\n`)
  }
  ensureWrapper()
}

// Phase 3 migration: move flat ~/.autolearn/ files to personas/default/
function migrateToPersonas() {
  if (existsSync(PERSONAS_DIR)) return
  const flatFiles = ["memory.md", "user-profile.md", "config.yaml", "observations.jsonl", "strengths.json", ".curator_state.json"]
  const hasFlat = flatFiles.some(f => { try { return existsSync(join(AL_HOME, f)) } catch { return false } })
  const hasSkills = existsSync(join(AL_HOME, "skills"))
  if (!hasFlat && !hasSkills) return

  mkdirSync(DEFAULT_PERSONA_DIR, { recursive: true })
  for (const f of flatFiles) {
    const src = join(AL_HOME, f)
    try {
      if (existsSync(src) && !statSync(src).isDirectory()) {
        renameSync(src, join(DEFAULT_PERSONA_DIR, f))
      }
    } catch {}
  }
  for (const d of ["skills", "reviews", "bin"]) {
    const srcDir = join(AL_HOME, d)
    try {
      if (existsSync(srcDir) && statSync(srcDir).isDirectory() && !existsSync(join(DEFAULT_PERSONA_DIR, d))) {
        renameSync(srcDir, join(DEFAULT_PERSONA_DIR, d))
      }
    } catch {}
  }
  dbg("MIGRATED flat layout to", DEFAULT_PERSONA_DIR)
}

// @spec SYNC-PROTO-012, SYNC-PROTO-013
export function syncBackground(command) {
  if (!process.env.AUTOLEARN_SYNC_API_KEY) return
  if (!existsSync(SYNC_CONFIG_FILE)) return
  if (!existsSync(SALT_FILE)) return
  if (!existsSync(AUTOLEARN_CLI)) return

  // Honor sync_on_start / sync_after_review config flags
  try {
    const syncYaml = readFileSync(SYNC_CONFIG_FILE, "utf-8")
    if (command === "pull" && /sync_on_start:\s*false/.test(syncYaml)) return
    if (command === "push" && /sync_after_review:\s*false/.test(syncYaml)) return
  } catch {}

  try {
    spawnDetached(["uv", "run", AUTOLEARN_CLI, "sync", command], { cwd: process.cwd() })
    dbg(`SYNC ${command} spawned in background`)
  } catch (err) {
    dbg(`SYNC ${command} failed to spawn:`, err.message)
  }
}

// Detached subprocess spawn that works under both OpenCode v1 (Bun runtime)
// and v2 (Bun-implemented Node compat). Bun.spawn is preferred where
// available to preserve v1 behavior exactly; child_process elsewhere.
// Pass { unref: true } for fire-and-forget children that must not keep the
// host's event loop alive (e.g. memory compose).
export function spawnDetached(cmd, opts = {}) {
  const { unref, ...spawnOpts } = opts
  if (typeof Bun !== "undefined" && typeof Bun.spawn === "function") {
    const proc = Bun.spawn(cmd, {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
      detached: true,
      ...spawnOpts,
      env: spawnOpts.env || { ...process.env },
    })
    try { unref ? proc.unref() : proc.ref() } catch {}
    return proc
  }
  const proc = nodeSpawn(cmd[0], cmd.slice(1), {
    stdio: "ignore",
    detached: true,
    ...spawnOpts,
    env: spawnOpts.env || { ...process.env },
  })
  // A missing runtime (e.g. `uv` not on the host's PATH) raises 'error'
  // asynchronously; without a listener it is an uncaught exception that takes
  // the whole harness process down with it.
  proc.on("error", (err) => {
    try { console.error("[autolearn] spawn failed:", cmd[0], err?.message) } catch {}
  })
  try { proc.unref() } catch {}
  return proc
}

// Windows shim: the review wrapper is a POSIX sh script, which Bun.spawn
// cannot execute directly on win32. Run it via Git Bash instead.
//
// Git for Windows is not always in Program Files: Scoop, Chocolatey, winget
// and portable installs put it elsewhere, and the managed OpenCode server may
// not have `bash` on PATH even when `git` is (issue #39). Ask git itself where
// it lives, then look for bash next to it.
function findGitBash() {
  const candidates = [process.env.OPENCODE_GIT_BASH_PATH]
  try {
    const execPath = execFileSync("git", ["--exec-path"], { encoding: "utf8", timeout: 5000 }).trim()
    // <git-root>/mingw64/libexec/git-core -> <git-root>/bin/bash.exe
    let dir = execPath
    for (let i = 0; i < 5 && dir; i++) {
      dir = dirname(dir)
      candidates.push(join(dir, "bin", "bash.exe"))
    }
  } catch {}
  candidates.push(
    "C:/Program Files/Git/bin/bash.exe",
    "C:/Program Files (x86)/Git/bin/bash.exe",
  )
  for (const c of candidates) {
    if (!c) continue
    try { if (existsSync(c)) return c } catch {}
  }
  return "bash"
}

// The wrapper is a POSIX sh script; win32 cannot exec it directly, so route
// it through Git Bash. Returns the argv to spawn for the given platform.
export function wrapperCommand(args, platform = process.platform) {
  return platform === "win32" ? [findGitBash(), WRAPPER_SCRIPT, ...args] : [WRAPPER_SCRIPT, ...args]
}

// The wrapper is harness-aware: it runs the review under the binary named by
// AUTOLEARN_HARNESS_BIN (set by each shell: v1 pins `opencode`, v2 pins
// `opencode2`, the pi shell pins `pi`), falling back to
// AUTOLEARN_OPENCODE_BIN (legacy name, still honored), then to detection.
// pi runs reviews as one-shot print-mode processes with --no-session, so no
// session cleanup is needed; opencode keeps the run/delete dance (v2 via the
// HTTP API, which has no `session delete` CLI subcommand).
const WRAPPER_CONTENT = `#!/bin/sh
# Autolearn review runner - runs an opencode review, deletes the session,
# then pushes the updated store via sync (if configured).
# Works with OpenCode v1 (opencode) and v2 beta (opencode2).
# Args: $1 = path to the review markdown file (streamed to the harness on
# stdin); remaining args pass through to \`<binary> run --format json\`.
#
# Wrapper-side throttle (defense in depth): plugin instances already in
# memory predate the in-plugin throttle and keep calling this script, so
# gate HERE as well. Three gates, keyed on wrapper-owned state that is
# independent of the plugin's .last_review_lock (so the two layers never
# cancel each other out):
#   1. one review executing at a time (atomic mkdir claim)
#   2. min_interval_ms between review STARTS (default 30m, config-overridable)
#   3. an identical conversation section never runs twice
# ensureWrapper() rewrites this file on every plugin load, so a manual triage
# edit to the wrapper no longer silently reverts (2026-09-04: the un-gated
# wrapper was restored by a fresh plugin load mid-incident and the fleet
# respawned).
AL="\${AUTOLEARN_HOME:-\$HOME/.autolearn}"
GATE="\$AL/.review_gate"
LOCK="\$AL/.last_wrapper_review"
# Default 3 min: serialize bursts machine-wide without starving cadence.
# (The in-plugin dedupe gate handles the same-conversation case.)
MIN_INTERVAL_MS=180000
CFG="\$AL/personas/default/config.yaml"
if [ -f "\$CFG" ]; then
  MI=\$(sed -n 's/^min_interval_ms:[[:space:]]*//p' "\$CFG" | head -1 | tr -d '[:space:]')
  case "\$MI" in ''|*[!0-9]*) ;; *) MIN_INTERVAL="\$MI" ;; esac
fi
# Convert ms -> seconds for the shell arithmetic.
MIN_INTERVAL_S=\$(( MIN_INTERVAL / 1000 ))
NOW=\$(date +%s)
# ---- Curator mode (activity-coupled trigger, issue #23) ----
# Invoked as: review-runner.sh --curator
# MUST run before the review gates below: it has its OWN single-flight gate
# and never touches GATE/LOCK, so a curator run neither consumes a review
# interval nor serializes against reviews. Stale reclaim is 1h (a
# consolidation session can legitimately run long) vs the review gate's 15m.
if [ "\$1" = "--curator" ]; then
  CGATE="\$AL/.curator_gate"
  if ! mkdir "\$CGATE" 2>/dev/null; then
    CGAGE=\$(cat "\$CGATE/ts" 2>/dev/null || echo 0)
    case "\$CGAGE" in ''|*[!0-9]*) CGAGE=0 ;; esac
    if [ \$((NOW - CGAGE)) -gt 3600 ]; then
      rm -rf "\$CGATE"
      mkdir "\$CGATE" 2>/dev/null || exit 0
    else
      exit 0
    fi
  fi
  printf '%s\\n' "\$NOW" > "\$CGATE/ts" 2>/dev/null
  trap 'rm -rf "\$CGATE" 2>/dev/null' EXIT
  OC="\${AUTOLEARN_HARNESS_BIN:-\${AUTOLEARN_OPENCODE_BIN:-}}"
  if [ -z "\$OC" ]; then
    if command -v pi >/dev/null 2>&1; then OC=pi
    elif command -v opencode2 >/dev/null 2>&1; then OC=opencode2
    else OC=opencode; fi
  fi
  CPROMPT="Load the autolearn skill and follow references/curator.md to run the curator."
  if [ "\$(basename "\$OC")" = "pi" ]; then
    printf '%s' "\$CPROMPT" | "\$OC" -p --no-session -na >/dev/null 2>&1
  else
    COUT=\$(mktemp "\${TMPDIR:-/tmp}/alcurator.XXXXXX")
    "\$OC" run --format json --agent autolearn-reviewer "\$CPROMPT" > "\$COUT" 2>/dev/null
    CSID=\$(sed -n 's/.*"sessionID"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "\$COUT" | head -1)
    rm -f "\$COUT"
    if [ -n "\$CSID" ]; then
      case "\$(basename "\$OC")" in
        opencode2) "\$OC" api delete "/api/session/\$CSID" >/dev/null 2>&1 ;;
        *)         "\$OC" session delete "\$CSID" >/dev/null 2>&1 ;;
      esac
    fi
  fi
  # Same aftercare as the review path: push post-curator state when sync is
  # configured; stay silent otherwise.
  AL_CLI="\$HOME/.agents/skills/autolearn/scripts/autolearn.py"
  [ -f "\$AL_CLI" ] || AL_CLI="\$HOME/.agents/skills/autolearn-reviewer/scripts/autolearn.py"
  if [ -n "\${AUTOLEARN_SYNC_API_KEY}" ] && [ -f "\${HOME}/.autolearn/.encryption_salt" ] && [ -f "\$AL_CLI" ]; then
    uv run "\$AL_CLI" sync push >/dev/null 2>&1
  fi
  exit 0
fi
# $1 is the review markdown PATH (not its content): the file is streamed to
# the harness on stdin, keeping the command line small. Windows caps a
# process command line at 32,767 chars; content-as-argv broke reviews over
# ~32 KB with ENAMETOOLONG (issue #21).
REVIEW_FILE="\$1"
shift
# Gate 3 first (cheap, no state change): identical conversation → skip.
CONV=\$(sed -n '/## Conversation/,\$p' "\$REVIEW_FILE" 2>/dev/null)
HASH=""
if [ -n "\$CONV" ]; then
  HASH=\$(printf '%s' "\$CONV" | md5 -q 2>/dev/null || printf '%s' "\$CONV" | md5sum | cut -d' ' -f1)
  OLDHASH=\$(cut -d: -f2 "\$LOCK" 2>/dev/null)
  if [ -n "\$HASH" ] && [ -n "\$OLDHASH" ] && [ "\$HASH" = "\$OLDHASH" ]; then
    exit 0
  fi
fi
# Gate 2: start-to-start spacing (seconds).
LAST=\$(cut -d: -f1 "\$LOCK" 2>/dev/null)
case "\$LAST" in ''|*[!0-9]*) LAST=0 ;; esac
if [ \$(( NOW - LAST )) -lt "\$MIN_INTERVAL_S" ]; then
  exit 0
fi
# Gate 1: atomic claim. Losers exit; a gate older than 15 min is stale
# (crashed run) and gets reclaimed.
if ! mkdir "\$GATE" 2>/dev/null; then
  GAGE=\$(cat "\$GATE/ts" 2>/dev/null || echo 0)
  case "\$GAGE" in ''|*[!0-9]*) GAGE=0 ;; esac
  if [ \$((NOW - GAGE)) -gt 900 ]; then
    rm -rf "\$GATE"
    mkdir "\$GATE" 2>/dev/null || exit 0
  else
    exit 0
  fi
fi
printf '%s\\n' "\$NOW" > "\$GATE/ts" 2>/dev/null
trap 'rm -rf "\$GATE" 2>/dev/null' EXIT
# Record start BEFORE running so a killed review still consumes the interval
# (fail-safe: a broken binary must not cause an endless retry loop).
printf '%s:%s\\n' "\$NOW" "\$HASH" > "\$LOCK" 2>/dev/null
OC="\${AUTOLEARN_HARNESS_BIN:-\${AUTOLEARN_OPENCODE_BIN:-}}"
if [ -z "\$OC" ]; then
  if command -v pi >/dev/null 2>&1; then OC=pi
  elif command -v opencode2 >/dev/null 2>&1; then OC=opencode2
  else OC=opencode; fi
fi
# pi branch: one-shot print-mode review, ephemeral (--no-session),
# project-local resources ignored (-na), review md piped on stdin.
if [ "\$(basename "\$OC")" = "pi" ]; then
  "\$OC" -p --no-session -na < "\$REVIEW_FILE" >/dev/null 2>&1
  AL_CLI="\$HOME/.agents/skills/autolearn/scripts/autolearn.py"
  [ -f "\$AL_CLI" ] || AL_CLI="\$HOME/.agents/skills/autolearn-reviewer/scripts/autolearn.py"
  if [ -n "\${AUTOLEARN_SYNC_API_KEY:-}" ] && [ -f "\${HOME}/.autolearn/.encryption_salt" ] && [ -f "\$AL_CLI" ]; then
    uv run "\$AL_CLI" sync push >/dev/null 2>&1
  fi
  exit 0
fi
OUT=\$(mktemp "\${TMPDIR:-/tmp}/alreview.XXXXXX")
"\$OC" run --format json "\$@" < "\$REVIEW_FILE" > "\$OUT" 2>/dev/null
# BRE backslashes below are DOUBLED (\\\\, \\1) because this script lives
# inside a JS template literal — single backslashes get eaten by the escape
# evaluation (\\( -> ( , \\1 -> 0x01 control char under Bun) and the sed
# silently extracts nothing (issue #15).
# Output contract (verified against opencode v1.0.142..v1.18.31 and v2.0.3):
# both binaries emit "run --format json" as JSONL with a top-level
# "sessionID" on every line, so line-by-line sed extraction is safe.
SID=\$(sed -n 's/.*"sessionID"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "\$OUT" | head -1)
rm -f "\$OUT"
if [ -n "\$SID" ]; then
  case "\$(basename "\$OC")" in
    opencode2) "\$OC" api delete "/api/session/\$SID" >/dev/null 2>&1 ;;
    *)         "\$OC" session delete "\$SID" >/dev/null 2>&1 ;;
  esac
fi
# Push after review completes so reviewer-written changes are included.
# Stays silent when sync isn't configured (no API key or no salt).
AL_CLI="\$HOME/.agents/skills/autolearn/scripts/autolearn.py"
[ -f "\$AL_CLI" ] || AL_CLI="\$HOME/.agents/skills/autolearn-reviewer/scripts/autolearn.py"
if [ -n "\${AUTOLEARN_SYNC_API_KEY}" ] && [ -f "\$HOME/.autolearn/.encryption_salt" ] && [ -f "\$AL_CLI" ]; then
  uv run "\$AL_CLI" sync push >/dev/null 2>&1
fi
`

function ensureWrapper() {
  try {
    // The wrapper is the last line of defense for plugin instances still in
    // memory from before an upgrade (their OLD ensureWrapper would otherwise
    // restore an un-gated wrapper — observed 2026-09-04). Keeping the file
    // read-only between updates makes stale instances' writes fail silently
    // while fresh code chmods, writes, and re-locks it.
    try { chmodSync(WRAPPER_SCRIPT, 0o644) } catch {}
    writeFileSync(WRAPPER_SCRIPT, WRAPPER_CONTENT)
    chmodSync(WRAPPER_SCRIPT, 0o544) // r-x: executable, NOT writable
  } catch (err) {
    dbg("ensureWrapper failed:", err.message)
  }
}

export function parseConfig() {
  try {
    const content = readFileSync(CONFIG_FILE, "utf-8")
    const config = {}
    for (const line of content.split("\n")) {
      const match = line.match(/^(\w+):\s*(.+)/)
      if (match) {
        const [, key, raw] = match
        const val = raw.trim()
        config[key] = val === "true" ? true : val === "false" ? false : isNaN(val) ? val : Number(val)
      }
    }
    return config
  } catch {
    return { review_threshold: THRESHOLD_DEFAULT, session_review_on_idle: true, max_conversation_buffer: 50 }
  }
}

export function truncate(text, maxLen) {
  if (!text || text.length <= maxLen) return text || ""
  return text.slice(0, maxLen - 3) + "..."
}

// @spec MI-CMP-009, MI-CMP-010
// OpenCode reads both opencode.json and opencode.jsonc, so write to the file the
// user actually keeps instead of creating a second, competing global config.
export function resolveConfigPath() {
  const dir = join(homedir(), ".config", "opencode")
  for (const name of ["opencode.jsonc", "opencode.json"]) {
    const p = join(dir, name)
    try { if (existsSync(p)) return p } catch {}
  }
  return join(dir, "opencode.json")
}

// Replace JSONC comments with spaces so indices still line up with the source.
export function stripJsonComments(text) {
  let out = ""
  let inStr = false
  let inLine = false
  let inBlock = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const n = text[i + 1]
    if (inLine) {
      out += c === "\n" ? c : " "
      if (c === "\n") inLine = false
      continue
    }
    if (inBlock) {
      out += c === "\n" ? "\n" : " "
      if (c === "*" && n === "/") { out += " "; i++; inBlock = false }
      continue
    }
    if (inStr) {
      out += c
      if (c === "\\") { out += text[i + 1] ?? ""; i++ }
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') { inStr = true; out += c; continue }
    if (c === "/" && n === "/") { inLine = true; out += "  "; i++; continue }
    if (c === "/" && n === "*") { inBlock = true; out += "  "; i++; continue }
    out += c
  }
  return out
}

// JSONC cannot be re-serialized without losing the user's comments, so insert
// the entry textually: into an existing instructions array, or as a new
// top-level key before the root object's closing brace.
function addInstructionJsonc(raw, entry) {
  const quoted = JSON.stringify(entry)
  if (raw.includes(quoted)) return null
  const stripped = stripJsonComments(raw)
  const m = /"instructions"\s*:\s*\[/.exec(stripped)
  if (m) {
    const open = m.index + m[0].length - 1
    const close = matchBracket(stripped, open, "[", "]")
    if (close !== -1) {
      const empty = stripped.slice(open + 1, close).trim() === ""
      const payload = empty ? "\n    " + quoted + "\n  " : "\n    " + quoted + ","
      return raw.slice(0, open + 1) + payload + raw.slice(open + 1)
    }
  }
  const close = stripped.lastIndexOf("}")
  if (close === -1) return null
  const head = raw.slice(0, close)
  const trimmed = head.trimEnd()
  const comma = trimmed.endsWith("{") || trimmed.endsWith(",") ? "" : ","
  return trimmed + comma + "\n  \"instructions\": [" + quoted + "]\n" + raw.slice(close)
}

// Index of the bracket closing the one at `open`, or -1. String-aware so braces
// inside prompts and paths do not confuse it.
function matchBracket(text, open, opener, closer) {
  let depth = 0
  let inStr = false
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (c === "\\") i++
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') inStr = true
    else if (c === opener) depth++
    else if (c === closer) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

export function injectInstructions() {
  try {
    const configPath = resolveConfigPath()
    if (!existsSync(configPath)) return
    const raw = readFileSync(configPath, "utf-8")

    if (configPath.endsWith(".jsonc")) {
      const next = addInstructionJsonc(raw, MEMORY_FILE)
      if (next && next !== raw) writeFileSync(configPath, next)
      return
    }

    const data = JSON.parse(raw)
    if (!data.instructions) data.instructions = []

    // Remove superseded memory instruction paths (flat-layout + persona memory.md).
    // Memory Insight loads the generated memory.context.md instead. Matches
    // both expanded absolute paths and literal-tilde forms.
    const oldMemoryFile = join(AL_HOME, "memory.md")
    const legacyForms = new Set([oldMemoryFile, LEGACY_MEMORY_FILE])
    try {
      legacyForms.add(join(homedir(), ".autolearn", "memory.md").replace(homedir(), "~"))
      legacyForms.add(LEGACY_MEMORY_FILE.replace(homedir(), "~"))
    } catch {}
    const hadSuperseded = data.instructions.some(p => legacyForms.has(p))
    let changed = hadSuperseded
    if (hadSuperseded) {
      data.instructions = data.instructions.filter(p => !legacyForms.has(p))
    }

    if (!data.instructions.includes(MEMORY_FILE)) {
      data.instructions.push(MEMORY_FILE)
      changed = true
    }
    if (changed) {
      writeFileSync(configPath, JSON.stringify(data, null, 2) + "\n")
    }
  } catch (err) {
    dbg("injectInstructions failed:", err.message)
  }
}

// @spec MI-CMP-009 — regenerate memory.context.md (runs migration on first call)
export function composeContext() {
  try {
    spawnDetached(["uv", "run", AUTOLEARN_CLI, "memory", "compose"], { unref: true })
    dbg("memory compose spawned")
  } catch (err) {
    dbg("memory compose failed to spawn:", err.message)
  }
}

export const MAX_OBS_LINES = 1000

// @spec KS-OBS-001, KS-OBS-002, KS-OBS-003
export function logObs(obs) {
  obs.timestamp = new Date().toISOString()
  try {
    // @spec KS-OBS-005
    appendFileSync(OBS_FILE, JSON.stringify(obs) + "\n")
    // @spec KS-OBS-004
    trimFile(OBS_FILE, MAX_OBS_LINES)
  } catch {
    // @spec KS-OBS-006
  }
}

// @spec KS-OBS-004
export function trimFile(filePath, maxLines) {
  try {
    const content = readFileSync(filePath, "utf-8")
    const lines = content.split("\n")
    if (lines.length <= maxLines) return
    const trimmed = lines.slice(-maxLines).join("\n")
    writeFileSync(filePath, trimmed)
    dbg("TRIMMED", filePath, "from", lines.length, "to", maxLines, "lines")
  } catch {}
}

// @spec CM-RS-006
export function formatReview(messages, meta = {}) {
  const { project = "unknown", trigger = "exit" } = meta
  let md = "# Autolearn Review\n\n"
  md += "## Context\n\n"
  md += `- Project: ${project}\n`
  md += `- Date: ${new Date().toISOString()}\n`
  md += `- Turns in this review: ${messages.length}\n`
  md += `- Trigger: ${trigger}\n\n`
  md += "## Instructions\n\n"
  md += "Review the conversation below for learning opportunities.\n"
  md += "Load the autolearn skill and follow references/reviewer.md for the\n"
  md += "full signal taxonomy and action protocol.\n\n"
  md += "Focus on:\n\n"
  md += "1. User corrections (style, approach, tools) — \"don't do X\", \"use Y instead\"\n"
  md += "2. User preferences AND declarative workflow specs — not just corrections.\n"
  md += "   The user may describe how they want something done without a mistake\n"
  md += "   being made first. Capture these too:\n"
  md += "   - \"they should be one post one week\" (cadence spec)\n"
  md += "   - \"we don't use global pip anywhere here\" (system-wide tool rule)\n"
  md += "   - \"LinkedIn should follow Bluesky schedule\" (sync rule)\n"
  md += "   - \"use PEP 723 inline metadata for Python scripts\" (convention)\n"
  md += "3. Workarounds or techniques that worked\n"
  md += "4. Skills that were wrong, incomplete, or outdated\n"
  md += "5. Repeated patterns worth capturing\n\n"
  md += "IMPORTANT: Preferences are not always corrections. Scan every user message\n"
  md += "for declarative specs (\"should be\", \"we use\", \"we don't\", \"I want\") even\n"
  md += "when no error occurred. Record general rules, not narrow instances.\n\n"
  md += "## Conversation\n\n"

  for (const msg of messages) {
    const label = msg.role === "user" ? "User" : "Assistant"
    md += `### ${label}\n\n${msg.content}\n\n`
  }

  md += "---\n\nTake action now.\n"
  return md
}

// @spec CM-RS-014
export function cleanStaleReviews(config) {
  try {
    const staleMs = (config.stale_after_days || STALE_DAYS_DEFAULT) * 86400000
    const now = Date.now()
    const files = []
    try {
      for (const f of readdirSync(REVIEWS_DIR)) {
        files.push(f)
      }
    } catch {
      return
    }
    for (const f of files) {
      if (!f.startsWith("review-")) continue
      const match = f.match(/review-(?:exit-)?(\d+)\.md/)
      if (!match) continue
      const fileTime = parseInt(match[1], 10)
      if (now - fileTime > staleMs) {
        try { unlinkSync(join(REVIEWS_DIR, f)); dbg("CLEANED STALE REVIEW", f) } catch {}
      }
    }
  } catch (err) {
    dbg("CLEAN STALE FAILED", err.message)
  }
}

/**
 * Cross-process review throttle: multiple plugin instances (one per OpenCode
 * project/directory) share one LLM provider budget, so a global lock file
 * gates spawns across all of them.
 *
 * Returns true when a spawn is allowed; when `commit` is true (default) it
 * also bumps the last-review timestamp so the NEXT allowed spawn is delayed
 * by min_interval_ms. Pass `commit: false` to PEEK without writing the lock —
 * the shells use this to speculate before clearing their buffer, while
 * `runReviewSubprocess` remains the single committing gate (a committing
 * pre-check would write the lock and the authoritative check would then
 * match its own hash and suppress the spawn — issue #14).
 * Three layers (checked in order, cheapest first):
 *   1. Content (all projects): a hash of the review's Conversation section;
 *      the identical conversation snapshot (e.g. the same idle moment seen
 *      by every instance of the same event stream) never reviews twice.
 *   2. Global spacing (all projects): min_interval_ms between any two
 *      reviews (default 30 min). Prevents the N-project parallel burst.
 *   3. Daily cap (all projects): max_reviews_per_day reviews per calendar
 *      day, counted from review file timestamps. Default 24. Hard ceiling
 *      on provider spend even if other gates misbehave.
 */
export const THROTTLE_FILE = join(AL_HOME, ".last_review_lock")

// FNV-1a over the review text — fast, no deps, stable across runtimes.
export function contentHash(str) {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

export function throttleCheck(reviewMd, commit = true) {
  // Hash the CONVERSATION section only, not the whole md: the Context header
  // (project name, timestamp) varies between plugin instances that observed
  // the same conversation, and those variants must still dedupe — that is
  // exactly the multi-project burst pattern this throttle exists to stop.
  const convIdx = reviewMd.indexOf("## Conversation")
  const dedupeKey = convIdx >= 0 ? reviewMd.slice(convIdx) : reviewMd

  let lastMs = 0
  let lastHash = ""
  try {
    const raw = readFileSync(THROTTLE_FILE, "utf-8")
    const [ms, hash] = raw.trim().split(":")
    lastMs = parseInt(ms, 10) || 0
    lastHash = hash || ""
  } catch {}

  if (contentHash(dedupeKey) === lastHash) {
    dbg("THROTTLED: identical review content already spawned")
    return false
  }

  const config = parseConfig()
  const minInterval = config.min_interval_ms ?? MIN_INTERVAL_DEFAULT_MS
  const now = Date.now()
  const gap = now - lastMs
  if (gap < minInterval) {
    dbg("THROTTLED: global min_interval_ms", gap, "<", minInterval)
    return false
  }

  // Daily cap across all projects: reviews spawned today (file timestamps)
  // must not exceed max_reviews_per_day. Bounds worst-case provider spend
  // even if every other gate fails.
  const dailyCap = config.max_reviews_per_day ?? MAX_REVIEWS_PER_DAY_DEFAULT
  if (dailyCap > 0) {
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0)
    let today = 0
    try {
      for (const f of readdirSync(REVIEWS_DIR)) {
        const m = f.match(/review-(?:exit-)?(\d+)\.md/)
        if (m && parseInt(m[1], 10) >= dayStart.getTime()) today++
      }
    } catch {}
    if (today >= dailyCap) {
      dbg("THROTTLED: daily cap reached", today, ">=", dailyCap)
      return false
    }
  }

  // Committing calls record the lock; peeking calls (commit: false) leave
  // throttle state untouched so the authoritative gate in
  // runReviewSubprocess can still admit this spawn (issue #14).
  if (commit) {
    try { writeFileSync(THROTTLE_FILE, `${now}:${contentHash(dedupeKey)}`) } catch {}
  }
  return true
}

/**
 * Activity-coupled curator trigger (issue #23): decide whether the curator is
 * due. Replaces the never-shipped `opencode schedule` documented path.
 *
 * Due when `curator_interval_days` has elapsed since the curator's last run
 * (never-run counts as due) AND the spawn cooldown has expired. Set
 * `curator_interval_days: 0` to disable the automatic trigger entirely.
 * All inputs are injectable for testing.
 */
export function curatorDue({ config = parseConfig(), now = Date.now(), stateFile = CURATOR_STATE_FILE, cooldownFile = CURATOR_COOLDOWN_FILE } = {}) {
  const rawInterval = config.curator_interval_days
  if (rawInterval === 0 || rawInterval === "0") return { due: false, reason: "disabled" }
  const intervalDays = Number(rawInterval) > 0 ? Number(rawInterval) : 7
  let lastRunMs = 0
  try {
    const state = JSON.parse(readFileSync(stateFile, "utf-8"))
    // Python stores last_run as a date string ("YYYY-MM-DD"); Date.parse
    // gives UTC midnight — fine at day granularity.
    if (state.last_run) lastRunMs = Date.parse(state.last_run) || 0
  } catch {}
  if (now - lastRunMs < intervalDays * 86400000) {
    return { due: false, reason: "interval", intervalDays, lastRunMs }
  }
  try {
    const cd = parseInt(readFileSync(cooldownFile, "utf-8").trim(), 10) || 0
    if (now - cd < CURATOR_COOLDOWN_MS) return { due: false, reason: "cooldown" }
  } catch {}
  return { due: true, intervalDays, lastRunMs }
}

/**
 * Fire the curator via the wrapper's --curator mode when it is due.
 * Called from runReviewSubprocess after every successful review spawn, so
 * all three harness shells (v1, v2, pi) get identical behavior. The wrapper
 * enforces the real single-flight gate; this side adds the spawn cooldown
 * so a dead curator run is not re-attempted on every review.
 */
export function maybeSpawnCurator({ cwd, project, env, spawnFn, now = Date.now(), config, stateFile, cooldownFile } = {}) {
  try {
    const verdict = curatorDue({ ...(config ? { config } : {}), now, ...(stateFile ? { stateFile } : {}), ...(cooldownFile ? { cooldownFile } : {}) })
    if (!verdict.due) {
      dbg("CURATOR not due:", verdict.reason)
      return { ok: false, ...verdict }
    }
    // Record the cooldown BEFORE spawning (fail-safe: a killed run still
    // consumes it, mirroring the wrapper's record-start-before-run rule).
    try { writeFileSync(cooldownFile || CURATOR_COOLDOWN_FILE, String(now)) } catch {}
    const spawn = spawnFn || ((cmd, opts) => spawnDetached(cmd, opts))
    // Forward the caller's env UNCHANGED: the shells pin AUTOLEARN_HARNESS_BIN
    // per harness family, and dropping the pin would let the wrapper's PATH
    // fallback route a v1-pinned curator to opencode2 (or pi) — the binary-
    // shadowing failure mode. AUTOLEARN_CURATOR marks the run for debugging.
    spawn(wrapperCommand(["--curator"]), {
      cwd: cwd || process.cwd(),
      env: { ...process.env, AUTOLEARN_CURATOR: "1", ...(env || {}) },
    })
    const obs = { type: "curator_triggered", project: project || "unknown", interval_days: verdict.intervalDays }
    if (verdict.lastRunMs) obs.last_run = new Date(verdict.lastRunMs).toISOString().slice(0, 10)
    logObs(obs)
    dbg("CURATOR TRIGGERED (activity-coupled)", project || "unknown")
    return { ok: true }
  } catch (err) {
    dbg("maybeSpawnCurator failed:", err.message)
    return { ok: false, reason: "error", error: err.message }
  }
}

/**
 * Spawn a review subprocess via the wrapper script.
 * `messageCount`, `project`, and `trigger` are recorded in the observation
 * log (spec CM-RS-013); pass `log: false` to skip observation logging
 * (the v1 exit-review path stays silent, matching original behavior).
 * Returns { ok, reviewFile, reviewMd } — reviewMd is set even on failure so
 * callers can write the fallback file.
 */
// @spec CM-RS-007..CM-RS-013
export function runReviewSubprocess({ reviewMd, filePrefix = "review", title, cwd, env, messageCount, project, trigger, log = true }) {
  // Cross-process throttle first: identical content never reviews twice, any
  // two reviews are separated by min_interval_ms (default 30 min), and a
  // daily cap bounds total provider spend.
  // @spec CM-RS-020
  if (!throttleCheck(reviewMd)) {
    dbg("REVIEW SUPPRESSED by throttle", { project, trigger })
    if (log) {
      logObs({ type: "review_throttled", project: project || "unknown", trigger: trigger || "unknown" })
    }
    return { ok: false, reviewFile: null, reviewMd, throttled: true }
  }

  // @spec CM-RS-007
  const reviewFile = join(REVIEWS_DIR, `${filePrefix}-${Date.now()}.md`)
  writeFileSync(reviewFile, reviewMd)
  dbg("REVIEW FILE WRITTEN", reviewFile)

  // @spec CM-RS-008, CM-RS-009, CM-RS-010
  // Pass the review FILE PATH, not the content: the wrapper streams the file
  // to the harness on stdin. Content-as-argv exceeds the Windows command-line
  // limit (32,767 chars) once the review passes ~32 KB and the spawn dies
  // with ENAMETOOLONG (issue #21).
  const args = [reviewFile, "--agent", "autolearn-reviewer", "--title", title]
  spawnDetached(wrapperCommand(args), {
    cwd: cwd || process.cwd(),
    env: { ...process.env, AUTOLEARN_REVIEWER: "1", ...(env || {}) },
  })

  // @spec CM-RS-013
  if (log) {
    const obs = { type: "review_spawned", review_file: reviewFile }
    if (typeof messageCount === "number") obs.message_count = messageCount
    obs.project = project || "unknown"
    if (trigger) obs.trigger = trigger
    logObs(obs)
  }
  dbg("REVIEW SPAWNED OK via wrapper", reviewFile)

  // Activity-coupled curator trigger (issue #23): after every successful
  // review spawn, fire the curator if curator_interval_days has elapsed.
  // `env` is forwarded so the harness-binary pin reaches the curator too.
  maybeSpawnCurator({ cwd, project, env })

  // Note: sync push happens in the wrapper script AFTER the review
  // completes, not here — otherwise we'd push pre-review state.
  return { ok: true, reviewFile, reviewMd }
}
