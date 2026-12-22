import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findExistingOpenPr, buildBriefKeeperWorkflow } from "../src/workflow.mjs";
import { ApprovalInbox, IdempotencyJournal, makeFindingKey } from "../src/idempotency.mjs";

test("findExistingOpenPr returns the open PR for the branch and null for empty, invalid or failed lookups", () => {
  const calls = [];
  const stub = (outcome) => (command, args) => {
    calls.push([command, ...args].join(" "));
    return outcome;
  };

  const found = findExistingOpenPr({
    repo: "comzzy/gitlab",
    branch: "brief-keeper/fix-abc",
    run: stub({ ok: true, stdout: JSON.stringify([{ url: "https://github.com/comzzy/gitlab/pull/7", title: "docs: fix" }]) }),
  });
  assert.deepEqual(found, { url: "https://github.com/comzzy/gitlab/pull/7", title: "docs: fix" });
  assert.equal(calls[0], "gh pr list --repo comzzy/gitlab --head brief-keeper/fix-abc --state open --json url,title");

  assert.equal(findExistingOpenPr({ repo: "comzzy/gitlab", branch: "b", run: stub({ ok: true, stdout: "[]" }) }), null);
  assert.equal(findExistingOpenPr({ repo: "comzzy/gitlab", branch: "b", run: stub({ ok: true, stdout: "" }) }), null);
  assert.equal(findExistingOpenPr({ repo: "comzzy/gitlab", branch: "b", run: stub({ ok: true, stdout: "not json" }) }), null);
  assert.equal(findExistingOpenPr({ repo: "comzzy/gitlab", branch: "b", run: stub({ ok: true, stdout: "{\"url\":\"x\"}" }) }), null);
  assert.equal(findExistingOpenPr({ repo: "comzzy/gitlab", branch: "b", run: stub({ ok: false, stdout: "[{\"url\":\"x\"}]" }) }), null);
  assert.equal(
    findExistingOpenPr({
      repo: "comzzy/gitlab",
      branch: "b",
      run: () => {
        throw new Error("gh missing");
      },
    }),
    null,
  );
  assert.equal(findExistingOpenPr({ repo: "", branch: "b", run: stub({ ok: true, stdout: "[]" }) }), null);
});

/** Creates stub git and gh binaries on PATH that log every call. */
function makeStubBinDir(workDir, listStdout, listExit = 0) {
  const binDir = path.join(workDir, "stub-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const log = path.join(workDir, "calls.log");
  fs.writeFileSync(path.join(binDir, "git"), "#!/bin/sh\necho \"git $*\" >> \"" + log + "\"\nexit 0\n");
  fs.writeFileSync(
    path.join(binDir, "gh"),
    [
      "#!/bin/sh",
      "echo \"gh $*\" >> \"" + log + "\"",
      "if [ \"$1\" = \"pr\" ] && [ \"$2\" = \"list\" ]; then",
      "  printf '%s' '" + listStdout + "'",
      "  exit " + String(listExit),
      "fi",
      "if [ \"$1\" = \"pr\" ] && [ \"$2\" = \"create\" ]; then",
      "  echo \"https://github.com/comzzy/gitlab/pull/99\"",
      "  exit 0",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  );
  fs.chmodSync(path.join(binDir, "git"), 0o755);
  fs.chmodSync(path.join(binDir, "gh"), 0o755);
  return { binDir, log };
}

/** Seeds a run context whose tirion_fix step produced a branch but no journal entry. */
function seedPrContext(workDir, runId, branch, findingHash) {
  const stateDir = path.join(workDir, "state");
  const repoDir = path.join(workDir, "repo");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "run-context-" + runId + ".json"),
    JSON.stringify({
      version: 1,
      runId,
      repo: "comzzy/gitlab",
      workDir,
      createdAt: new Date().toISOString(),
      idempotentReplays: [],
      steps: {
        scout_check: { step: "scout_check", repoDir },
        tirion_fix: { step: "tirion_fix", branch, findingHash, changedFiles: ["AGENTS.md"], committed: true },
      },
    }),
  );
  return stateDir;
}

async function runPrStepWithStubs(listStdout, listExit, runId) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-pr-reconcile-"));
  const branch = "brief-keeper/fix-c0ffee01";
  const findingHash = "c0ffee0123456789";
  const stateDir = seedPrContext(workDir, runId, branch, findingHash);
  const { binDir, log } = makeStubBinDir(workDir, listStdout, listExit);
  const previousPath = process.env.PATH;
  process.env.PATH = binDir + path.delimiter + previousPath;
  try {
    const built = buildBriefKeeperWorkflow({ repo: "comzzy/gitlab", workDir, runId });
    const prTool = built.tools.find((t) => t.name === "open_pr_and_queue");
    const out = await prTool.execute({}, {});
    const replay = await prTool.execute({}, {});
    const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
    const journal = new IdempotencyJournal(path.join(stateDir, "idempotency-journal.json"));
    const journalEntry = journal.get(makeFindingKey("comzzy/gitlab", branch, findingHash));
    const inbox = new ApprovalInbox(path.join(stateDir, "approval-inbox.json")).list();
    const context = JSON.parse(fs.readFileSync(path.join(stateDir, "run-context-" + runId + ".json"), "utf8"));
    return { out, replay, calls, journalEntry, inbox, context, branch };
  } finally {
    process.env.PATH = previousPath;
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

test("open_pr_and_queue adopts an existing open GitHub PR when the local journal missed it", async () => {
  const list = JSON.stringify([
    { url: "https://github.com/comzzy/gitlab/pull/1", title: "docs: repair verified AGENTS.md drift (Brief Keeper)" },
  ]);
  const r = await runPrStepWithStubs(list, 0, "test-reconcile-adopt");
  assert.equal(r.out.reconciledFromGitHub, true);
  assert.equal(r.out.prUrl, "https://github.com/comzzy/gitlab/pull/1");
  assert.equal(r.calls.includes("pr create"), false);
  assert.ok(r.calls.includes("gh pr list --repo comzzy/gitlab --head " + r.branch + " --state open --json url,title"));
  assert.equal(r.journalEntry.prUrl, "https://github.com/comzzy/gitlab/pull/1");
  assert.equal(r.journalEntry.reconciledFromGitHub, true);
  assert.equal(r.inbox.length, 1);
  assert.equal(r.inbox[0].prUrl, "https://github.com/comzzy/gitlab/pull/1");
  assert.equal(r.context.idempotentReplays.filter((note) => /reconciled from existing open pull request/.test(note)).length, 1);
  assert.match(r.context.idempotentReplays[0], /reconciled from existing open pull request/);
  // The adopted entry is now journaled, so the next call replays from the journal.
  assert.equal(r.replay.replayed, true);
  assert.equal(r.replay.prUrl, "https://github.com/comzzy/gitlab/pull/1");
  assert.equal(r.calls.split("pr create").length, 1);
});

test("open_pr_and_queue creates the PR normally when gh pr list returns [] or fails", async () => {
  for (const [stdout, exitCode, runId] of [
    ["[]", 0, "test-reconcile-empty"],
    ["", 0, "test-reconcile-blank"],
    ["gh: rate limited", 1, "test-reconcile-failed"],
  ]) {
    const r = await runPrStepWithStubs(stdout, exitCode, runId);
    assert.equal(r.out.reconciledFromGitHub, undefined, "unexpected reconcile for " + runId);
    assert.equal(r.out.prUrl, "https://github.com/comzzy/gitlab/pull/99");
    assert.ok(r.calls.includes("gh pr create --repo comzzy/gitlab"), "pr create not called for " + runId);
    assert.equal(r.journalEntry.prUrl, "https://github.com/comzzy/gitlab/pull/99");
    assert.equal(r.inbox.length, 1);
    assert.equal(r.replay.replayed, true);
  }
});
