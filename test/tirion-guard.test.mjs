import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_ALLOWED_FILES, evaluateToolGuard } from "../src/tirion-guard.mjs";

test("evaluateToolGuard allows edits to instruction files and blocks edits to source code", () => {
  assert.deepEqual(DEFAULT_ALLOWED_FILES, ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md"]);

  assert.equal(
    evaluateToolGuard({ tool_name: "write_file", tool_input: { path: "AGENTS.md" } }).allowed,
    true
  );
  assert.equal(
    evaluateToolGuard({ tool_name: "edit_file", tool_input: { file_path: "./CLAUDE.md" } }).allowed,
    true
  );

  const blocked = evaluateToolGuard({ tool_name: "write_file", tool_input: { path: "src/index.js" } });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.exitCode, 2);

  const blockedPatch = evaluateToolGuard({
    tool_name: "apply_patch",
    tool_input: { filePath: "package.json" },
  });
  assert.equal(blockedPatch.allowed, false);
  assert.equal(blockedPatch.exitCode, 2);
});

test("evaluateToolGuard inspects shell commands for mutations outside allowed files", () => {
  assert.equal(
    evaluateToolGuard({ tool_name: "shell", tool_input: { command: "npm test" } }).allowed,
    true
  );
  assert.equal(
    evaluateToolGuard({ tool_name: "bash", tool_input: { command: "cat package.json" } }).allowed,
    true
  );

  const blockedRedir = evaluateToolGuard({
    tool_name: "shell",
    tool_input: { command: "echo hack > src/app.js" },
  });
  assert.equal(blockedRedir.allowed, false);
  assert.equal(blockedRedir.exitCode, 2);

  const blockedSed = evaluateToolGuard({
    tool_name: "bash",
    tool_input: { command: "sed -i 's/a/b/g' lib/publish.js" },
  });
  assert.equal(blockedSed.allowed, false);
  assert.equal(blockedSed.exitCode, 2);

  const blockedRm = evaluateToolGuard({
    tool_name: "shell",
    tool_input: { command: "rm -f package.json" },
  });
  assert.equal(blockedRm.allowed, false);
  assert.equal(blockedRm.exitCode, 2);

  const allowedRead = evaluateToolGuard({ tool_name: "read_file", tool_input: { path: "src/index.js" } });
  assert.equal(allowedRead.allowed, true);
  assert.equal(allowedRead.exitCode, 0);
});
