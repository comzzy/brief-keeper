import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  renderMorningReportMarkdown,
  renderMorningReportHtml,
  writeMorningReports,
} from "../src/report.mjs";

const sampleResult = {
  repo: "comzzy/gitlab",
  runId: "bk-test-001",
  status: "succeeded",
  startedAt: "2026-12-22T08:00:00.000Z",
  finishedAt: "2026-12-22T08:02:15.000Z",
  durationMs: 135000,
  model: { provider: "fortytwo", model: "qwen/qwen4-35b-a3b" },
  fix: {
    skipped: false,
    branch: "brief-keeper/fix-1234",
    prUrl: "https://github.com/comzzy/gitlab/pull/1",
    modifiedFiles: ["AGENTS.md"],
    instructionFilesOnly: true,
  },
  sonar: {
    status: "not_configured",
    reason: "SONAR_PROJECT_KEY is not configured",
    conditions: [],
  },
  approval: { status: "awaiting_human_review" },
  commands: [
    { command: "npm test", before: { status: "passed", exitCode: 0 }, after: { status: "passed", exitCode: 0 } },
    { command: "npm run format:check", before: { status: "failed", exitCode: 1 }, after: null },
    { command: "npm run lint", before: null, after: { status: "passed", exitCode: 0 } },
    { command: "npx semantic-release --no-ci", before: { status: "skipped_unsafe", exitCode: null }, after: { status: "skipped_unsafe", exitCode: null } },
  ],
  problems: {
    skippedUnsafe: [{ command: "npx semantic-release --no-ci", reason: "Dangerous command" }],
    needsHuman: [{ message: "Verify engines.node", source: "AGENTS.md" }],
    errors: ["Sample transient error"],
    warnings: ["Sample warning"],
  },
  crashAudit: {
    checkpointsPersisted: 2,
    resumed: true,
    resumedFromRunId: "bk-test-001",
    skippedOnResume: ["start", "scout_check", "review_findings", "tirion_fix"],
    idempotentReplays: ["key-1"],
  },
};

test("renderMorningReportMarkdown and Html include all 5 candid sections", () => {
  const md = renderMorningReportMarkdown(sampleResult);
  assert.match(md, /Executive Summary/);
  assert.match(md, /Verified Fixes & Open PRs/);
  assert.match(md, /Before & After Command Exit Codes/);
  assert.match(md, /What Went Wrong, Skipped & Needs Human Review/);
  assert.match(md, /Crash & Resume Audit/);
  assert.ok(md.includes("https://github.com/comzzy/gitlab/pull/1"));
  assert.ok(md.includes("npx semantic-release --no-ci"));
  assert.ok(md.includes("not_configured"));

  const html = renderMorningReportHtml(sampleResult);
  assert.match(html, /<!doctype html>/i);
  assert.ok(html.includes("comzzy/gitlab"));
  assert.ok(html.includes("bk-test-001"));
  assert.ok(html.includes("skipped_unsafe"));
});

test("renderMorningReport handles skipped fix, sonar error, and non-resumed run", () => {
  const minimal = {
    repo: "comzzy/gitlab",
    runId: "bk-test-002",
    status: "failed",
    fix: { skipped: true, skipReason: "No actionable drift" },
    sonar: {
      status: "error",
      reason: "Coverage below 80%",
      conditions: [{ metricKey: "new_coverage", status: "ERROR", actualValue: "45.0" }],
    },
    commands: [],
    problems: { skippedUnsafe: [], needsHuman: [], errors: [], warnings: [] },
    crashAudit: { checkpointsPersisted: 0, resumed: false, skippedOnResume: [], idempotentReplays: [] },
  };
  const md = renderMorningReportMarkdown(minimal);
  assert.ok(md.includes("No actionable drift"));
  assert.ok(md.includes("new_coverage"));
  const html = renderMorningReportHtml(minimal);
  assert.ok(html.includes("bk-test-002"));
});

test("writeMorningReports writes markdown and html files to outputDir", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-report-"));
  try {
    const paths = writeMorningReports(sampleResult, dir);
    assert.ok(fs.existsSync(paths.markdownPath));
    assert.ok(fs.existsSync(paths.htmlPath));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
