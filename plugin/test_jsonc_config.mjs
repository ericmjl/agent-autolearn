#!/usr/bin/env node
/**
 * Tests for opencode.jsonc config handling (issue #38).
 *
 * Run: node plugin/test_jsonc_config.mjs
 *
 * OpenCode reads both opencode.json and opencode.jsonc, so injection must write
 * to the file the user keeps and must not destroy its comments.
 *
 * All state lives under a temp AUTOLEARN_HOME/USERPROFILE; the real
 * ~/.autolearn and ~/.config/opencode are never touched.
 */

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

const HOME = mkdtempSync(join(tmpdir(), "al-jsonc-test-"))
process.env.AUTOLEARN_HOME = join(HOME, ".autolearn")
process.env.USERPROFILE = HOME
process.env.HOME = HOME

const dir = join(HOME, ".config", "opencode")
mkdirSync(dir, { recursive: true })

const { injectInstructions, resolveConfigPath, stripJsonComments, MEMORY_FILE } = await import("./autolearn-core.mjs")

let failures = 0
function check(name, ok, detail = "") {
  if (ok) {
    console.log(`  PASS ${name}`)
  } else {
    failures++
    console.log(`  FAIL ${name}${detail ? ": " + detail : ""}`)
  }
}

function parse(text) {
  return JSON.parse(stripJsonComments(text))
}

const jsonc = join(dir, "opencode.jsonc")
const json = join(dir, "opencode.json")

console.log("A. jsonc with an existing instructions array")
writeFileSync(jsonc, `{
  // keep me
  "model": "x",
  "instructions": [
    "C:\\\\agents.md"
  ],
  "mcp": { "rea": { "type": "local", "command": ["npx"] } }
}
`)
injectInstructions()
let text = readFileSync(jsonc, "utf-8")
check("prefers opencode.jsonc", resolveConfigPath() === jsonc)
check("comment survives", text.includes("// keep me"))
check("entry added", text.includes(JSON.stringify(MEMORY_FILE)))
let parsed = parse(text)
check("parses as JSONC", Array.isArray(parsed.instructions) && parsed.instructions.length === 2)
check("existing entry kept", parsed.instructions.includes("C:\\agents.md"))
check("mcp untouched", parsed.mcp?.rea?.command?.[0] === "npx")

console.log("B. second run is a no-op")
const before = readFileSync(jsonc, "utf-8")
injectInstructions()
check("file unchanged", readFileSync(jsonc, "utf-8") === before)

console.log("C. jsonc without an instructions key")
writeFileSync(jsonc, `{
  // only model here
  "model": "x"
}
`)
injectInstructions()
text = readFileSync(jsonc, "utf-8")
parsed = parse(text)
check("comment survives", text.includes("// only model here"))
check("instructions created", Array.isArray(parsed.instructions) && parsed.instructions[0] === MEMORY_FILE)

console.log("D. jsonc with an empty instructions array")
writeFileSync(jsonc, `{
  "instructions": []
}
`)
injectInstructions()
parsed = parse(readFileSync(jsonc, "utf-8"))
check("single entry, no trailing comma", parsed.instructions.length === 1 && parsed.instructions[0] === MEMORY_FILE)

console.log("E. opencode.json only keeps the JSON path")
rmSync(jsonc)
writeFileSync(json, JSON.stringify({ instructions: ["C:\\\\agents.md"] }, null, 2) + "\n")
injectInstructions()
parsed = parse(readFileSync(json, "utf-8"))
check("json resolved", resolveConfigPath() === json)
check("entry added to json", parsed.instructions.includes(MEMORY_FILE))

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`)
process.exit(failures === 0 ? 0 : 1)
