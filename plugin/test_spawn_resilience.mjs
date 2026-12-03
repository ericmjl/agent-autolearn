#!/usr/bin/env node
/**
 * Regression test for issue #37: a failed background spawn must not crash the
 * harness process.
 *
 * Run: node plugin/test_spawn_resilience.mjs
 *
 * On Windows a missing executable raises 'error' asynchronously; unhandled, it
 * is an uncaught exception that kills the OpenCode server (then OpenChamber
 * restarts it, producing a crash loop).
 */

import { mkdtempSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"

process.env.AUTOLEARN_HOME = mkdtempSync(join(tmpdir(), "al-spawn-test-"))

const { spawnDetached } = await import("./autolearn-core.mjs")

spawnDetached(["autolearn-definitely-not-a-real-binary-xyz"], { unref: true })

setTimeout(() => {
  console.log("PASS: process survived a failed spawn")
  process.exit(0)
}, 750)
