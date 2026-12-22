import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildBriefKeeperWorkflow, resumeBriefKeeperRun } from "../src/workflow.mjs";
import { IdempotencyJournal, makeFindingKey } from "../src/idempotency.mjs";

function makeTempWorkDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "bk-wf-"));
}

test("buildBriefKeeperWorkflow wires all 6 Omega steps and executes skip/replay/report paths cleanly", async () => {
  const workDir = makeTempWorkDir();
  const runId = "test-wf-unit";
  try {
    const built = buildBriefKeeperWorkflow({ repo: "comzzy/gitlab", workDir, runId });
    assert.ok(built.workflow);
    assert.equal(built.resolved.repo, "comzzy/gitlab");
    assert.equal(built.resolved.runId, runId);

    const nodeIds = built.workflow.nodes.map((n) => n.id);
    for (const step of [
      "scout_check",
      "review_findings",
      "tirion_fix",
      "verify_and_gate",
      "open_pr_and_queue",
      "morning_report",
    ]) {
      assert.ok(nodeIds.includes(step), `missing step ${step}`);
    }

    // Exercise individual tool definitions for skip, verify, idempotent PR replay, and morning report
    const toolMap = new Map(built.tools.map((t) => [t.name, t]));
    const repoDir = path.join(workDir, "sandboxes", "comzzy-gitlab");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "demo", scripts: { test: "node -e \"process.exit(0)\"" } }),
      "utf8"
    );
    fs.writeFileSync(path.join(repoDir, "AGENTS.md"), "# Demo\n- Run `npm test`\n", "utf8");

    // Seed run context so downstream steps can execute deterministically
    const stateDir = path.join(workDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const branch = "brief-keeper/fix-deadbeef01";
    const findingHash = "deadbeef0123456789";
    fs.writeFileSync(
      path.join(stateDir, `run-context-${runId}.json`),
      JSON.stringify({
        version: 1,
        runId,
        repo: "comzzy/gitlab",
        workDir,
        model: { provider: "fortytwo", model: "qwen/qwen4-35b-a3b" },
        createdAt: new Date().toISOString(),
        resumedFromCheckpoint: false,
        skippedCompletedSteps: [],
        idempotentReplays: [],
        steps: {
          scout_check: {
            step: "scout_check",
            repoDir,
            defaultBranch: "master",
            check: {
              instructionFiles: ["AGENTS.md"],
              findings: [],
              commandResults: [{ command: "npm test", status: "passed", exitCode: 0 }],
              summary: { totalFindings: 0, failedCommands: 0, passedCommands: 1, skippedUnsafeCommands: 0 },
            },
          },
        },
      }),
      "utf8"
    );

    // 1. tirion_fix with empty actionable_fix should skip cleanly without spawning tirion
    const fixOut = await toolMap.get("tirion_fix").execute(
      { actionable_fix: [], needs_human: [{ message: "Check Node version", source: "AGENTS.md" }], skipped_unsafe: [] },
      {}
    );
    assert.equal(fixOut.skipped, true);

    // 2. verify_and_gate on clean temp repo returns sonar not_configured honestly
    const verifyOut = await toolMap.get("verify_and_gate").execute({}, {});
    assert.equal(verifyOut.sonar.status, "not_configured");

    // 3. open_pr_and_queue replays pre-recorded idempotency entry without calling gh pr create
    const journal = new IdempotencyJournal(path.join(stateDir, "idempotency-journal.json"));
    const findingKey = makeFindingKey("comzzy/gitlab", branch, findingHash);
    journal.record(findingKey, {
      repo: "comzzy/gitlab",
      branch,
      findingKey,
      findingHash,
      prUrl: "https://github.com/comzzy/gitlab/pull/1",
      title: "docs: repair verified AGENTS.md drift (Brief Keeper)",
      createdAt: new Date().toISOString(),
    });
    // Patch tirion_fix evidence to non-skipped so open_pr_and_queue hits idempotency replay path
    const ctxPath = path.join(stateDir, `run-context-${runId}.json`);
    const ctx = JSON.parse(fs.readFileSync(ctxPath, "utf8"));
    ctx.steps.tirion_fix = {
      step: "tirion_fix",
      branch,
      findingHash,
      changedFiles: ["AGENTS.md"],
      instructionFilesOnly: true,
      committed: true,
    };
    fs.writeFileSync(ctxPath, JSON.stringify(ctx), "utf8");

    const prOut = await toolMap.get("open_pr_and_queue").execute({}, {});
    assert.equal(prOut.replayed, true);
    assert.equal(prOut.prUrl, "https://github.com/comzzy/gitlab/pull/1");

    // 4. morning_report writes both markdown and html reports
    const reportOut = await toolMap.get("morning_report").execute({}, {});
    assert.ok(fs.existsSync(reportOut.reports.markdownPath));
    assert.ok(fs.existsSync(reportOut.reports.htmlPath));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("resumeBriefKeeperRun rejects cleanly when checkpoint does not exist", async () => {
  const workDir = makeTempWorkDir();
  try {
    await assert.rejects(() => resumeBriefKeeperRun("nonexistent-run", { workDir }));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("open_pr_and_queue skips cleanly when tirion_fix made no changes, and fallback triage handles non-JSON input", async () => {
  const workDir = makeTempWorkDir();
  const runId = "test-wf-skip-pr";
  try {
    const built = buildBriefKeeperWorkflow({ repo: "comzzy/gitlab", workDir, runId });
    const toolMap = new Map(built.tools.map((t) => [t.name, t]));
    const stateDir = path.join(workDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, `run-context-${runId}.json`),
      JSON.stringify({
        version: 1,
        runId,
        repo: "comzzy/gitlab",
        workDir,
        model: { provider: "fortytwo", model: "qwen/qwen4-35b-a3b" },
        createdAt: new Date().toISOString(),
        resumedFromCheckpoint: false,
        skippedCompletedSteps: [],
        idempotentReplays: [],
        steps: {
          scout_check: {
            step: "scout_check",
            repoDir: workDir,
            defaultBranch: "master",
            check: { findings: [], commandResults: [{ command: "npx semantic-release", status: "skipped_unsafe", reason: "unsafe" }] },
          },
        },
      }),
      "utf8"
    );

    // Non-JSON reviewer output triggers fallbackTriageFromScout
    const fixOut = await toolMap.get("tirion_fix").execute("not-json-at-all", {});
    assert.equal(fixOut.skipped, true);

    // open_pr_and_queue skips when tirion_fix skipped
    const prOut = await toolMap.get("open_pr_and_queue").execute({}, {});
    assert.equal(prOut.skipped, true);

    // Markdown-fenced JSON input also parses cleanly
    const fenced = await toolMap.get("tirion_fix").execute(
      "```json\n{\"actionable_fix\": [], \"needs_human\": [], \"skipped_unsafe\": []}\n```",
      {}
    );
    assert.equal(fenced.skipped, true);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
