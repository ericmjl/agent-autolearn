#!/usr/bin/env bash
# agent-autolearn installer (multi-harness: OpenCode v1, OpenCode v2, pi)
#
# Usage:
#   bash install.sh                    # run from cloned repo
#   bash install.sh /path/to/repo      # specify repo path
#
# Or one-liner:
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
PI_EXT_DIR="$HOME/.pi/agent/extensions"
SKILLS_DIR="$HOME/.agents/skills"
# OpenCode reads both opencode.json and opencode.jsonc; patch the file the user
# already has instead of creating a second, competing global config.
OPENCODE_CONFIG_DIR="$HOME/.config/opencode"
OPENCODE_JSON="$OPENCODE_CONFIG_DIR/opencode.json"
if [[ -f "$OPENCODE_CONFIG_DIR/opencode.jsonc" ]]; then
  OPENCODE_JSON="$OPENCODE_CONFIG_DIR/opencode.jsonc"
fi
export AUTOLEARN_CONFIG="$OPENCODE_JSON"

echo "agent-autolearn installer"
echo "========================"
echo ""

# 1. Copy plugins/extensions. The core uses a .mjs extension so OpenCode v2's
# plugins/ auto-discovery and pi's extensions/ discovery do not try to load
# it as a plugin (both only discover .js/.ts files).
echo "[1/5] Installing plugins/extensions..."
mkdir -p "$PLUGIN_DIR"
cp "$REPO_DIR/plugin/autolearn.js" "$PLUGIN_DIR/"
cp "$REPO_DIR/plugin/autolearn-v2.js" "$PLUGIN_DIR/"
cp "$REPO_DIR/plugin/autolearn-core.mjs" "$PLUGIN_DIR/"
# Remove any stray pre-.mjs core copy from earlier installs (the .js name
# would be picked up by OpenCode v2's plugins/ auto-discovery and fail
# schema validation with a warning).
rm -f "$PLUGIN_DIR/autolearn-core.js"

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

# 3. Patch opencode.json
echo "[3/5] Configuring opencode.json..."
mkdir -p "$(dirname "$OPENCODE_JSON")"

python3 -c "
import json, os, re, sys

path = os.environ['AUTOLEARN_CONFIG']
is_jsonc = path.endswith('.jsonc')

reviewer_prompt = (
    'Load the autolearn skill and follow references/reviewer.md to review '
    'the attached conversation for learning opportunities. Take immediate '
    'action: record observations, update memory, create or patch skills.'
)
reviewer = {
    'description': 'Reviews past conversations for self-improvement opportunities',
    'hidden': True,
    'steps': 20,
    'prompt': reviewer_prompt,
    'permission': {
        'bash': 'allow',
        'read': 'allow',
        'glob': 'allow',
        'grep': 'allow',
        'write': 'allow',
        'edit': 'deny',
        'webfetch': 'deny',
        'task': 'deny',
        'skill': 'allow',
        'external_directory': 'allow'
    }
}
ctx_entry = os.path.expanduser('~/.autolearn/personas/default/memory.context.md').replace('/', os.sep)


def strip_jsonc(s):
    '''Blank out comments, preserving length so indices match the source.'''
    out = []
    i, n = 0, len(s)
    in_str = in_line = in_block = False
    while i < n:
        c = s[i]
        nx = s[i + 1] if i + 1 < n else ''
        if in_line:
            out.append(c if c == '\n' else ' ')
            if c == '\n':
                in_line = False
            i += 1
            continue
        if in_block:
            out.append(c if c == '\n' else ' ')
            if c == '*' and nx == '/':
                out.append(' ')
                i += 2
                in_block = False
                continue
            i += 1
            continue
        if in_str:
            out.append(c)
            if c == '\\\\':
                out.append(nx)
                i += 2
                continue
            if c == '\"':
                in_str = False
            i += 1
            continue
        if c == '\"':
            in_str = True
            out.append(c)
            i += 1
            continue
        if c == '/' and nx == '/':
            in_line = True
            out.append('  ')
            i += 2
            continue
        if c == '/' and nx == '*':
            in_block = True
            out.append('  ')
            i += 2
            continue
        out.append(c)
        i += 1
    return ''.join(out)


def find_obj(s, key):
    '''(open_brace, close_brace) of the object value of key, or None.'''
    m = re.search(r'\"' + re.escape(key) + r'\"\s*:\s*\{', s)
    if not m:
        return None
    start = s.index('{', m.start())
    depth = 0
    in_str = False
    i = start
    while i < len(s):
        c = s[i]
        if in_str:
            if c == '\\\\':
                i += 2
                continue
            if c == '\"':
                in_str = False
        elif c == '\"':
            in_str = True
        elif c == '{':
            depth += 1
        elif c == '}':
            depth -= 1
            if depth == 0:
                return (start, i)
        i += 1
    return None


def add_top_level(s, key, value):
    close = strip_jsonc(s).rfind('}')
    if close == -1:
        return None
    head = s[:close]
    trimmed = head.rstrip()
    comma = '' if trimmed.endswith('{') or trimmed.endswith(',') else ','
    return trimmed + comma + '\n  \"%s\": %s\n' % (key, value) + s[close:]


def match_bracket(s, open, opener, closer):
    depth = 0
    in_str = False
    i = open
    while i < len(s):
        c = s[i]
        if in_str:
            if c == '\\\\':
                i += 2
                continue
            if c == '\"':
                in_str = False
        elif c == '\"':
            in_str = True
        elif c == opener:
            depth += 1
        elif c == closer:
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def add_array_item(s, key, item):
    m = re.search(r'\"' + re.escape(key) + r'\"\s*:\s*\[', strip_jsonc(s))
    if not m:
        return add_top_level(s, key, '[' + item + ']')
    open_br = m.end() - 1
    close_br = match_bracket(strip_jsonc(s), open_br, '[', ']')
    if close_br == -1:
        return None
    empty = strip_jsonc(s)[open_br + 1:close_br].strip() == ''
    payload = '\n    ' + item + ('\n  ' if empty else ',')
    return s[:open_br + 1] + payload + s[open_br + 1:]


def ensure_array_item(s, key, value):
    literal = json.dumps(value)
    if literal in s:
        return s, False
    new = add_array_item(s, key, literal)
    return (new if new else s), bool(new)


if is_jsonc:
    # Comments are the whole point of a .jsonc file, so edit the text in place
    # instead of re-serializing the parsed object.
    text = '{}\n'
    if os.path.exists(path):
        with open(path) as f:
            text = f.read()
    changed = False
    for key, value in (
        ('plugin', './plugins/autolearn.js'),
        ('plugins', './plugins/autolearn-v2.js'),
        ('instructions', ctx_entry),
    ):
        text, ch = ensure_array_item(text, key, value)
        changed = changed or ch

    if '\"autolearn-reviewer\"' not in strip_jsonc(text):
        body = '\"autolearn-reviewer\": ' + json.dumps(reviewer, indent=2).replace('\n', '\n    ')
        agent_obj = find_obj(strip_jsonc(text), 'agent')
        if agent_obj:
            inner = strip_jsonc(text)[agent_obj[0] + 1:agent_obj[1]].strip()
            tail = ',' if inner else '\n  '
            text = text[:agent_obj[0] + 1] + '\n    ' + body + tail + text[agent_obj[0] + 1:]
        else:
            text = add_top_level(text, 'agent', '{ ' + body + '\n  }')
        changed = True

    if changed:
        with open(path, 'w') as f:
            f.write(text if text.endswith('\n') else text + '\n')
        print('  Updated ' + path)
    else:
        print('  Already configured (' + path + ')')
    sys.exit(0)

if os.path.exists(path):
    with open(path) as f:
        data = json.load(f)
else:
    data = {}

changed = False

# plugin — v1 shell (read by OpenCode v1 via the 'plugin' key; OpenCode v2
# normalizes the same key, where the v1 function export is expected to fail
# schema validation with a warning — harmless, the v2 entry below is what
# v2 actually loads).
if 'plugin' not in data:
    data['plugin'] = []
plugins = data['plugin'] if isinstance(data['plugin'], list) else [data['plugin']]
plugin_entry = './plugins/autolearn.js'
if plugin_entry not in plugins:
    plugins.append(plugin_entry)
    data['plugin'] = plugins
    changed = True

# plugins — v2 shell (native v2 key; OpenCode v1 ignores unknown top-level
# keys, so both versions can share this file).
if 'plugins' not in data:
    data['plugins'] = []
plugins_v2 = data['plugins'] if isinstance(data['plugins'], list) else [data['plugins']]
plugin_v2_entry = './plugins/autolearn-v2.js'
if plugin_v2_entry not in plugins_v2:
    plugins_v2.append(plugin_v2_entry)
    data['plugins'] = plugins_v2
    changed = True

# instructions — point at the generated context view (Memory Insight);
# strip any superseded memory.md paths (persona + flat-layout).
if 'instructions' not in data:
    data['instructions'] = []
instructions = data['instructions'] if isinstance(data['instructions'], list) else [data['instructions']]
# Strip superseded memory.md paths (persona + flat layout), matching both
# expanded absolute paths and literal-tilde forms.
superseded = {
    os.path.expanduser('~/.autolearn/personas/default/memory.md'),
    os.path.expanduser('~/.autolearn/memory.md'),
    '~/.autolearn/personas/default/memory.md',
    '~/.autolearn/memory.md',
}
if any(i in superseded for i in instructions):
    instructions = [i for i in instructions if i not in superseded]
    data['instructions'] = instructions
    changed = True
if ctx_entry not in instructions:
    instructions.append(ctx_entry)
    data['instructions'] = instructions
    changed = True

# agent — the reviewer role the plugin spawns via 'run --agent'.
if 'agent' not in data:
    data['agent'] = {}
if 'autolearn-reviewer' not in data['agent']:
    data['agent']['autolearn-reviewer'] = reviewer
    changed = True
elif data['agent']['autolearn-reviewer'].get('prompt') != reviewer_prompt:
    data['agent']['autolearn-reviewer']['prompt'] = reviewer_prompt
    changed = True

with open(path, 'w') as f:
    json.dump(data, f, indent=2)
    f.write('\n')

if changed:
    print('  Updated ' + path)
else:
    print('  Already configured (' + path + ')')
" 2>&1

# 4. Initialize + bootstrap the registry (migrates legacy memory.md if present)
echo "[4/5] Initializing autolearn store..."
CLI="$SKILLS_DIR/autolearn/scripts/autolearn.py"
if [[ ! -f "$CLI" ]]; then
  CLI="$SKILLS_DIR/autolearn-reviewer/scripts/autolearn.py"
fi
if command -v uv &>/dev/null; then
    uv run "$CLI" init
    uv run "$CLI" retention score   # migrates legacy store -> registry, scores tiers
    uv run "$CLI" memory compose    # generate memory.context.md from the registry
else
    echo "  Warning: uv not found. Run manually: uv run $CLI init"
fi

# 5. Verify
echo "[5/5] Verifying..."
OK=true
[[ -f "$PLUGIN_DIR/autolearn.js" ]] || { echo "  MISSING: $PLUGIN_DIR/autolearn.js"; OK=false; }
[[ -f "$PLUGIN_DIR/autolearn-v2.js" ]] || { echo "  MISSING: $PLUGIN_DIR/autolearn-v2.js"; OK=false; }
[[ -f "$PLUGIN_DIR/autolearn-core.mjs" ]] || { echo "  MISSING: $PLUGIN_DIR/autolearn-core.mjs"; OK=false; }
[[ -f "$PI_EXT_DIR/autolearn-pi.ts" ]] || { echo "  MISSING: $PI_EXT_DIR/autolearn-pi.ts"; OK=false; }
[[ -f "$PI_EXT_DIR/autolearn-core.mjs" ]] || { echo "  MISSING: $PI_EXT_DIR/autolearn-core.mjs"; OK=false; }
[[ -f "$SKILLS_DIR/autolearn/SKILL.md" ]] || { echo "  MISSING: skills/autolearn"; OK=false; }
[[ -f "$SKILLS_DIR/autolearn/scripts/autolearn.py" ]] || { echo "  MISSING: skills/autolearn/scripts/autolearn.py"; OK=false; }
[[ -f "$SKILLS_DIR/autolearn/scripts/improve.py" ]] || { echo "  MISSING: skills/autolearn/scripts/improve.py"; OK=false; }
[[ -f "$HOME/.autolearn/personas/default/memory.context.md" ]] || { echo "  MISSING: ~/.autolearn/personas/default/memory.context.md"; OK=false; }
[[ -f "$HOME/.autolearn/personas/default/memories.jsonl" ]] || { echo "  MISSING: ~/.autolearn/personas/default/memories.jsonl"; OK=false; }

echo ""
if $OK; then
    echo "Done! Autolearn will activate on your next OpenCode or pi session."
else
    echo "Some files are missing — check the errors above."
    exit 1
fi
