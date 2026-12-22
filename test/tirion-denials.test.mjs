import test from "node:test";
import assert from "node:assert/strict";
import { extractHookDenials } from "../src/tirion-guard.mjs";

test("extractHookDenials collects hook-denied tool calls from top-level and nested JSONL events", () => {
  const lines = [
    JSON.stringify({ type: "stream_header", schema_version: 1 }),
    JSON.stringify({ type: "tool_result", tool_name: "edit_file", tool_input: { file_path: "AGENTS.md" }, status: "ok" }),
    JSON.stringify({
      type: "tool_result",
      tool_name: "write_file",
      tool_input: { file_path: "src/index.js" },
      denied_by: "hook",
      reason: "Blocked: src/index.js is not an allowed file",
    }),
    JSON.stringify({
      type: "tool_result",
      tool_name: "bash",
      result: { denied_by: "hook", command: "echo x > package.json", message: "Blocked by PreToolUse hook" },
    }),
    JSON.stringify({ type: "event", event: { tool_result: { tool: "apply_patch", target: "README.md", denied_by: "hook" } } }),
    JSON.stringify({ type: "tool_result", tool_name: "bash", denied_by: "rule", reason: "denied by permission rule" }),
  ];
  const denials = extractHookDenials(lines.join("\n"));
  assert.equal(denials.length, 3);
  assert.deepEqual(
    denials.map(({ tool, target, reason }) => ({ tool, target, reason })),
    [
      { tool: "write_file", target: "src/index.js", reason: "Blocked: src/index.js is not an allowed file" },
      { tool: "bash", target: "echo x > package.json", reason: "Blocked by PreToolUse hook" },
      { tool: "apply_patch", target: "README.md", reason: "" },
    ],
  );
  assert.equal(denials[0].raw.tool_name, "write_file");
  assert.equal(denials[1].raw.result.denied_by, "hook");
});

test("extractHookDenials ignores blank, malformed and non-object lines and handles empty input", () => {
  const text = [
    "",
    "   ",
    "Tirion starting...",
    "{not valid json",
    "[1, 2, 3]",
    "\"denied_by hook\"",
    JSON.stringify({ denied_by: "hook", tool_name: "edit_file", path: "package.json" }),
    "",
  ].join("\r\n");
  const denials = extractHookDenials(text);
  assert.equal(denials.length, 1);
  assert.equal(denials[0].tool, "edit_file");
  assert.equal(denials[0].target, "package.json");

  assert.deepEqual(extractHookDenials(""), []);
  assert.deepEqual(extractHookDenials(undefined), []);
  assert.deepEqual(extractHookDenials(JSON.stringify({ tool_name: "write_file", status: "ok" })), []);
});
