#!/usr/bin/env bash
# agent-autolearn installer (multi-harness: OpenCode v1, OpenCode v2, pi)
#
# Usage:
#   bash install.sh                    # run from cloned repo
#   bash install.sh /path/to/repo      # specify repo path
#
# Or one-liner (pins nothing: prefer a tag/commit URL for reproducibility):
#   curl -fsSL https://raw.githubusercontent.com/ericmjl/agent-autolearn/main/install.sh | bash
#
# Installs for every harness detected on the machine:
#   - OpenCode v1/v2: plugins + opencode.json patch
#   - pi:             extension + shared core in ~/.pi/agent/extensions/
# The skills + store (~/.autolearn) are shared by all harnesses.

set -euo pipefail

REPO_DIR="${1:-$(cd "$(dirname "$0")" && pwd)}"

if [[ ! -f "$REPO_DIR/plugin/autolearn.js" ]]; then
  echo "Error: could not find plugin/autolearn.js in $REPO_DIR"
  echo "Clone the repo first: git clone https://github.com/ericmjl/agent-autolearn.git"
  exit 1
fi

PLUGIN_DIR="$HOME/.config/opencode/plugins"
PLUGIN_V1_DIR="$HOME/.config/opencode/plugins-v1"
PI_EXT_DIR="$HOME/.pi/agent/extensions"
SKILLS_DIR="$HOME/.agents/skills"
OPENCODE_JSON="$HOME/.config/opencode/opencode.json"

echo "agent-autolearn installer"
echo "========================"
echo ""

# 1. Copy plugins/extensions. OpenCode v2 auto-discovers every .js file in
# ~/.config/opencode/plugins/ and requires the v2 definition shape, so the v1
# shell lives in a sibling directory and is registered by path for v1 only.
# The core uses a .mjs extension so OpenCode v2's plugins/ auto-discovery and
# pi's extensions/ discovery do not try to load it (both only discover
# .js/.ts files).
echo "[1/5] Installing plugins/extensions..."
mkdir -p "$PLUGIN_DIR" "$PLUGIN_V1_DIR"
cp "$REPO_DIR/plugin/autolearn.js" "$PLUGIN_V1_DIR/"
cp "$REPO_DIR/plugin/autolearn-v2.js" "$PLUGIN_DIR/"
cp "$REPO_DIR/plugin/autolearn-core.mjs" "$PLUGIN_DIR/"
# Remove a v1 shell left in the discovery directory by older installs: v2
# loads it, fails v2 schema validation, and reports a server plugin error.
rm -f "$PLUGIN_DIR/autolearn.js" "$PLUGIN_DIR/autolearn-core.js"

# pi extension (both files land in the extensions dir; the core's .mjs name
# keeps pi's discovery from loading it as an extension, while the shell's
# relative import still resolves).
mkdir -p "$PI_EXT_DIR"
cp "$REPO_DIR/plugin/autolearn-pi.ts" "$PI_EXT_DIR/"
cp "$REPO_DIR/plugin/autolearn-core.mjs" "$PI_EXT_DIR/"

# 2. Install the single consolidated skill, replacing the three legacy skill
# dirs (autolearn-reviewer, autolearn-curator, self-improving-agent). Only
# removes the legacy dirs this installer owns; never touches agent-created
# skills (e.g. autolearn-audit) or user-installed skills.
echo "[2/5] Installing skills..."
mkdir -p "$SKILLS_DIR"
rm -rf "$SKILLS_DIR/autolearn-reviewer" "$SKILLS_DIR/autolearn-curator" "$SKILLS_DIR/self-improving-agent"
rm -rf "$SKILLS_DIR/autolearn"
cp -r "$REPO_DIR/skills/autolearn" "$SKILLS_DIR/"

# 3. Patch opencode.json. The path travels through argv (never interpolated
# into Python source), and every write is atomic with a .bak copy of the
# previous file. Unknown keys and existing list order are preserved.
echo "[3/5] Configuring opencode.json..."
mkdir -p "$(dirname "$OPENCODE_JSON")"

python3 - "$OPENCODE_JSON" <<'PY'
import json
import os
import shutil
import sys

path = sys.argv[1]
existed = os.path.exists(path)
if existed:
    with open(path) as f:
        data = json.load(f)
else:
    data = {}
original = json.loads(json.dumps(data))


def ensure_entry(key, entry):
    """Append `entry` to the list at `key`, preserving existing order."""
    current = data.get(key)
    if current is None:
        current = []
    elif not isinstance(current, list):
        current = [current]
    if entry not in current:
        current.append(entry)
    data[key] = current


def drop_entries(key, entries):
    """Remove a stale registration while preserving the remaining order."""
    current = data.get(key)
    if current is None:
        return
    items = current if isinstance(current, list) else [current]
    data[key] = [item for item in items if item not in entries]


home_plugins = os.path.expanduser("~/.config/opencode/plugins")
# plugin — v1 shell, registered by path. It must live outside plugins/ because
# OpenCode v2 treats every .js there as a v2 plugin and rejects the v1 export.
drop_entries("plugin", {
    "./plugins/autolearn.js",
    "~/.config/opencode/plugins/autolearn.js",
    os.path.join(home_plugins, "autolearn.js"),
})
ensure_entry("plugin", "./plugins-v1/autolearn.js")

# plugins — v2 shell is discovered from plugins/ automatically. A file path in
# `plugins` is not loadable by v2 (it reports "must be a directory"), so drop
# the legacy registration instead of leaving a warning on every start.
drop_entries("plugins", {
    "./plugins/autolearn-v2.js",
    "~/.config/opencode/plugins/autolearn-v2.js",
    os.path.join(home_plugins, "autolearn-v2.js"),
})

# instructions — point at the generated context view (Memory Insight);
# strip any superseded memory.md paths (persona + flat-layout).
instructions = data.get("instructions")
if instructions is None:
    instructions = []
elif not isinstance(instructions, list):
    instructions = [instructions]
superseded = {
    os.path.expanduser("~/.autolearn/personas/default/memory.md"),
    os.path.expanduser("~/.autolearn/memory.md"),
    "~/.autolearn/personas/default/memory.md",
    "~/.autolearn/memory.md",
}
if any(i in superseded for i in instructions):
    instructions = [i for i in instructions if i not in superseded]
ctx_entry = os.path.expanduser("~/.autolearn/personas/default/memory.context.md")
if ctx_entry not in instructions:
    instructions.append(ctx_entry)
data["instructions"] = instructions

# agent — the reviewer role the plugin spawns via 'run --agent'. The prompt
# points at the consolidated autolearn skill (reviewer reference).
reviewer_prompt = (
    "Load the autolearn skill and follow references/reviewer.md to review "
    "the attached conversation for learning opportunities. Take immediate "
    "action: record observations, update memory, create or patch skills."
)

if not isinstance(data.get("agent"), dict):
    data["agent"] = {}
reviewer = data["agent"].get("autolearn-reviewer")
if not isinstance(reviewer, dict):
    reviewer = {}
    data["agent"]["autolearn-reviewer"] = reviewer

# Merge (never recreate the agent dict): unknown keys inside it survive.
reviewer["description"] = "Reviews past conversations for self-improvement opportunities"
reviewer["hidden"] = True
reviewer["steps"] = 20
reviewer["prompt"] = reviewer_prompt

# Shell rules pin argv[0] to the installed CLI: after `uv run --no-project`
# comes the exact scripts directory, in both the literal `$HOME/...` form a
# model may emit and the expanded-home form. This is a spend/egress brake, not
# a proof of no code execution: the permission scanner cannot rule out
# quoted/dynamic constructs, and command chaining remains a residual risk
# (mitigated by the reviewer prompt treating conversation text as untrusted
# data). `--no-project` is mandatory for every documented CLI command.
home = os.path.expanduser("~")
scripts_dirs = (
    "$HOME/.agents/skills/autolearn/scripts",
    home + "/.agents/skills/autolearn/scripts",
)
v1_bash = {"*": "deny"}
v2_shell = [{"action": "shell", "resource": "*", "effect": "deny"}]
for scripts_dir in scripts_dirs:
    for resource in (
        "uv run --no-project " + scripts_dir + "/autolearn.py *",
        "uv run --no-project " + scripts_dir + "/improve.py observe *",
        "uv run --no-project " + scripts_dir + "/improve.py due",
    ):
        v1_bash[resource] = "allow"
        v2_shell.append({"action": "shell", "resource": resource, "effect": "allow"})

# OpenCode V1 (permission object). Granular form: last matching rule wins,
# so the "*" deny comes first and the narrow allows follow. `write` is
# intentionally absent: V1 documents `edit` as covering edit/write/patch, and
# the old `write: allow` + `edit: deny` pair was self-contradictory. Git
# commands are NOT allowed: `git log --ext-diff` and pager handling are an
# arbitrary-code-execution class the reviewer does not need.
reviewer["permission"] = {
    "bash": v1_bash,
    "read": "allow",
    "glob": "allow",
    "grep": "allow",
    "edit": {
        "*": "deny",
        "~/.autolearn/*": "allow",
    },
    "webfetch": "deny",
    "task": "deny",
    "skill": "allow",
    "external_directory": {
        "*": "deny",
        "~/.autolearn/*": "allow",
        "~/.agents/skills/*": "allow",
    },
}

# OpenCode V2 (ordered permissions array; V1 ignores this key). The base
# policy starts with `*/* = allow`, so every deny is restated here; agent
# rules append after global rules. V1 `bash` → V2 `shell`, V1 `task` → V2
# `subagent`, and the shell rules repeat the exact-prefix argv[0] pinning.
# `mode: "all"` is required because the wrapper selects the agent with
# `run --agent` (a subagent-only mode restricts it to the subagent tool).
if not isinstance(data.get("agents"), dict):
    data["agents"] = {}
agents_v2 = data["agents"].get("autolearn-reviewer")
if not isinstance(agents_v2, dict):
    agents_v2 = {}
    data["agents"]["autolearn-reviewer"] = agents_v2
agents_v2["description"] = "Reviews past conversations for self-improvement opportunities"
agents_v2["mode"] = "all"
agents_v2["system"] = reviewer_prompt
agents_v2["permissions"] = (
    v2_shell
    + [{"action": "read", "resource": "*", "effect": "allow"}]
    + [
        {"action": "edit", "resource": "*", "effect": "deny"},
        {"action": "edit", "resource": "~/.autolearn/*", "effect": "allow"},
        {"action": "webfetch", "resource": "*", "effect": "deny"},
        {"action": "subagent", "resource": "*", "effect": "deny"},
        {"action": "skill", "resource": "*", "effect": "allow"},
        {"action": "external_directory", "resource": "*", "effect": "deny"},
        {"action": "external_directory", "resource": "~/.autolearn/*", "effect": "allow"},
        {"action": "external_directory", "resource": "~/.agents/skills/*", "effect": "allow"},
    ]
)

changed = data != original

# Atomic write: temp file next to the target, .bak of the previous file, then
# os.replace. Keep the user's config mode (never force 0600 on it).
mode = 0o644
if existed:
    try:
        mode = os.stat(path).st_mode & 0o777
    except OSError:
        pass
    shutil.copyfile(path, path + ".bak")
tmp = path + ".tmp"
with open(tmp, "w") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
os.chmod(tmp, mode)
os.replace(tmp, path)

if changed:
    print("  Updated " + path)
else:
    print("  Already configured (" + path + ")")
PY

# 4. Initialize + bootstrap the registry (migrates legacy memory.md if present)
echo "[4/5] Initializing autolearn store..."
CLI="$SKILLS_DIR/autolearn/scripts/autolearn.py"
if [[ ! -f "$CLI" ]]; then
  CLI="$SKILLS_DIR/autolearn-reviewer/scripts/autolearn.py"
fi
# --no-project: the installer may run from inside a third-party project, and
# without the flag uv would resolve THAT project's environment/build backend.
HAVE_UV=false
if command -v uv &>/dev/null; then
  HAVE_UV=true
  uv run --no-project "$CLI" init
  uv run --no-project "$CLI" retention score   # migrates legacy store -> registry, scores tiers
  uv run --no-project "$CLI" memory compose    # generate memory.context.md from the registry
else
  echo "  Warning: uv not found. Run manually: uv run --no-project $CLI init"
fi

# 5. Verify
echo "[5/5] Verifying..."
OK=true
[[ -f "$PLUGIN_V1_DIR/autolearn.js" ]] || { echo "  MISSING: $PLUGIN_V1_DIR/autolearn.js"; OK=false; }
[[ -f "$PLUGIN_DIR/autolearn-v2.js" ]] || { echo "  MISSING: $PLUGIN_DIR/autolearn-v2.js"; OK=false; }
[[ -f "$PLUGIN_DIR/autolearn-core.mjs" ]] || { echo "  MISSING: $PLUGIN_DIR/autolearn-core.mjs"; OK=false; }
[[ ! -f "$PLUGIN_DIR/autolearn.js" ]] || { echo "  STALE: $PLUGIN_DIR/autolearn.js would fail OpenCode v2 plugin validation"; OK=false; }
[[ -f "$PI_EXT_DIR/autolearn-pi.ts" ]] || { echo "  MISSING: $PI_EXT_DIR/autolearn-pi.ts"; OK=false; }
[[ -f "$PI_EXT_DIR/autolearn-core.mjs" ]] || { echo "  MISSING: $PI_EXT_DIR/autolearn-core.mjs"; OK=false; }
[[ -f "$SKILLS_DIR/autolearn/SKILL.md" ]] || { echo "  MISSING: skills/autolearn"; OK=false; }
[[ -f "$SKILLS_DIR/autolearn/scripts/autolearn.py" ]] || { echo "  MISSING: skills/autolearn/scripts/autolearn.py"; OK=false; }
[[ -f "$SKILLS_DIR/autolearn/scripts/improve.py" ]] || { echo "  MISSING: skills/autolearn/scripts/improve.py"; OK=false; }
[[ -f "$SKILLS_DIR/autolearn/references/reviewer.md" ]] || { echo "  MISSING: skills/autolearn/references/reviewer.md"; OK=false; }
[[ -f "$SKILLS_DIR/autolearn/scripts/sync_crypto.py" ]] || { echo "  MISSING: skills/autolearn/scripts/sync_crypto.py"; OK=false; }
if [[ "$HAVE_UV" == true ]]; then
  [[ -f "$HOME/.autolearn/personas/default/memory.context.md" ]] || { echo "  MISSING: ~/.autolearn/personas/default/memory.context.md"; OK=false; }
  [[ -f "$HOME/.autolearn/personas/default/memories.jsonl" ]] || { echo "  MISSING: ~/.autolearn/personas/default/memories.jsonl"; OK=false; }
else
  echo "  Warning: uv not found; skipping store-file checks."
fi

echo ""
if $OK; then
    echo "Done! Autolearn will activate on your next OpenCode or pi session."
else
    echo "Some files are missing — check the errors above."
    exit 1
fi
