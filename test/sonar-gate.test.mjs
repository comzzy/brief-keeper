import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildBriefKeeperWorkflow } from "../src/workflow.mjs";

function seedRun(workDir, runId, verify) {
  const stateDir = path.join(workDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const steps = {
    scout_check: {
      step: "scout_check",
      repoDir: path.join(workDir, "sandboxes", "comzzy-gitlab"),
      defaultBranch: "master",
      check: { findings: [], commandResults: [] },
    },
    tirion_fix: {
      step: "tirion_fix",
      branch: "brief-keeper/fix-feedface02",
      findingHash: "feedface0234567890",
      changedFiles: ["AGENTS.md"],
      instructionFilesOnly: true,
      committed: true,
    },
  };
  if (verify !== undefined) steps.verify_and_gate = verify;
  fs.writeFileSync(
    path.join(stateDir, `run-context-${runId}.json`),
    JSON.stringify({
      version: 1,
      runId,
      repo: "comzzy/gitlab",
      workDir,
      createdAt: new Date().toISOString(),
      resumedFromCheckpoint: false,
      skippedCompletedSteps: [],
      idempotentReplays: [],
      steps,
    }),
    "utf8",
  );
  return stateDir;
}

test("open_pr_and_queue refuses to push or open a PR when the SonarQube gate failed", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-sonar-gate-"));
  const runId = "test-sonar-blocked";
  try {
    const stateDir = seedRun(workDir, runId, {
      step: "verify_and_gate",
      sonar: { status: "error", passed: false, reason: "Quality gate status is ERROR", conditions: [] },
    });
    const built = buildBriefKeeperWorkflow({ repo: "comzzy/gitlab", workDir, runId });
    const toolMap = new Map(built.tools.map((t) => [t.name, t]));

    // The sandbox has no git remote, so any push attempt would throw instead of returning.
    const out = await toolMap.get("open_pr_and_queue").execute({}, {});
    assert.equal(out.blocked, true);
    assert.equal(out.status, "blocked_by_sonar");
    assert.ok(out.reason.includes("Quality gate status is ERROR"));
    assert.equal(out.prUrl, undefined);
    assert.equal(out.approvalStatus, "needs_human");

    const inbox = JSON.parse(fs.readFileSync(path.join(stateDir, "approval-inbox.json"), "utf8"));
    assert.equal(inbox.items.length, 1);
    assert.equal(inbox.items[0].kind, "needs_human");
    assert.equal(inbox.items[0].status, "needs_human");
    assert.equal(inbox.items[0].id, out.approvalId);

    assert.equal(fs.existsSync(path.join(stateDir, "idempotency-journal.json")), false);

    const again = await toolMap.get("open_pr_and_queue").execute({}, {});
    assert.equal(again.status, "blocked_by_sonar");
    const inboxAgain = JSON.parse(fs.readFileSync(path.join(stateDir, "approval-inbox.json"), "utf8"));
    assert.equal(inboxAgain.items.length, 1);

    const ctx = JSON.parse(fs.readFileSync(path.join(stateDir, `run-context-${runId}.json`), "utf8"));
    assert.equal(ctx.steps.open_pr_and_queue.status, "blocked_by_sonar");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("verify_and_gate reads the SonarQube quality gate and the open issues", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-sonar-verify-"));
  const runId = "test-sonar-verify";
  const savedKey = process.env.SONAR_PROJECT_KEY;
  const savedFetch = globalThis.fetch;
  try {
    delete process.env.SONAR_PROJECT_KEY;
    const stateDir = seedRun(workDir, runId);
    const repoDir = path.join(workDir, "sandboxes", "comzzy-gitlab");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "AGENTS.md"), "# Demo\n", "utf8");
    const built = buildBriefKeeperWorkflow({ repo: "comzzy/gitlab", workDir, runId });
    const toolMap = new Map(built.tools.map((t) => [t.name, t]));

    const unconfigured = await toolMap.get("verify_and_gate").execute({}, {});
    assert.equal(unconfigured.sonar.status, "not_configured");
    assert.equal(unconfigured.sonarIssues.status, "not_configured");

    process.env.SONAR_PROJECT_KEY = "comzzy_brief-keeper";
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      if (String(url).includes("/api/issues/search")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ total: 1, issues: [{ key: "AX9", rule: "javascript:S8786", severity: "MAJOR", message: "smell" }] }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ projectStatus: { status: "ERROR", conditions: [] } }) };
    };
    const configured = await toolMap.get("verify_and_gate").execute({}, {});
    assert.equal(configured.sonar.status, "error");
    assert.equal(configured.sonar.passed, false);
    assert.equal(configured.sonarIssues.status, "ok");
    assert.equal(configured.sonarIssues.total, 1);
    assert.equal(configured.sonarIssues.issues[0].rule, "javascript:S8786");
    assert.ok(urls.some((u) => u.includes("/api/qualitygates/project_status")));
    assert.ok(urls.some((u) => u.includes("/api/issues/search")));

    const ctx = JSON.parse(fs.readFileSync(path.join(stateDir, `run-context-${runId}.json`), "utf8"));
    assert.equal(ctx.steps.verify_and_gate.sonarIssues.total, 1);
    assert.equal(ctx.steps.verify_and_gate.sonar.passed, false);
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.SONAR_PROJECT_KEY;
    else process.env.SONAR_PROJECT_KEY = savedKey;
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
