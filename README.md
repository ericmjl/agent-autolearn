# agent-autolearn

Self-improvement engine for coding agents. One enforced methodology, multiple harnesses: works with **OpenCode v1 (`opencode`)**, **OpenCode v2 beta (`opencode2`)**, and **pi**, installed side by side. Learns from your conversations, captures corrections and preferences, and escalates behavioral rules so your coding agent improves over time.

<p align="center">
  <a href="https://www.linkedin.com/feed/update/urn:li:activity:7481434645415477248/">
    <img src="assets/junpeng-lao-quote.svg" alt="Junpeng Lao: Really like opencode-autolearn, it's the worklog/self-improvement loop done properly." width="720">
  </a>
</p>

## Supported harnesses

| Harness | Adapter | Installed to | Memory injection | Review subprocess |
|---------|---------|--------------|------------------|-------------------|
| OpenCode v1 | `plugin/autolearn.js` | `~/.config/opencode/plugins/` | `instructions` entry in `opencode.json` | `opencode run --agent autolearn-reviewer` |
| OpenCode v2 (beta) | `plugin/autolearn-v2.js` | `~/.config/opencode/plugins/` | `instructions` entry in `opencode.json` | `opencode2 run` + HTTP session delete |
| pi | `plugin/autolearn-pi.ts` | `~/.pi/agent/extensions/` | system-prompt section (diff-patched by pi) | `pi -p --no-session -na` (one-shot, ephemeral) |

All adapters import one shared core (`plugin/autolearn-core.mjs`) that owns the methodology, so behavior is identical everywhere.

## How it works

1. **Conversation monitoring** — the harness adapter hooks session events, counting **user messages** and buffering the exchange (with secret redaction).
2. **Review spawning** — every N user messages (default 5), when the session goes quiet, or at session exit, the adapter spawns a review subprocess via a gated wrapper script.
3. **Learning extraction** — the review agent loads the single `autolearn` skill (reviewer mode), evaluates the conversation against a shared signal taxonomy, and records memories, user preferences, wiki patterns, and at most one skill change.
4. **Skill discovery** — agent-created skills are symlinked into `~/.agents/skills/` so every harness auto-discovers them.

```text
Any supported harness session
  └─ autolearn adapter (v1 / v2 / pi)
       ├─ every N user messages ──→ spawn review subprocess
       ├─ session quiet ──────────→ spawn review subprocess
       └─ session exit ───────────→ flush buffer as exit review
                                     │
                            review subprocess (one-shot)
                                     │
                      loads the autolearn skill, reviewer mode
                                     │
                      ┌──────────────┼──────────────┐
                      │              │              │
                  personas/      personas/       personas/
                  default/       default/        default/
                  memory.context user registry   skills/
                  (injected into  (preferences)   (symlinked to
                   every session)                 ~/.agents/skills/)
```

## Install

### One-liner (recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/ericmjl/agent-autolearn/main/install.sh | bash
```

This copies the adapters, installs the skill, patches your `opencode.json` (OpenCode only), and initializes the store. pi needs no config — the extension is auto-discovered from `~/.pi/agent/extensions/`.

The one-liner tracks `main`, i.e. whatever is committed there today. For a
reproducible install, pin a tag or commit SHA in the raw URL instead
(`.../agent-autolearn/<tag-or-sha>/install.sh`) and review `install.sh` before
running a pipe-to-shell installer.

### Manual install

```bash
git clone https://github.com/ericmjl/agent-autolearn.git
bash agent-autolearn/install.sh
```

### What the installer does

1. Copies `plugin/autolearn.js` (v1) to `~/.config/opencode/plugins-v1/`, and `plugin/autolearn-v2.js` (v2) plus `plugin/autolearn-core.mjs` (shared) to `~/.config/opencode/plugins/`, plus `plugin/autolearn-pi.ts` and the shared core to `~/.pi/agent/extensions/`. The v1 shell stays outside `plugins/` because OpenCode v2 loads every `.js` in that directory as a v2 plugin and rejects the v1 export.
2. Installs the single consolidated `autolearn` skill (reviewer/observer/curator references + both CLIs) to `~/.agents/skills/autolearn/`, replacing the three legacy skill dirs
3. Patches `~/.config/opencode/opencode.json` to register the v1 plugin by path under `plugin`, the instructions entry, and the reviewer agent — both the V1 `agent.autolearn-reviewer.permission` object and the V2 `agents.autolearn-reviewer.permissions` array. The v2 shell needs no `plugins` entry: OpenCode v2 discovers `plugins/autolearn-v2.js` automatically, and the installer drops stale file-path registrations.
4. Runs `autolearn.py init`, `retention score`, and `memory compose` to create and bootstrap `~/.autolearn/personas/default/`

### Verify

After installing, restart OpenCode / pi to load the adapter. With `opencode2` you can hot-reload in place — `opencode2 service restart` reloads plugins/config without quitting open sessions (note: running it from inside an agent session cancels that in-flight shell command, but the session survives and reconnects). You can confirm the store with:

```bash
uv run --no-project ~/.agents/skills/autolearn/scripts/autolearn.py memory list
```

In pi, run `/autolearn-review` inside a session to force a review of the current conversation buffer.

### Manual opencode.json config

If you prefer to edit `~/.config/opencode/opencode.json` yourself, here is what the installer adds. The `plugin` key is read by v1; v2 discovers `plugins/autolearn-v2.js` from the plugins directory on its own, so a `plugins` entry is not needed (a file path there only produces a "must be a directory" warning).

```json
{
  "plugin": ["./plugins-v1/autolearn.js"],
  "instructions": ["~/.autolearn/personas/default/memory.context.md"],
  "agent": {
    "autolearn-reviewer": {
      "description": "Reviews past conversations for self-improvement opportunities",
      "hidden": true,
      "steps": 20,
      "prompt": "Load the autolearn skill and follow references/reviewer.md to review the attached conversation for learning opportunities. Take immediate action: record observations, update memory, create or patch skills.",
      "permission": {
        "bash": {
          "*": "deny",
          "uv run --no-project $HOME/.agents/skills/autolearn/scripts/autolearn.py *": "allow",
          "uv run --no-project $HOME/.agents/skills/autolearn/scripts/improve.py observe *": "allow",
          "uv run --no-project $HOME/.agents/skills/autolearn/scripts/improve.py due": "allow",
          "uv run --no-project /home/you/.agents/skills/autolearn/scripts/autolearn.py *": "allow",
          "uv run --no-project /home/you/.agents/skills/autolearn/scripts/improve.py observe *": "allow",
          "uv run --no-project /home/you/.agents/skills/autolearn/scripts/improve.py due": "allow"
        },
        "read": "allow",
        "glob": "allow",
        "grep": "allow",
        "edit": {
          "*": "deny",
          "~/.autolearn/*": "allow"
        },
        "webfetch": "deny",
        "task": "deny",
        "skill": "allow",
        "external_directory": {
          "*": "deny",
          "~/.autolearn/*": "allow",
          "~/.agents/skills/*": "allow"
        }
      }
    }
  },
  "agents": {
    "autolearn-reviewer": {
      "description": "Reviews past conversations for self-improvement opportunities",
      "mode": "all",
      "system": "Load the autolearn skill and follow references/reviewer.md to review the attached conversation for learning opportunities. Take immediate action: record observations, update memory, create or patch skills.",
      "permissions": [
        { "action": "shell", "resource": "*", "effect": "deny" },
        { "action": "shell", "resource": "uv run --no-project $HOME/.agents/skills/autolearn/scripts/autolearn.py *", "effect": "allow" },
        { "action": "shell", "resource": "uv run --no-project $HOME/.agents/skills/autolearn/scripts/improve.py observe *", "effect": "allow" },
        { "action": "shell", "resource": "uv run --no-project $HOME/.agents/skills/autolearn/scripts/improve.py due", "effect": "allow" },
        { "action": "shell", "resource": "uv run --no-project /home/you/.agents/skills/autolearn/scripts/autolearn.py *", "effect": "allow" },
        { "action": "shell", "resource": "uv run --no-project /home/you/.agents/skills/autolearn/scripts/improve.py observe *", "effect": "allow" },
        { "action": "shell", "resource": "uv run --no-project /home/you/.agents/skills/autolearn/scripts/improve.py due", "effect": "allow" },
        { "action": "read", "resource": "*", "effect": "allow" },
        { "action": "edit", "resource": "*", "effect": "deny" },
        { "action": "edit", "resource": "~/.autolearn/*", "effect": "allow" },
        { "action": "webfetch", "resource": "*", "effect": "deny" },
        { "action": "subagent", "resource": "*", "effect": "deny" },
        { "action": "skill", "resource": "*", "effect": "allow" },
        { "action": "external_directory", "resource": "*", "effect": "deny" },
        { "action": "external_directory", "resource": "~/.autolearn/*", "effect": "allow" },
        { "action": "external_directory", "resource": "~/.agents/skills/*", "effect": "allow" }
      ]
    }
  }
}
```

**Reviewer permissions.** The reviewer is an LLM with shell access, so it gets
a narrow allowlist rather than blanket `bash: allow`. OpenCode reads two
shapes: V1 uses the `agent.*.permission` object (granular form, last matching
rule wins, `edit` covers `edit`/`write`/`patch` — `write` is intentionally
absent), V2 uses the ordered `agents.*.permissions` array (`shell`/`subagent`
instead of `bash`/`task`, and because V2's base policy starts at allow, every
deny is restated). Both blocks coexist; each version ignores the other's key,
and the installer rewrites both on every run so upgrades converge.

What the allowlist actually grants: `read`/`glob`/`grep`/`skill`, and only the
installed `autolearn.py` / `improve.py observe|due` CLIs invoked as
`uv run --no-project <exact scripts path> …`, plus edits limited to
`~/.autolearn/*`. The installed CLI and skill tree under `~/.agents/skills/`
are read-only (`external_directory` still grants read access), so a
prompt-injected reviewer cannot edit its own CLI and then run it. Shell rules
pin **argv[0]**: the
pattern starts with `uv run --no-project` and the exact
`/.agents/skills/autolearn/scripts/` path, in both the literal `$HOME/…` form
and the expanded-home form. So `uv run python -c … …/autolearn.py`,
`uv run --with evil …`, `uv run /tmp/autolearn.py`, a bare
`uv run …/autolearn.py` without `--no-project`, `git log --ext-diff`, and
`bash -c …` all fall through to the `*` deny. **`--no-project` is mandatory for
every documented CLI command.** Git commands are not allowed at all
(`git log --ext-diff` and pager handling are an arbitrary-code-execution
class), web fetch and subagents are denied, and any external directory outside
the two store roots is denied.

This is a spend/egress brake with exact-prefix argv[0] pinning, **not** a proof
that no code can execute. OpenCode's shell scanner documents limits around
malformed syntax and dynamic evaluation (`eval`-style), quoted or dynamically
constructed commands may not be analyzable, and a chained command appended
after the pinned prefix remains a residual risk. The layers that do not depend
on glob semantics are the review-prompt fencing (conversation text is untrusted
data), `references/reviewer.md`'s no-chaining rule, the minimal subprocess
environment, and edits being confined to the two store roots. Install into a
dedicated account/VM if you need a hard boundary.

## The enforced methodology (identical in every harness)

- **Review every N user messages** (default 5, `review_threshold`), counted in USER messages so a review always covers complete exchanges.
- **Idle reviews** on session quiet (`session_review_on_idle`, 5-min cooldown), **exit reviews** at session end (buffer flush, >2 messages).
- **Three-layer global throttle** (`plugin/autolearn-core.mjs`): identical conversation never reviews twice, `min_interval_ms` between review starts, `max_reviews_per_day` hard ceiling — plus wrapper-side gates (single-execution claim, interval, content hash) as defense in depth.
- **One skill change per review** (create OR patch), gated by a recurrence check — single-session patterns go to the wiki pattern notebook instead.
- **Reviewer recursion guards**: `AUTOLEARN_REVIEWER=1` env var, agent-name and title matching, and buffer depth guard.
- **Skill lifecycle**: curator transitions (stale at 30 days, archived at 90, pinned exempt); archives are never deleted.

## pi adapter notes

- Memory injection uses pi's `before_agent_start` system-prompt **sections**: pi diffs sections against what the model already has, so the first turn appends one patch message and the provider cache survives. No harness config file is patched.
- The review subprocess runs `pi -p --no-session -na`: one-shot print mode, ephemeral session, project-local resources ignored. The wrapper's opencode session-cleanup step is skipped entirely.
- Exit reviews fire on `session_shutdown` — including session switches (`/new`, `/resume`, `/fork`), which pi allows mid-process; the throttle gates keep the flush safe.
- `/autolearn-review` forces a review of the current buffer (still throttle-gated).
- The shared core keeps its `.mjs` extension so pi's extension discovery (`.ts`/`.js` only) never loads it as an extension.

## OpenCode v1 + v2 (beta) compatibility

OpenCode 2 is a breaking change for the plugin API only — v1 plugins (function exports) cannot load in v2, and vice versa. Autolearn therefore ships two thin shells over one shared core:

| File | Plugin API | Loaded by | How |
|------|-----------|-----------|-----|
| `plugin/autolearn.js` | v1 (`export default async (ctx) => ({ event })`) | `opencode` | `plugin` config key |
| `plugin/autolearn-v2.js` | v2 (`{ id, setup(ctx) }` + `ctx.event.subscribe`) | `opencode2` | `plugins` config key |
| `plugin/autolearn-pi.ts` | pi ExtensionAPI (`export default (pi) => {}`) | `pi` | extensions dir auto-discovery |
| `plugin/autolearn-core.mjs` | — (shared module) | all | imported by the shells |

Behavioral differences worth knowing:

- **Event mapping** — v2 emits `session.inbox.enqueued` (user text), `session.text.ended` (full assistant text), and `session.execution.succeeded|failed|interrupted` (turn boundary). The v2 shell uses the execution-end events as the idle signal, so quiet-session reviews still fire. pi uses `message_end` (per-message, with roles) and `agent_settled` (idle).
- **Review subprocess binary** — each adapter pins its own binary via `AUTOLEARN_HARNESS_BIN` (legacy `AUTOLEARN_OPENCODE_BIN` still honored). Reviews from a v2 session run via `opencode2` (session cleanup uses `opencode2 api delete` since v2 has no `session delete` CLI); reviews from pi run as one-shot `pi -p --no-session` processes with no cleanup.
- **Expected v2 warning** — v2 normalizes the v1 `plugin` key and will log one `failed to load plugin ... autolearn.js ... Expected object at ["default"]` warning per service start. This is expected and harmless: the `plugins` entry is what v2 actually loads. Remove the `plugin` entry once you retire v1.
- **Reviewer recursion guard** — in v2 the plugin runs inside the shared background service, so the env-var guard alone can't stop the reviewer's own sessions from being counted. The v2 shell also marks sessions by agent (`autolearn-reviewer`) and title (`autolearn*`) and skips them.
- **Exit reviews** — v1 reviews fire on process exit; v2's service outlives TUI sessions, so the v2 shell relies on threshold + turn-boundary reviews instead.

## Dependencies

- **[uv](https://docs.astral.sh/uv/)** — runs the Python CLI scripts with inline dependency resolution (no venv needed)
- **[Bun](https://bun.sh)** — runtime for the v1 plugin (bundled with OpenCode); the v2 plugin uses only Node-compatible APIs
- **Python ≥3.11** — for `autolearn.py` (dependencies resolved automatically via PEP 723 metadata)
- **OpenCode v1 (`opencode`) and/or v2 (`opencode2`), and/or [pi](https://github.com/earendil-works/pi-coding-agent)** — any combination; each loads its matching adapter

## Configuration

Config lives at `~/.autolearn/personas/default/config.yaml`:

```yaml
review_threshold: 5           # user messages (exchanges) between reviews
session_review_on_idle: true  # spawn review on session idle
max_conversation_buffer: 50   # max messages in buffer
curator_interval_days: 7      # days between automatic curator runs (0 disables)
stale_after_days: 30          # days before skill → stale
archive_after_days: 90        # days before skill → archived
escalation_threshold: 3       # reinforcement count before curator suggests promotion to AGENTS.md
```

## CLI reference

Full command catalogue: [`skills/autolearn/references/cli.md`](skills/autolearn/references/cli.md).

```bash
AL=~/.agents/skills/autolearn/scripts

# Initialize the autolearn store
uv run --no-project $AL/autolearn.py init

# Memory (composed into memory.context.md, injected into every session)
uv run --no-project $AL/autolearn.py memory add "Use uv tool for Python CLI tools, never pip3 install"
uv run --no-project $AL/autolearn.py memory list
uv run --no-project $AL/autolearn.py memory strengthen <keyword>

# User profile (communication/workflow preferences)
uv run --no-project $AL/autolearn.py user add "Prefers concise responses"

# Skills
uv run --no-project $AL/autolearn.py skill create <name> "<description>"
uv run --no-project $AL/autolearn.py skill patch <name> <section> "<content>"
uv run --no-project $AL/autolearn.py skill list

# Curator (lifecycle management)
uv run --no-project $AL/autolearn.py curator run

# Session search (FTS5 over past harness conversations)
uv run --no-project $AL/autolearn.py search init
uv run --no-project $AL/autolearn.py search query "<terms>"

# Cross-machine sync (E2E-encrypted, opt-in)
uv run --no-project $AL/autolearn.py sync login
uv run --no-project $AL/autolearn.py sync push

# Behavioral rules + AGENTS.md escalation (improve.py)
uv run --no-project $AL/improve.py observe "<rule>" --project <name> [--domain <domain>]
uv run --no-project $AL/improve.py status
uv run --no-project $AL/improve.py due
# `improve.py escalate` only suggests a promotion; editing AGENTS.md is manual
```

Most `autolearn.py` commands accept `--persona <name>` to operate on a specific persona (default: machine-wide default or `default`). The plugin auto-syncs on session start and after reviews when `AUTOLEARN_SYNC_API_KEY` is set — see [Privacy](#privacy) and [`docs/designs/sync/`](docs/designs/sync/).

## Two CLIs, one skill

Both CLIs ship inside the single `autolearn` skill:

| CLI | Location | Store | Purpose |
|-----|----------|-------|---------|
| `autolearn.py` | `~/.agents/skills/autolearn/scripts/autolearn.py` | `~/.autolearn/` | Memory, skills, curator, wiki, search, sync |
| `improve.py` | `~/.agents/skills/autolearn/scripts/improve.py` | `~/.agent-improvement/rules.yaml` | Behavioral rule tracking and AGENTS.md escalation |

The observer mode records corrections in-session via `improve.py observe`; the reviewer does the same in batch (reviewer.md Step 4), and `improve.py escalate` suggests promoting repeated rules into an `AGENTS.md` file. Writes stay manual: agents never apply global `AGENTS.md` changes themselves (project-local targets must be absolute paths under the project or `~/.autolearn`). Full escalation logic: [`skills/autolearn/references/observer.md`](skills/autolearn/references/observer.md).

## Data layout

```text
~/.autolearn/
├── personas/
│   └── default/               # default persona (no --persona flag)
│       ├── config.yaml            # thresholds and flags
│       ├── memory.context.md      # composed memory view (injected into every
│       │                          # session: opencode instructions / pi section)
│       ├── memories.jsonl         # memory registry (source of truth)
│       ├── user-profile.md        # user preferences
│       ├── observations.jsonl     # event log (auto-trimmed to 1000 lines)
│       ├── strengths.json         # reinforcement counters per memory entry
│       ├── reviews/               # generated review markdown files
│       ├── search.db              # FTS5 index over past sessions
│       ├── bin/                   # wrapper scripts (review-runner.sh)
│       ├── wiki/                  # pattern notebook + skill-impact ledger
│       ├── skills/                # agent-created skills
│       │   ├── {skill-name}/
│       │   │   └── SKILL.md
│       │   ├── .archive/
│       │   └── .usage.json
│       └── .curator_state.json
├── sync.yaml                  # sync config (server URL) — created by `sync login`
├── .encryption_salt           # per-installation salt for PBKDF2 key derivation
├── .persona_registry.json     # { name → uuid, sync_enabled } mapping
├── .default_persona           # machine-wide default persona name
└── debug.log                  # verbose adapter output (when AUTOLEARN_DEBUG=1)

~/.agents/skills/
├── autolearn/                 # THE skill: SKILL.md (shared taxonomy + mode router)
│   ├── references/            # observer.md, reviewer.md, curator.md, cli.md
│   └── scripts/               # autolearn.py + improve.py + helpers
└── {learned-skill} → ~/.autolearn/personas/default/skills/{learned-skill}/  # symlinks

~/.agent-improvement/
└── rules.yaml                 # improve.py rule store (observations, counts, written_to)
```

## Design docs

Full design documentation lives in `docs/`:

- [`docs/high-level-design.md`](docs/high-level-design.md) — architecture, decisions, risk matrix. Each feature and decision is marked `shipped`, `partial`, or `planned`.
- [`docs/designs/`](docs/designs/) — 8 LLDs and 11 EARS specifications covering all shipped features (conversation monitoring, knowledge store, skill management, review agent, session search, sync encryption, sync protocol, multi-persona). See [`docs/README.md`](docs/README.md) for the status-indexed overview.

## Curator scheduling

The curator runs **automatically** — there is no scheduler to install. After
every successful review spawn, the harness adapter compares the curator's
last run against `curator_interval_days` (default 7). When the interval has
elapsed, it launches the curator in its own single-flight gate — so it never
overlaps another curator run, and never blocks a running review — logs a
`curator_triggered` entry to `observations.jsonl`, and starts a machine-wide
one-hour cooldown so a crashed run can't cause a retry storm. The last-run
state lives in `~/.autolearn/personas/default/.curator_state.json`, written
by every `curator run`, including runs that make no changes.

- **Disable the automatic trigger:** set `curator_interval_days: 0`.
- **Run it manually any time:**

  ```bash
  uv run --no-project ~/.agents/skills/autolearn/scripts/autolearn.py curator run
  ```

- **Prefer wall-clock scheduling?** Use your OS scheduler directly — no
  plugin or extra tooling needed:

  ```bash
  # crontab -e   (Sundays at 03:00)
  0 3 * * 0 opencode run --agent autolearn-reviewer \
    "Load the autolearn skill and follow references/curator.md to run the curator."
  ```

> Note: an earlier version of this section documented an
> `opencode schedule ... --cron` subcommand. No such command has ever
> shipped in an opencode release (v1 or v2); the automatic trigger above
> replaces it — see
> [#23](https://github.com/ericmjl/agent-autolearn/issues/23).


## Troubleshooting

**`opencode2` reports a server plugin error for autolearn.js.** Installs made before the layout split placed the v1 shell in `~/.config/opencode/plugins/`, where OpenCode v2 loads every `.js` file as a v2 plugin and rejects the v1 function export (`Plugin must export a default definition with an id and an effect or setup function`). Re-run `install.sh`: it moves the v1 shell to `~/.config/opencode/plugins-v1/`, removes the stale copy from `plugins/`, and registers only the v1 path in `plugin`. The v2 shell is discovered from `plugins/autolearn-v2.js`.

**Reviews silently failing.** When a threshold- or idle-triggered review fails to spawn, the adapter saves the formatted review (context + conversation) to `~/.autolearn/review-failed-{timestamp}.md`. List recent failures with `ls ~/.autolearn/review-failed-*.md`. The error itself is logged to `~/.autolearn/debug.log` (when `AUTOLEARN_DEBUG=1` is set) and to stderr — read the most recent failure file to see which conversation triggered it.

**Enabling debug output.** Set `AUTOLEARN_DEBUG=1` before starting your harness to write verbose adapter output to `~/.autolearn/debug.log`.

**Recursive review spawning.** The adapters guard against this with an `AUTOLEARN_REVIEWER=1` environment variable in the spawned subprocess. If you see rapid-fire review entries in `observations.jsonl` seconds apart, verify this guard is in effect.

**Search index issues.** If `search query` returns empty results, the index may not have been built yet. Run `search init` once to populate it, or `search init --full` for a complete rebuild. Use `search status` to check index size and coverage.

**Manual verification.** Confirm the store is healthy:

```bash
uv run --no-project ~/.agents/skills/autolearn/scripts/autolearn.py memory list
uv run --no-project ~/.agents/skills/autolearn/scripts/autolearn.py search status
uv run --no-project ~/.agents/skills/autolearn/scripts/autolearn.py curator status
```

## Privacy

Autolearn records conversation excerpts locally to learn from them. The only
content that leaves your machine is the review prompt itself: a redacted
conversation excerpt, sent to the model provider configured for your
OpenCode/pi session. Nothing else is transmitted.

- All data lives under `~/.autolearn/` and `~/.agent-improvement/` (managed directories are 0700, data files 0600).
- Message text is redacted before buffering and before truncation — best effort, covering PEM private keys, JWTs, Anthropic/OpenAI keys, AWS key ids, GitHub/GitLab tokens, Slack tokens, credentials embedded in URLs, and `NAME=secret`-style assignments. Residual risk: arbitrary high-entropy strings without a known prefix (or a secret split across two messages) cannot be caught by pattern matching.
- Reviewer/curator subprocesses get a minimal environment (no `AWS_*`, `GITHUB_*`, `SSH_*`, `NODE_OPTIONS`, `DATABASE_URL`, …) and the granular permission allowlist described above.
- Sync is opt-in and E2E-encrypted, and stays off until you run `sync login` and export `AUTOLEARN_SYNC_API_KEY`; the adapter then auto-pulls on session start and auto-pushes after reviews. Two interchangeable backends: **Fastify** (self-hosted, free, `sync-server/`) or **Convex** (managed, `sync-convex/`). See [`docs/high-level-design.md`](docs/high-level-design.md) Decisions 5–7.
- To wipe everything: `rm -rf ~/.autolearn ~/.agent-improvement` and remove the plugin/instructions entries from `~/.config/opencode/opencode.json` plus the two files from `~/.pi/agent/extensions/`.

## Uninstall

There is no automated uninstaller. To remove manually:

```bash
# Remove adapters and installed skill
rm ~/.config/opencode/plugins/autolearn-v2.js \
   ~/.config/opencode/plugins/autolearn-core.mjs \
   ~/.config/opencode/plugins-v1/autolearn.js \
   ~/.pi/agent/extensions/autolearn-pi.ts \
   ~/.pi/agent/extensions/autolearn-core.mjs
rm -rf ~/.agents/skills/autolearn

# Remove local data stores (optional — keeps your learned memory/skills)
# rm -rf ~/.autolearn ~/.agent-improvement

# Edit ~/.config/opencode/opencode.json and remove the "autolearn.js" entry
# from "plugin", the "autolearn-v2.js" entry from "plugins", the
# "~/.autolearn/personas/default/memory.context.md" instructions entry, and
# the "autolearn-reviewer" agent entry.
```

## Contributing

Well-described issues are welcome, and accepted issues get built. The
maintainers triage the issue tracker and implement accepted issues with
coding agents, so a report an agent can act on is a report that turns into
a fix quickly. A good issue contains:

- **The problem** in a sentence or two — what doesn't work and how you
  noticed.
- **Evidence** — exact commands and their output, log excerpts, version
  numbers, a minimal repro.
- **A proposal**, if you have one — the fix you'd suggest and any
  alternatives you considered and ruled out.
- **What you already validated locally**, so nobody has to re-derive it.

[#23](https://github.com/ericmjl/agent-autolearn/issues/23) is a good model
of the form. Pull requests are welcome too, against the same bar: describe
the what and the why, include tests, and keep one logical change per PR.

## License

MIT
