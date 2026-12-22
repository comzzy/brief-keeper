#!/usr/bin/env node
/**
 * Tirion PreToolUse hook: blocks tool calls that would modify files outside
 * the instruction-file allowlist (AGENTS.md, CLAUDE.md, CONTRIBUTING.md).
 *
 * Reads the hook payload JSON from $TIRION_HOOK_PAYLOAD_FILE or stdin,
 * evaluates it through src/tirion-guard.mjs, writes the block reason to
 * stderr and exits with the verdict's exit code (0 allow, 2 block).
 *
 * Node.js 22+ ESM. Zero external dependencies.
 */

import fs from "node:fs";
import { evaluateToolGuard } from "../../src/tirion-guard.mjs";

function fail(message) {
  process.stderr.write(`pre-tool-use: ${message}\n`);
  process.exit(2);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readPayload() {
  const payloadFile = process.env.TIRION_HOOK_PAYLOAD_FILE;
  if (payloadFile !== undefined && payloadFile !== "") {
    if (!fs.existsSync(payloadFile)) {
      fail(`TIRION_HOOK_PAYLOAD_FILE points to a missing file: ${payloadFile}`);
    }
    return fs.readFileSync(payloadFile, "utf8");
  }
  return readStdin();
}

async function main() {
  const raw = await readPayload();
  if (raw.trim() === "") {
    // Hook invoked without a payload: nothing to evaluate.
    process.exitCode = 0;
    return;
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (error) {
    fail(`hook payload is not valid JSON: ${error.message}`);
  }
  const result = evaluateToolGuard(payload);
  if (!result.allowed) {
    process.stderr.write(`${result.reason}\n`);
  }
  process.exitCode = result.exitCode;
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});
