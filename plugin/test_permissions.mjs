#!/usr/bin/env node
/**
 * Reviewer permission-policy tests (E1-1).
 *
 * Run: node plugin/test_permissions.mjs
 *
 * Runs the real installer into a throwaway HOME, then evaluates the generated
 * V1 `permission` object and V2 `permissions` array with OpenCode's documented
 * simple-wildcard / last-match-wins semantics:
 *   `*` = zero or more chars (including `/`), `?` = exactly one char.
 *
 * The allowlist must pin argv[0] to the installed CLI after
 * `uv run --no-project`, in both the literal `$HOME/...` form and the
 * expanded-home form — and must NOT admit arbitrary code through a `*` before
 * the CLI path, nor `git`/`bash -c`.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { fileURLToPath, pathToFileURL } from "url"
import { spawnSync } from "child_process"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const HOME = mkdtempSync(join(tmpdir(), "al-permissions-test-"))

let passed = 0
let failed = 0
function ok(cond, name) {
  if (cond) { passed++; console.log(`  ok - ${name}`) }
  else { failed++; console.error(`  FAIL - ${name}`) }
}

// OpenCode simple wildcards: `*` matches zero or more of any character
// (including `/`), `?` exactly one; everything else is literal.
function globToRegExp(pattern) {
  let out = "^"
  for (const ch of pattern) {
    if (ch === "*") out += ".*"
    else if (ch === "?") out += "."
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(out + "$")
}

// V1: object rules evaluated in insertion order, last match wins.
function decideV1(bash, command) {
  let effect = null
  for (const [pattern, ruleEffect] of Object.entries(bash)) {
    if (globToRegExp(pattern).test(command)) effect = ruleEffect
  }
  return effect
}

// V2: ordered array; only `shell` rules apply to command strings.
function decideV2(permissions, command) {
  let effect = null
  for (const rule of permissions) {
    if (rule.action !== "shell") continue
    if (globToRegExp(rule.resource).test(command)) effect = rule.effect
  }
  return effect
}

function decideV1Resource(rules, resource) {
  let effect = null
  for (const [pattern, ruleEffect] of Object.entries(rules)) {
    if (globToRegExp(pattern).test(resource)) effect = ruleEffect
  }
  return effect
}

function decideV2Resource(permissions, action, resource) {
  let effect = null
  for (const rule of permissions) {
    if (rule.action !== action) continue
    if (globToRegExp(rule.resource).test(resource)) effect = rule.effect
  }
  return effect
}

console.log("Installing into a scratch HOME")
const pluginDir = join(HOME, ".config/opencode/plugins")
mkdirSync(pluginDir, { recursive: true })
writeFileSync(join(pluginDir, "autolearn.js"), "// stale v1 shell from an older install\n")
writeFileSync(
  join(HOME, ".config/opencode/opencode.json"),
  JSON.stringify({
    plugin: ["./plugins/autolearn.js"],
    plugins: ["./plugins/autolearn-v2.js", "opencode-mem@2.44.0"],
  }) + "\n",
)
const child = spawnSync("bash", ["install.sh"], {
  cwd: repoRoot,
  env: (() => {
    const env = { ...process.env, HOME }
    delete env.AUTOLEARN_HOME
    delete env.AUTOLEARN_DEBUG
    return env
  })(),
  encoding: "utf-8",
  timeout: 300000,
})
ok(child.status === 0, `install.sh exits 0 (stderr: ${(child.stderr || "").slice(-300)})`)

let config = null
try {
  config = JSON.parse(readFileSync(join(HOME, ".config/opencode/opencode.json"), "utf-8"))
} catch (err) {
  console.error(`  FAIL - cannot read generated opencode.json: ${err.message}`)
}

const v1 = config?.agent?.["autolearn-reviewer"]?.permission
const v2 = config?.agents?.["autolearn-reviewer"]?.permissions
ok(v1 && typeof v1.bash === "object", "V1 bash permission object generated")
ok(Array.isArray(v2), "V2 permissions array generated")

const homeScripts = "$HOME/.agents/skills/autolearn/scripts"
const absScripts = join(HOME, ".agents/skills/autolearn/scripts")

const allowed = [
  `uv run --no-project ${homeScripts}/autolearn.py memory list`,
  `uv run --no-project ${absScripts}/autolearn.py search query "foo bar"`,
  `uv run --no-project ${homeScripts}/improve.py observe "use uv" --project demo`,
  `uv run --no-project ${absScripts}/improve.py observe "rule"`,
  `uv run --no-project ${homeScripts}/improve.py due`,
  `uv run --no-project ${absScripts}/improve.py due`,
]

const denied = [
  `uv run python -c "print(1)" ${absScripts}/autolearn.py`,
  `uv run python -c "print(1)" ${homeScripts}/autolearn.py`,
  "uv run /tmp/autolearn.py",
  `uv run --with evil ${absScripts}/autolearn.py memory list`,
  "git log --ext-diff",
  "bash -c 'id'",
  `uv run ${absScripts}/autolearn.py memory list`,
  `uv run --no-project /tmp/autolearn.py`,
  `uv run --no-project ${absScripts}/evil-autolearn.py memory list`,
]

console.log("Rule ordering")
ok(v1 && Object.keys(v1.bash)[0] === "*", "V1: '*' catch-all is the first bash rule")
ok(v1 && v1.bash["*"] === "deny", "V1: '*' catch-all denies")
ok(Array.isArray(v2) && v2[0]?.action === "shell" && v2[0]?.resource === "*" && v2[0]?.effect === "deny",
  "V2: first shell rule is '*' deny")

console.log("Allowed CLI forms")
for (const command of allowed) {
  const short = command.replace(HOME, "<HOME>")
  ok(decideV1(v1.bash, command) === "allow", `V1 allows: ${short}`)
  ok(decideV2(v2, command) === "allow", `V2 allows: ${short}`)
}

console.log("Denied constructs")
for (const command of denied) {
  const short = command.replace(HOME, "<HOME>")
  ok(decideV1(v1.bash, command) === "deny", `V1 denies: ${short}`)
  ok(decideV2(v2, command) === "deny", `V2 denies: ${short}`)
}

console.log("Policy shape")
const v1Allows = Object.entries(v1.bash).filter(([, eff]) => eff === "allow").map(([pat]) => pat)
const v2ShellAllows = v2.filter(r => r.action === "shell" && r.effect === "allow").map(r => r.resource)
ok(v1Allows.length === 6, `V1 has 6 allow rules (got ${v1Allows.length})`)
ok(v2ShellAllows.length === 6, `V2 has 6 shell allow rules (got ${v2ShellAllows.length})`)
const pinned = (pat) => /^uv run --no-project (\$HOME\/|\/)/.test(pat) && pat.includes("/.agents/skills/autolearn/scripts/")
ok(v1Allows.every(pinned), "V1 allows are exact-prefix CLI patterns")
ok(v2ShellAllows.every(pinned), "V2 allows are exact-prefix CLI patterns")
ok(v1Allows.every(p => !p.startsWith("git")), "V1 has no git allow rules")
ok(v2ShellAllows.every(p => !p.startsWith("git")), "V2 has no git allow rules")
ok(!v1Allows.some(p => /\*/.test(p.slice(0, p.indexOf("/.agents/skills")))), "V1: no wildcard before the CLI path")
ok(!v2ShellAllows.some(p => /\*/.test(p.slice(0, p.indexOf("/.agents/skills")))), "V2: no wildcard before the CLI path")

console.log("Edit policy")
const storeSkill = "~/.autolearn/personas/default/skills/demo/SKILL.md"
const installedCli = `${absScripts}/autolearn.py`
const installedCliTilde = "~/.agents/skills/autolearn/scripts/autolearn.py"
ok(decideV1Resource(v1.edit, storeSkill) === "allow", "V1 allows edits under the store")
ok(decideV1Resource(v1.edit, installedCliTilde) === "deny", "V1 denies edits to the installed CLI")
ok(decideV1Resource(v1.edit, installedCli) === "deny", "V1 denies edits to the absolute installed CLI")
ok(decideV2Resource(v2, "edit", storeSkill) === "allow", "V2 allows edits under the store")
ok(decideV2Resource(v2, "edit", installedCliTilde) === "deny", "V2 denies edits to the installed CLI")
ok(decideV2Resource(v2, "edit", installedCli) === "deny", "V2 denies edits to the absolute installed CLI")
ok(decideV1Resource(v1.external_directory, installedCliTilde) === "allow", "V1 still allows read access to the skill tree")

console.log("Install layout")
const v1Dir = join(HOME, ".config/opencode/plugins-v1")
ok(existsSync(join(v1Dir, "autolearn.js")), "v1 shell installed outside the discovery directory")
ok(!existsSync(join(pluginDir, "autolearn.js")), "stale v1 shell removed from the discovery directory")
ok(existsSync(join(pluginDir, "autolearn-v2.js")), "v2 shell installed in the discovery directory")
const pluginEntries = Array.isArray(config?.plugin) ? config.plugin : [config?.plugin]
const pluginEntriesV2 = Array.isArray(config?.plugins) ? config.plugins : [config?.plugins]
ok(pluginEntries.includes("./plugins-v1/autolearn.js"), "v1 registered by its new path")
ok(!pluginEntries.includes("./plugins/autolearn.js"), "legacy v1 registration removed")
ok(!pluginEntriesV2.includes("./plugins/autolearn-v2.js"), "legacy v2 file registration removed")
ok(pluginEntriesV2.includes("opencode-mem@2.44.0"), "unrelated plugin registration preserved")
const v2Module = await import(pathToFileURL(join(repoRoot, "plugin/autolearn-v2.js")).href)
const v2Definition = v2Module.default
ok(v2Definition && typeof v2Definition === "object", "v2 shell default export is an object")
ok(typeof v2Definition?.id === "string" && v2Definition.id.length > 0, "v2 shell exports an id")
ok(typeof v2Definition?.setup === "function" || typeof v2Definition?.effect === "function",
  "v2 shell exports setup or effect")

console.log(`\n${passed} passed, ${failed} failed`)
rmSync(HOME, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
