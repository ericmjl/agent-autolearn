#!/usr/bin/env node
/**
 * Redaction tests (E1-R3).
 *
 * Run: node plugin/test_redact.mjs
 *
 * Covers every sample from the security audit plus negative controls that
 * must stay readable. Redaction is best-effort: arbitrary high-entropy
 * strings without a known prefix are NOT detected, and that is asserted here
 * so the limitation stays visible.
 */

import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

const HOME = mkdtempSync(join(tmpdir(), "al-redact-test-"))
process.env.AUTOLEARN_HOME = HOME

const { redact } = await import("./autolearn-core.mjs")

let passed = 0
let failed = 0
function ok(cond, name) {
  if (cond) { passed++; console.log(`  ok - ${name}`) }
  else { failed++; console.error(`  FAIL - ${name}`) }
}

// Hide `secret` inside a sentence and assert the secret is gone while the
// surrounding text survives.
function checkCaught(name, secret, opts = {}) {
  const before = "prefix text "
  const after = " suffix text"
  const out = redact(before + secret + after)
  ok(!out.includes(secret), `${name}: secret removed`)
  ok(out.startsWith(before) && out.endsWith(after), `${name}: surrounding text preserved`)
  ok(out.includes(opts.marker || "[REDACTED]"), `${name}: marker present`)
  return out
}

console.log("A. Concrete secret samples")

checkCaught("AWS access key id", "AKIAIOSFODNN7EXAMPLE")
checkCaught("GitHub token", "ghp_1234567890abcdefghijklmnopqrstuvwxyz")
checkCaught("GitHub fine-grained PAT", "github_pat_11ABCDEFG0123456789_abcdefghijklmnop")
checkCaught("GitLab PAT", "glpat-abcdefghijklmnopqrst")
checkCaught(
  "JWT",
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
)
checkCaught("OpenAI project key", "sk-proj-abcdefghijklmnopqrstuvwxyz012345")
checkCaught("Anthropic key", "sk-ant-api03-abcdefghijklmnopqrstuvwx")

const pem = [
  "-----BEGIN OPENSSH PRIVATE KEY-----",
  "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
  "QyNTUxOQAAACB0ZXN0a2V5dGVzdGtleXRlc3RrZXl0ZXN0a2V5AAAA",
  "-----END OPENSSH PRIVATE KEY-----",
].join("\n")
const pemOut = checkCaught("PEM private key block", pem, { marker: "[REDACTED PRIVATE KEY]" })
ok(pemOut.includes("[REDACTED PRIVATE KEY]") && !pemOut.includes("BEGIN OPENSSH"), "PEM block replaced wholesale")

const envOut = checkCaught("env-style secret", "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY")
ok(envOut.includes("AWS_SECRET_ACCESS_KEY=[REDACTED]"), "env-style assignment keeps the key name")

const urlOut = checkCaught("URL credentials", "https://user:hunter2@db.internal/x")
ok(urlOut.includes("https://user:[REDACTED]@db.internal/x"), "URL password removed, host/path kept")

checkCaught("Slack token", "xoxb-1234567890-abcdefghij")

// Legacy catch-all still works (`api_key: …`, Authorization bearer).
const legacy = redact("config api_key: abcdef1234567890 done")
ok(!legacy.includes("abcdef1234567890") && legacy.includes("api_key: [REDACTED]"), "legacy SECRET_RE pass still redacts api_key")

console.log("B. Negative controls (must stay readable)")

const negative = "token budget is 5000"
ok(redact(negative) === negative, "keyword without a separator value >= 8 stays readable")

const shortSk = "use sk-abcde for the example"
ok(redact(shortSk) === shortSk, "sk- followed by 5 chars is untouched")

const arbitrary = "random high entropy value Zx9Qw2Lm7Tp4"
ok(redact(arbitrary) === arbitrary, "no-prefix high-entropy string is NOT detected (documented residual risk)")

console.log("C. Non-string input")

ok(redact(undefined) === undefined, "undefined passes through")
ok(redact(null) === null, "null passes through")
ok(redact(42) === 42, "number passes through")

console.log(`\n${passed} passed, ${failed} failed`)
rmSync(HOME, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
