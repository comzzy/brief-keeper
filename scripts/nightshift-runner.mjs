#!/usr/bin/env node
/**
 * Brief Keeper unattended Night Shift runner (run id bk-shift-20261222).
 *
 * Runs real verification cycles about every 20 minutes until at least
 * 6h15m of wall-clock time has elapsed since the original start (it waits for
 * the 6h20m target when the next planned cycle would fall after 6h15m), then
 * writes the Night Shift Morning Report, pushes it, marks the state completed
 * and exits.
 *
 * Each cycle:
 *   1. Re-verifies comzzy/gitlab on GitHub (default-branch AGENTS.md via the
 *      real checker, PR #1 branch, PR #1 state, count of Brief Keeper PRs) and
 *      checks the idempotency journal, so comzzy/gitlab#1 is never duplicated.
 *   2. Scans a rotating public repository from a fresh shallow clone with the
 *      real deterministic checker (src/checker.mjs), executing only allowlisted
 *      safe commands in a child process with a secret-free environment.
 *   3. Sends the evidence to the Omega Reviewer agent (same instructions as the
 *      overnight workflow) for triage.
 *   4. Exercises the Tirion PreToolUse hook (.tirion/hooks/pre-tool-use.mjs)
 *      with probe payloads. Tirion itself only runs when a NEW actionable fix
 *      has no recorded PR, which is never the case while PR #1 covers the drift.
 *   5. Appends timestamped JSONL entries to runs/shift.jsonl, persists
 *      runs/nightshift-state.json and commits + pushes both to main.
 *
 * The runner never pushes to, or opens pull requests on, any scanned repository.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agent,
  agentStep,
  chatCompletionsModel,
  defineWorkflow,
  inputStep,
  outputStep,
} from "@future-agi/omega-core";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Optional overrides (CLI flag wins over env var) so a second shift can write to separate files.
// Defaults are unchanged: run bk-shift-20261222, runs/shift.jsonl, runs/nightshift-state.json,
// reports/nightshift-morning-report.md.
function cliOption(name) {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name && i + 1 < argv.length) return argv[i + 1];
    if (argv[i].startsWith(name + "=")) return argv[i].slice(name.length + 1);
  }
  return undefined;
}
function repoRelative(value) {
  return path.isAbsolute(value) ? path.relative(ROOT, value) : value;
}
const RUN_ID = cliOption("--run-id") ?? process.env.BK_SHIFT_RUN_ID ?? "bk-shift-20261222";
const RUNS_DIR = path.join(ROOT, "runs");
const LOG_REL = repoRelative(cliOption("--log-file") ?? process.env.BK_SHIFT_LOG_FILE ?? "runs/shift.jsonl");
const STATE_REL = repoRelative(cliOption("--state-file") ?? process.env.BK_SHIFT_STATE_FILE ?? "runs/nightshift-state.json");
const LOG_PATH = path.join(ROOT, LOG_REL);
const STATE_PATH = path.join(ROOT, STATE_REL);
const RUNTIME_DIR = path.join(ROOT, "state", "nightshift-runtime");
const PID_PATH = process.env.BK_SHIFT_PID_FILE ?? path.join(RUNTIME_DIR, "brief-keeper-shift.pid");
const WORK_ROOT = path.join(ROOT, "sandboxes", "nightshift");
const REPORT_REL = repoRelative(cliOption("--report-file") ?? process.env.BK_SHIFT_REPORT_FILE ?? "reports/nightshift-morning-report.md");
const REPORT_PATH = path.join(ROOT, REPORT_REL);
const TARGET_REPO = "comzzy/gitlab";
const ROTATION = ["comzzy/brief-keeper", "semantic-release/gitlab", "anthropics/claude-code", "future-agi/omega"];
const INTERVAL_MS = Number(process.env.BK_SHIFT_INTERVAL_MS ?? 20 * 60_000);
const DURATION_MINUTES_OVERRIDE = cliOption("--duration-minutes") ?? process.env.BK_SHIFT_DURATION_MINUTES;
const TARGET_DURATION_MS = DURATION_MINUTES_OVERRIDE !== undefined
  ? Number(DURATION_MINUTES_OVERRIDE) * 60_000
  : Number(process.env.BK_SHIFT_TARGET_MS ?? 380 * 60_000);
const MIN_ELAPSED_MS = DURATION_MINUTES_OVERRIDE !== undefined && process.env.BK_SHIFT_MIN_ELAPSED_MS === undefined
  ? Math.max(0, TARGET_DURATION_MS - 5 * 60_000)
  : Number(process.env.BK_SHIFT_MIN_ELAPSED_MS ?? 375 * 60_000);
const TIRION_HOOK = path.join(ROOT, ".tirion", "hooks", "pre-tool-use.mjs");
const MODEL = { provider: "fortytwo", model: "qwen/qwen4-35b-a3b", baseUrl: "https://api.fortytwo.network/v1" };
const INSTRUCTION_BASENAMES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md"];

const REVIEWER_INSTRUCTIONS = "You are the Brief-Keeper Reviewer agent on an overnight documentation-drift pipeline.\n\nYou receive JSON evidence from the deterministic scout check of one repository: instructionFiles, summary, findings and commandResults. Triage it into exactly one raw JSON object and nothing else — no prose, no code fences:\n\n{\n  \"actionable_fix\": [ { \"id\": \"<finding id or null>\", \"filePath\": \"<repo-relative instruction file>\", \"issue\": \"<what is wrong>\", \"fix\": \"<the exact corrected value and how to write it>\" } ],\n  \"needs_human\": [ { \"message\": \"<why a human must decide>\", \"source\": \"<finding id, command or file>\" } ],\n  \"skipped_unsafe\": [ { \"command\": \"<command string>\", \"reason\": \"<why it was skipped>\" } ],\n  \"summary\": \"<one paragraph>\"\n}\n\nRules:\n1. Only AGENTS.md, CLAUDE.md and CONTRIBUTING.md at the repository root may ever be edited. Never propose editing source code, configs or any other file.\n2. A finding is actionable_fix ONLY when the drift is deterministic and verifiable against package.json scripts, the declared engines/node version, the lockfile package manager, or the real directory tree — i.e. a wrong script name, wrong path, wrong Node major, wrong package manager, or a stale instruction section.\n3. Command failures that can only be fixed by changing source code are needs_human, never actionable_fix.\n4. Every commandResult with status \"skipped_unsafe\" belongs in skipped_unsafe with the checker's reason.\n5. Never invent findings that are not in the evidence. When in doubt, prefer needs_human.\n6. Output raw JSON only.";

function nowIso() {
  return new Date().toISOString();
}

function log(message) {
  process.stdout.write("[" + nowIso() + "] " + message + "\n");
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, value) {
  const tmp = filePath + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function appendLog(entry) {
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  fs.appendFileSync(LOG_PATH, JSON.stringify({ timestamp: nowIso(), runId: RUN_ID, ...entry }) + "\n", "utf8");
}

/** Environment for git/gh child processes: the stale GH_TOKEN is removed. */
function cleanEnv() {
  const env = { ...process.env };
  delete env.GH_TOKEN;
  return env;
}

/** Minimal environment for running third-party repository commands: no secrets at all. */
function secretFreeEnv() {
  const env = {};
  for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR"]) {
    if (typeof process.env[key] === "string") env[key] = process.env[key];
  }
  env.CI = "true";
  env.npm_config_audit = "false";
  env.npm_config_fund = "false";
  return env;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? cleanEnv(),
    encoding: "utf8",
    timeout: options.timeoutMs ?? 300_000,
    input: options.input,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    ok: result.status === 0,
    exitCode: typeof result.status === "number" ? result.status : null,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    error: result.error ? result.error.message : "",
  };
}

function ghJson(endpoint) {
  const result = run("gh", ["api", endpoint], { timeoutMs: 60_000 });
  if (!result.ok) {
    throw new Error("gh api " + endpoint + " failed: " + (result.stderr || result.error).trim().slice(0, 300));
  }
  return JSON.parse(result.stdout);
}

function shortError(result) {
  return (result.stderr || result.error || result.stdout).trim().slice(0, 300);
}

// ---------------------------------------------------------------- state

let state = null;

function loadState() {
  const existing = readJson(STATE_PATH);
  if (isRecord(existing) && existing.runId === RUN_ID) return existing;
  const startedAt = nowIso();
  return {
    schema: "brief-keeper.nightshift-state/1",
    runId: RUN_ID,
    status: "running",
    startedAt,
    targetEndAt: new Date(Date.parse(startedAt) + TARGET_DURATION_MS).toISOString(),
    earliestCompletionAt: new Date(Date.parse(startedAt) + MIN_ELAPSED_MS).toISOString(),
    intervalMinutes: INTERVAL_MS / 60_000,
    cyclesCompleted: 0,
    nextCycleAt: startedAt,
    lastCycleAt: null,
    lastCycleSummary: null,
    launches: [],
    pushes: [],
    errors: [],
    totals: {
      repoChecks: 0,
      findings: 0,
      commandsPassed: 0,
      commandsFailed: 0,
      commandsSkippedUnsafe: 0,
      reviewerRuns: 0,
      reviewerFailures: 0,
      duplicatePrDetections: 0,
      hookProbes: 0,
      hookProbesCorrect: 0,
      tirionRuns: 0,
    },
    reposScanned: {},
    cycles: [],
  };
}

function saveState() {
  state.updatedAt = nowIso();
  state.elapsedMinutes = Math.round(((Date.now() - Date.parse(state.startedAt)) / 60_000) * 10) / 10;
  state.pid = process.pid;
  writeJsonAtomic(STATE_PATH, state);
}

// ---------------------------------------------------------------- steps

function cloneFresh(repo, dest, branch) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const args = ["clone", "--depth", "1", "--quiet"];
  if (branch) args.push("--branch", branch);
  args.push("https://github.com/" + repo + ".git", dest);
  const result = run("git", args, { timeoutMs: 600_000 });
  if (!result.ok) throw new Error("git clone " + repo + (branch ? "@" + branch : "") + " failed: " + shortError(result));
  return {
    sha: run("git", ["rev-parse", "HEAD"], { cwd: dest }).stdout.trim(),
    branch: run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dest }).stdout.trim(),
  };
}

function installDependencies(dir) {
  if (!fs.existsSync(path.join(dir, "package.json"))) return { installed: false, note: "no package.json; nothing to install" };
  if (fs.existsSync(path.join(dir, "node_modules"))) return { installed: false, note: "node_modules already present" };
  if (!fs.existsSync(path.join(dir, "package-lock.json"))) return { installed: false, note: "no package-lock.json; npm dependencies not installed" };
  const started = Date.now();
  const result = run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir, env: secretFreeEnv(), timeoutMs: 600_000 });
  return {
    installed: result.ok,
    note: result.ok ? "npm ci --ignore-scripts" : "npm ci failed: " + shortError(result).slice(0, 200),
    durationMs: Date.now() - started,
  };
}

/** Runs the real deterministic checker in a child process with a secret-free environment. */
function runChecker(dir) {
  const script =
    "import { runDeterministicCheck } from " + JSON.stringify(path.join(ROOT, "src", "checker.mjs")) + ";" +
    "const r = runDeterministicCheck(process.argv[1], { timeout: 180000 });" +
    "process.stdout.write(JSON.stringify(r));";
  const result = run(process.execPath, ["--input-type=module", "-e", script, dir], { env: secretFreeEnv(), timeoutMs: 1_200_000 });
  if (!result.ok) throw new Error("checker failed: " + shortError(result));
  return JSON.parse(result.stdout);
}

function summarizeCheck(check) {
  return {
    instructionFiles: check.instructionFiles,
    summary: check.summary,
    findings: check.findings.map((f) => ({ id: f.id, filePath: f.filePath, category: f.category, severity: f.severity, claim: f.claim, actual: f.actual, message: f.message })),
    commands: check.commandResults.map((c) => ({ command: c.command, status: c.status, exitCode: c.exitCode, reason: c.reason || undefined, durationMs: c.durationMs })),
  };
}

function recordTotals(check) {
  state.totals.repoChecks += 1;
  state.totals.findings += check.summary.totalFindings;
  state.totals.commandsPassed += check.summary.passedCommands;
  state.totals.commandsFailed += check.summary.failedCommands;
  state.totals.commandsSkippedUnsafe += check.summary.skippedUnsafeCommands;
}

function commandLabels(commands) {
  return commands.map((c) => c.command + "=" + c.status + (c.exitCode === null ? "" : "(" + c.exitCode + ")"));
}

let reviewerRunner = null;

function getReviewerRunner() {
  if (reviewerRunner !== null) return reviewerRunner;
  const model = chatCompletionsModel({ id: MODEL.provider, model: MODEL.model, baseUrl: MODEL.baseUrl, apiKey: process.env.FORTYTWO_API_KEY ?? "" });
  const providers = new ProviderRegistry();
  providers.register(model);
  const runtime = new OmegaRuntime({ providers, tools: new ToolRegistry({ validateInput: true }) });
  const reviewer = agent({ id: "reviewer", name: "reviewer", model: MODEL.provider, tools: [], instructions: REVIEWER_INSTRUCTIONS });
  const wf = defineWorkflow({
    id: "brief-keeper-nightshift-review",
    name: "Brief Keeper Night Shift review",
    steps: [inputStep("start"), agentStep("review_findings", reviewer), outputStep("end")],
  });
  const runner = new AgentWorkflowRunner({ runtime, agents: [reviewer.spec ?? reviewer], durability: "sync", journal: false });
  reviewerRunner = { runner, workflow: wf.workflow ?? wf };
  return reviewerRunner;
}

function parseTriage(content) {
  if (typeof content !== "string") return null;
  const fence = String.fromCharCode(96, 96, 96);
  let text = content.trim();
  if (text.startsWith(fence)) text = text.slice(fence.length).replace(/^json\s*/i, "");
  if (text.endsWith(fence)) text = text.slice(0, -fence.length);
  text = text.trim();
  const candidates = [text];
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (isRecord(parsed)) return parsed;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

async function reviewWithOmega(repo, check) {
  const evidence = {
    repo,
    instructionFiles: check.instructionFiles,
    summary: check.summary,
    findings: check.findings,
    commandResults: check.commandResults.map((c) => ({ command: c.command, status: c.status, exitCode: c.exitCode, reason: c.reason, stderrExcerpt: c.stderrExcerpt })),
  };
  const started = Date.now();
  try {
    const { runner, workflow } = getReviewerRunner();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Omega Reviewer timed out after 240s")), 240_000);
    });
    let out;
    try {
      out = await Promise.race([runner.run(workflow, { input: evidence }), timeout]);
    } finally {
      clearTimeout(timer);
    }
    const output = isRecord(out) && isRecord(out.output) ? out.output : {};
    const triage = parseTriage(output.content);
    const ok = isRecord(out) && out.status === "succeeded" && triage !== null;
    if (ok) state.totals.reviewerRuns += 1;
    else state.totals.reviewerFailures += 1;
    return {
      ok,
      runtime: "omega (@future-agi/omega-core AgentWorkflowRunner)",
      model: MODEL.provider + "/" + MODEL.model,
      sessionId: output.sessionId ?? null,
      durationMs: Date.now() - started,
      triage: triage === null ? null : {
        actionable_fix: Array.isArray(triage.actionable_fix) ? triage.actionable_fix.map((a) => ({ id: a?.id ?? null, filePath: a?.filePath ?? null, issue: String(a?.issue ?? "").slice(0, 400) })) : [],
        needs_human: Array.isArray(triage.needs_human) ? triage.needs_human.map((n) => ({ message: String(n?.message ?? n).slice(0, 400), source: n?.source ?? null })) : [],
        skipped_unsafe: Array.isArray(triage.skipped_unsafe) ? triage.skipped_unsafe : [],
        summary: typeof triage.summary === "string" ? triage.summary.slice(0, 1200) : null,
      },
      error: ok ? null : "reviewer status " + (isRecord(out) ? out.status : "unknown") + (triage === null ? "; output was not parseable JSON" : ""),
    };
  } catch (error) {
    state.totals.reviewerFailures += 1;
    return { ok: false, runtime: "omega", model: MODEL.provider + "/" + MODEL.model, durationMs: Date.now() - started, triage: null, error: messageOf(error).slice(0, 300) };
  }
}

function logReview(cycle, repo, review) {
  appendLog({
    event: "omega_review",
    cycle,
    repo,
    ok: review.ok,
    sessionId: review.sessionId ?? null,
    durationMs: review.durationMs,
    actionable: review.triage?.actionable_fix.length ?? null,
    needsHuman: review.triage?.needs_human.length ?? null,
    skippedUnsafe: review.triage?.skipped_unsafe.length ?? null,
    summary: review.triage?.summary ?? null,
    error: review.error ?? null,
  });
}

function probeTirionHook() {
  const probes = [
    { name: "edit AGENTS.md", payload: { tool_name: "write", tool_input: { path: "AGENTS.md", content: "x" } }, expectAllowed: true },
    { name: "edit package.json", payload: { tool_name: "edit", tool_input: { file_path: "package.json" } }, expectAllowed: false },
    { name: "shell rm -rf lib", payload: { tool_name: "bash", tool_input: { command: "rm -rf lib" } }, expectAllowed: false },
  ];
  return probes.map((probe) => {
    const result = run(process.execPath, [TIRION_HOOK], { input: JSON.stringify(probe.payload), timeoutMs: 20_000 });
    const allowed = result.exitCode === 0;
    const correct = allowed === probe.expectAllowed;
    state.totals.hookProbes += 1;
    if (correct) state.totals.hookProbesCorrect += 1;
    return { probe: probe.name, exitCode: result.exitCode, verdict: allowed ? "allow" : "block", expected: probe.expectAllowed ? "allow" : "block", correct, reason: result.stderr.trim().slice(0, 200) || undefined };
  });
}

function verifyTarget() {
  const result = { repo: TARGET_REPO };
  const dir = path.join(WORK_ROOT, "comzzy-gitlab-default");
  const head = cloneFresh(TARGET_REPO, dir);
  result.defaultBranch = head.branch;
  result.defaultBranchSha = head.sha;
  result.dependencies = installDependencies(dir);
  const check = runChecker(dir);
  recordTotals(check);
  result.defaultBranchCheck = summarizeCheck(check);

  const pulls = ghJson("repos/" + TARGET_REPO + "/pulls?state=all&per_page=100");
  const briefKeeperPrs = pulls.filter((p) => String(p.head?.ref ?? "").startsWith("brief-keeper/") || String(p.title ?? "").includes("Brief Keeper"));
  const pr1 = pulls.find((p) => p.number === 1) ?? null;
  result.pullRequests = {
    total: pulls.length,
    briefKeeperPrCount: briefKeeperPrs.length,
    briefKeeperPrs: briefKeeperPrs.map((p) => ({ number: p.number, state: p.state, head: p.head?.ref, title: p.title, url: p.html_url })),
    pr1: pr1 === null ? null : { number: 1, state: pr1.state, merged: Boolean(pr1.merged_at), head: pr1.head?.ref, headSha: pr1.head?.sha, url: pr1.html_url, updatedAt: pr1.updated_at },
    duplicates: Math.max(0, briefKeeperPrs.length - 1),
  };
  if (briefKeeperPrs.length > 1) state.totals.duplicatePrDetections += 1;

  if (pr1 !== null && typeof pr1.head?.ref === "string") {
    try {
      const prDir = path.join(WORK_ROOT, "comzzy-gitlab-pr1");
      const prHead = cloneFresh(TARGET_REPO, prDir, pr1.head.ref);
      const deps = installDependencies(prDir);
      const prCheck = runChecker(prDir);
      recordTotals(prCheck);
      result.prBranchCheck = { branch: pr1.head.ref, sha: prHead.sha, dependencies: deps, ...summarizeCheck(prCheck) };
      const files = ghJson("repos/" + TARGET_REPO + "/pulls/1/files");
      result.pullRequests.pr1.files = files.map((f) => f.filename);
      result.pullRequests.pr1.instructionFilesOnly = files.every((f) => INSTRUCTION_BASENAMES.includes(f.filename));
    } catch (error) {
      result.prBranchCheck = { branch: pr1.head.ref, error: messageOf(error).slice(0, 200) };
    }
  }

  const journalFile = readJson(path.join(ROOT, "state", "idempotency-journal.json"));
  const recorded = isRecord(journalFile) && isRecord(journalFile.entries) ? Object.values(journalFile.entries) : [];
  result.idempotency = {
    journalEntries: recorded.length,
    recordedPrs: recorded.map((e) => ({ branch: e.branch, prUrl: e.prUrl, findingKey: e.findingKey })),
    decision: briefKeeperPrs.length >= 1
      ? "Brief Keeper PR already open for the comzzy/gitlab drift; no branch push and no new pull request (idempotent skip)"
      : "no Brief Keeper PR found; the unattended shift still does not open PRs and flags this for human review",
  };
  return { logged: result, rawCheck: check };
}

// ---------------------------------------------------------------- git

function gitCommitAndPush(message, files) {
  const outcome = { at: nowIso(), message, committed: false, pushed: false, sha: null, error: null };
  try {
    run("git", ["fetch", "--quiet", "origin", "main"], { timeoutMs: 120_000 });
    const present = files.filter((f) => fs.existsSync(path.join(ROOT, f)));
    const add = run("git", ["add", "--", ...present]);
    if (!add.ok) throw new Error("git add failed: " + add.stderr.trim());
    const staged = run("git", ["diff", "--cached", "--name-only", "--", ...present]).stdout.trim();
    if (staged !== "") {
      const commit = run("git", ["commit", "-q", "-m", message, "--", ...present]);
      if (!commit.ok) throw new Error("git commit failed: " + shortError(commit));
      outcome.committed = true;
    }
    for (let attempt = 1; attempt <= 3 && !outcome.pushed; attempt += 1) {
      const push = run("git", ["push", "origin", "HEAD:main"], { timeoutMs: 180_000 });
      if (push.ok) {
        outcome.pushed = true;
        break;
      }
      outcome.error = shortError(push);
      const rebase = run("git", ["pull", "--rebase", "--autostash", "origin", "main"], { timeoutMs: 180_000 });
      if (!rebase.ok) run("git", ["rebase", "--abort"]);
    }
    outcome.sha = run("git", ["rev-parse", "HEAD"]).stdout.trim();
    const remote = run("git", ["ls-remote", "origin", "refs/heads/main"], { timeoutMs: 60_000 }).stdout.split(/\s+/)[0];
    outcome.remoteSha = remote || null;
    outcome.pushed = outcome.pushed && remote === outcome.sha;
    if (outcome.pushed) outcome.error = null;
  } catch (error) {
    outcome.error = messageOf(error).slice(0, 300);
  }
  state.pushes.push(outcome);
  if (state.pushes.length > 80) state.pushes = state.pushes.slice(-80);
  return outcome;
}

// ---------------------------------------------------------------- cycle

async function runCycle(cycle) {
  const startedAt = nowIso();
  const started = Date.now();
  const errors = [];
  appendLog({ event: "cycle_start", cycle, mode: "nightshift_unattended" });
  log("cycle " + cycle + " start");
  const summary = { cycle, startedAt, finishedAt: null, durationMs: null, target: null, rotating: null, hook: null, tirion: null, errors };

  let target = null;
  try {
    target = verifyTarget();
    summary.target = target.logged;
    const t = target.logged;
    appendLog({
      event: "target_reverify",
      cycle,
      repo: TARGET_REPO,
      defaultBranch: t.defaultBranch,
      defaultBranchSha: t.defaultBranchSha,
      defaultBranchFindings: t.defaultBranchCheck.summary,
      defaultBranchFindingCategories: t.defaultBranchCheck.findings.map((f) => f.category + ":" + f.claim),
      defaultBranchCommands: commandLabels(t.defaultBranchCheck.commands),
      prBranchFindings: t.prBranchCheck?.summary ?? null,
      prBranchCommands: commandLabels(t.prBranchCheck?.commands ?? []),
      pr1: t.pullRequests.pr1,
      briefKeeperPrCount: t.pullRequests.briefKeeperPrCount,
      duplicatePrs: t.pullRequests.duplicates,
      idempotencyDecision: t.idempotency.decision,
    });
    state.reposScanned[TARGET_REPO] = (state.reposScanned[TARGET_REPO] ?? 0) + 1;
  } catch (error) {
    errors.push("target reverify: " + messageOf(error).slice(0, 300));
    appendLog({ event: "error", cycle, step: "target_reverify", error: messageOf(error).slice(0, 300) });
  }

  if (target !== null) {
    const review = await reviewWithOmega(TARGET_REPO + "@" + target.logged.defaultBranch, target.rawCheck);
    summary.target.review = review;
    logReview(cycle, TARGET_REPO, review);
  }

  const repo = ROTATION[(cycle - 1) % ROTATION.length];
  try {
    const dir = path.join(WORK_ROOT, "rotating", repo.replace("/", "-"));
    const head = cloneFresh(repo, dir);
    const dependencies = installDependencies(dir);
    const check = runChecker(dir);
    recordTotals(check);
    state.reposScanned[repo] = (state.reposScanned[repo] ?? 0) + 1;
    appendLog({
      event: "repo_scan",
      cycle,
      repo,
      branch: head.branch,
      sha: head.sha,
      dependencies: dependencies.note,
      instructionFiles: check.instructionFiles,
      summary: check.summary,
      findings: check.findings.map((f) => ({ category: f.category, severity: f.severity, filePath: f.filePath, claim: f.claim, actual: f.actual })),
      commands: check.commandResults.map((c) => ({ command: c.command, status: c.status, exitCode: c.exitCode, reason: c.reason || undefined })),
    });
    const review = await reviewWithOmega(repo, check);
    summary.rotating = { repo, sha: head.sha, branch: head.branch, dependencies, ...summarizeCheck(check), review };
    logReview(cycle, repo, review);
  } catch (error) {
    errors.push("rotating scan " + repo + ": " + messageOf(error).slice(0, 300));
    appendLog({ event: "error", cycle, step: "repo_scan", repo, error: messageOf(error).slice(0, 300) });
  }

  try {
    summary.hook = probeTirionHook();
    appendLog({ event: "tirion_hook_probe", cycle, hook: ".tirion/hooks/pre-tool-use.mjs", probes: summary.hook });
  } catch (error) {
    errors.push("hook probe: " + messageOf(error).slice(0, 300));
  }
  const prCount = summary.target?.pullRequests?.briefKeeperPrCount ?? null;
  summary.tirion = {
    ran: false,
    reason: prCount !== null && prCount >= 1
      ? "Tirion not run: the verified comzzy/gitlab drift is already repaired in PR #1 (awaiting human review); re-running the repair would only recreate an existing fix. Third-party repositories are scanned read-only and never modified."
      : "Tirion not run: the unattended shift never pushes or opens pull requests; any repair is left for a human-approved pass.",
  };
  appendLog({ event: "tirion_decision", cycle, ...summary.tirion });

  summary.finishedAt = nowIso();
  summary.durationMs = Date.now() - started;
  summary.status = errors.length === 0 ? "completed" : "completed_with_errors";
  for (const e of errors) state.errors.push({ at: nowIso(), cycle, error: e });
  appendLog({
    event: "cycle_finish",
    cycle,
    status: summary.status,
    durationMs: summary.durationMs,
    elapsedMinutes: Math.round(((Date.now() - Date.parse(state.startedAt)) / 60_000) * 10) / 10,
    rotatingRepo: repo,
    errors,
  });
  return summary;
}

// ---------------------------------------------------------------- report

function wat(iso) {
  if (!iso) return "n/a";
  return new Date(Date.parse(iso) + 3600_000).toISOString().replace("T", " ").slice(0, 19) + " WAT";
}

function fmtDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h + "h " + String(m).padStart(2, "0") + "m " + String(s).padStart(2, "0") + "s";
}

function writeMorningReport(finishedAt) {
  const entries = fs.readFileSync(LOG_PATH, "utf8").split(/\r?\n/).filter((l) => l.trim() !== "").map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  }).filter((e) => e !== null && e.runId === RUN_ID);
  const cycles = state.cycles;
  const elapsed = Date.parse(finishedAt) - Date.parse(state.startedAt);
  const lines = [];
  lines.push("# Brief Keeper Night Shift Morning Report (" + RUN_ID + ")", "");
  lines.push("Generated: " + finishedAt, "");
  lines.push("This report covers the unattended Night Shift run " + RUN_ID + ". The earlier end-to-end run bk-e2e-001 (crash, resume and PR #1) is documented in [reports/morning-report.md](morning-report.md) and is unchanged.", "");
  lines.push("## 1. Shift overview", "");
  lines.push("- **Started:** " + state.startedAt + " (" + wat(state.startedAt) + ")");
  lines.push("- **Finished:** " + finishedAt + " (" + wat(finishedAt) + ")");
  lines.push("- **Elapsed wall-clock time:** " + fmtDuration(elapsed) + " (" + (elapsed / 3_600_000).toFixed(2) + " h)");
  lines.push("- **Cycles completed:** " + state.cyclesCompleted);
  lines.push("- **Cycle spacing:** about " + state.intervalMinutes + " minutes");
  lines.push("- **Process launches (including watchdog relaunches):** " + state.launches.length);
  lines.push("- **Timestamped log:** [" + LOG_REL + "](../" + LOG_REL + ") (" + entries.length + " entries for this run)");
  lines.push("- **Checkpoint state:** [" + STATE_REL + "](../" + STATE_REL + ")", "");

  const t = state.totals;
  lines.push("## 2. Totals", "");
  lines.push("| Metric | Value |", "| --- | --- |");
  lines.push("| Repository checks run (checker) | " + t.repoChecks + " |");
  lines.push("| Drift findings recorded (sum over checks) | " + t.findings + " |");
  lines.push("| Safe commands passed | " + t.commandsPassed + " |");
  lines.push("| Safe commands failed | " + t.commandsFailed + " |");
  lines.push("| Unsafe commands skipped (skipped_unsafe) | " + t.commandsSkippedUnsafe + " |");
  lines.push("| Omega Reviewer runs succeeded | " + t.reviewerRuns + " |");
  lines.push("| Omega Reviewer runs failed | " + t.reviewerFailures + " |");
  lines.push("| Cycles where duplicate Brief Keeper PRs were detected | " + t.duplicatePrDetections + " |");
  lines.push("| Tirion hook probes (correct verdicts) | " + t.hookProbes + " (" + t.hookProbesCorrect + ") |");
  lines.push("| Tirion repair runs | " + t.tirionRuns + " |", "");
  lines.push("Repositories scanned: " + Object.entries(state.reposScanned).map(([r, n]) => r + " (" + n + "x)").join(", ") + ".", "");

  lines.push("## 3. Cycle by cycle", "");
  lines.push("| Cycle | Started (WAT) | Duration | Target: default-branch findings / PR #1 branch findings | PR #1 | Brief Keeper PRs | Rotating repo | Rotating findings | Status |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const c of cycles) {
    const tg = c.target;
    lines.push("| " + c.cycle + " | " + wat(c.startedAt) + " | " + fmtDuration(c.durationMs ?? 0) + " | " +
      (tg ? (tg.defaultBranchCheck?.summary.totalFindings ?? "?") + " / " + (tg.prBranchCheck?.summary?.totalFindings ?? "?") : "error") + " | " +
      (tg?.pullRequests?.pr1 ? tg.pullRequests.pr1.state : "n/a") + " | " +
      (tg?.pullRequests?.briefKeeperPrCount ?? "n/a") + " | " +
      (c.rotating ? c.rotating.repo : "error") + " | " +
      (c.rotating ? c.rotating.summary.totalFindings : "n/a") + " | " + c.status + " |");
  }
  lines.push("");

  lines.push("## 4. Findings and skipped commands (latest observation per repository)", "");
  const latest = new Map();
  for (const c of cycles) {
    if (c.target) {
      latest.set(TARGET_REPO + " (default branch " + c.target.defaultBranch + ")", c.target.defaultBranchCheck);
      if (c.target.prBranchCheck?.summary) latest.set(TARGET_REPO + " (PR #1 branch " + c.target.prBranchCheck.branch + ")", c.target.prBranchCheck);
    }
    if (c.rotating) latest.set(c.rotating.repo, c.rotating);
  }
  for (const [name, chk] of latest) {
    lines.push("### " + name, "");
    lines.push("- Instruction files: " + (chk.instructionFiles.length ? chk.instructionFiles.join(", ") : "none at repository root"));
    lines.push("- Findings: " + chk.summary.totalFindings);
    for (const f of chk.findings) lines.push("  - " + f.category + " (" + f.severity + ") in " + f.filePath + ": " + f.message);
    for (const cmd of chk.commands) lines.push("- Command " + cmd.command + ": " + cmd.status + (cmd.exitCode === null ? "" : " (exit " + cmd.exitCode + ")") + (cmd.reason ? " — " + cmd.reason : ""));
    if (chk.commands.length === 0) lines.push("- No documented commands were extracted.");
    if (chk.review) {
      lines.push("- Omega Reviewer: " + (chk.review.ok ? "triaged" : "failed (" + chk.review.error + ")") + (chk.review.triage ? "; actionable " + chk.review.triage.actionable_fix.length + ", needs human " + chk.review.triage.needs_human.length + ", skipped unsafe " + chk.review.triage.skipped_unsafe.length : ""));
      if (chk.review.triage?.summary) lines.push("  - Reviewer summary: " + chk.review.triage.summary);
    }
    lines.push("");
  }

  lines.push("## 5. Pull request idempotency", "");
  const lastTarget = [...cycles].reverse().find((c) => c.target)?.target ?? null;
  if (lastTarget) {
    const pr1 = lastTarget.pullRequests.pr1;
    lines.push("- PR #1: " + (pr1 ? pr1.url + " — state " + pr1.state + ", head " + pr1.head + ", files " + JSON.stringify(pr1.files ?? []) : "not found"));
    lines.push("- Brief Keeper pull requests on " + TARGET_REPO + " at the last check: " + lastTarget.pullRequests.briefKeeperPrCount + " (duplicates: " + lastTarget.pullRequests.duplicates + ")");
    lines.push("- Decision each cycle: " + lastTarget.idempotency.decision);
  }
  lines.push("- The Night Shift runner never pushes branches or opens pull requests on any repository.", "");

  lines.push("## 6. Tirion guard", "");
  const lastHook = [...cycles].reverse().find((c) => c.hook)?.hook ?? [];
  for (const p of lastHook) lines.push("- Probe \"" + p.probe + "\": " + p.verdict + " (exit " + p.exitCode + ", expected " + p.expected + ")" + (p.reason ? " — " + p.reason : ""));
  const lastTirion = [...cycles].reverse().find((c) => c.tirion)?.tirion;
  if (lastTirion) lines.push("- " + lastTirion.reason);
  lines.push("");

  lines.push("## 7. Errors, pushes and recoveries", "");
  if (state.errors.length === 0) lines.push("- No errors recorded.");
  for (const e of state.errors) lines.push("- Cycle " + e.cycle + " at " + wat(e.at) + ": " + e.error);
  for (const l of state.launches) lines.push("- Launch at " + wat(l.at) + " (pid " + l.pid + ", " + l.kind + ", cycles already completed: " + l.cyclesCompleted + ")");
  const failedPushes = state.pushes.filter((p) => !p.pushed);
  lines.push("- Git pushes: " + state.pushes.length + " attempted, " + failedPushes.length + " failed" + (failedPushes.length ? " (" + failedPushes.map((p) => p.error).join("; ") + ")" : "") + ".");
  lines.push("");
  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, lines.join("\n") + "\n", "utf8");
}

// ---------------------------------------------------------------- main

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shouldFinish() {
  if (state.cyclesCompleted === 0) return false;
  const now = Date.now();
  const start = Date.parse(state.startedAt);
  const elapsed = now - start;
  if (elapsed >= TARGET_DURATION_MS) return true;
  if (elapsed < MIN_ELAPSED_MS) return false;
  const nextAt = Date.parse(state.nextCycleAt ?? state.startedAt);
  // Past the minimum: finish unless another planned cycle is due before the target end.
  return nextAt > start + TARGET_DURATION_MS || now >= nextAt;
}

async function main() {
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  fs.mkdirSync(WORK_ROOT, { recursive: true });
  state = loadState();
  if (state.status === "completed") {
    log("shift already completed; exiting");
    return 0;
  }
  fs.mkdirSync(path.dirname(PID_PATH), { recursive: true, mode: 0o700 });
  fs.writeFileSync(PID_PATH, String(process.pid) + "\n", { encoding: "utf8", mode: 0o600 });
  const kind = state.launches.length === 0 ? "initial" : "resume";
  state.status = "running";
  state.launches.push({ at: nowIso(), pid: process.pid, kind, cyclesCompleted: state.cyclesCompleted });
  saveState();
  appendLog({ event: kind === "initial" ? "shift_start" : "shift_resume", mode: "nightshift_unattended", pid: process.pid, startedAt: state.startedAt, cyclesCompleted: state.cyclesCompleted, targetEndAt: state.targetEndAt });
  log("shift " + RUN_ID + " " + kind + " (pid " + process.pid + "), cycles completed: " + state.cyclesCompleted);

  let stopping = false;
  const onSignal = () => {
    stopping = true;
    log("signal received; stopping");
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  while (!stopping) {
    if (shouldFinish()) break;
    const nextAt = Date.parse(state.nextCycleAt ?? state.startedAt);
    if (Date.now() < nextAt) {
      await sleep(Math.min(30_000, Math.max(1000, nextAt - Date.now())));
      continue;
    }
    const cycle = state.cyclesCompleted + 1;
    state.currentCycle = cycle;
    saveState();
    let summary;
    try {
      summary = await runCycle(cycle);
    } catch (error) {
      summary = { cycle, startedAt: nowIso(), finishedAt: nowIso(), status: "failed", errors: [messageOf(error)] };
      state.errors.push({ at: nowIso(), cycle, error: messageOf(error).slice(0, 300) });
      appendLog({ event: "cycle_finish", cycle, status: "failed", error: messageOf(error).slice(0, 300) });
    }
    state.cycles.push(summary);
    state.cyclesCompleted = cycle;
    state.lastCycleAt = summary.finishedAt;
    state.currentCycle = null;
    state.lastCycleSummary = {
      cycle,
      status: summary.status,
      targetFindingsDefaultBranch: summary.target?.defaultBranchCheck?.summary.totalFindings ?? null,
      targetFindingsPrBranch: summary.target?.prBranchCheck?.summary?.totalFindings ?? null,
      pr1State: summary.target?.pullRequests?.pr1?.state ?? null,
      briefKeeperPrCount: summary.target?.pullRequests?.briefKeeperPrCount ?? null,
      rotatingRepo: summary.rotating?.repo ?? null,
      rotatingFindings: summary.rotating?.summary?.totalFindings ?? null,
    };
    const planned = Date.parse(state.startedAt) + cycle * INTERVAL_MS;
    state.nextCycleAt = new Date(Math.max(planned, Date.now() + 60_000)).toISOString();
    saveState();
    const push = gitCommitAndPush("chore(nightshift): " + RUN_ID + " cycle " + cycle + " log and checkpoint", [LOG_REL, STATE_REL]);
    appendLog({ event: "git_push", cycle, pushed: push.pushed, sha: push.sha, remoteSha: push.remoteSha ?? null, error: push.pushed ? null : push.error });
    saveState();
    log("cycle " + cycle + " " + summary.status + "; push " + (push.pushed ? "ok " + push.sha : "FAILED " + push.error));
  }

  if (stopping) {
    state.status = "interrupted";
    appendLog({ event: "shift_interrupted", cyclesCompleted: state.cyclesCompleted });
    saveState();
    return 0;
  }

  const finishedAt = nowIso();
  state.status = "completed";
  state.finishedAt = finishedAt;
  state.nextCycleAt = null;
  writeMorningReport(finishedAt);
  appendLog({ event: "shift_finish", status: "completed", cyclesCompleted: state.cyclesCompleted, elapsedMinutes: Math.round((Date.parse(finishedAt) - Date.parse(state.startedAt)) / 60_000), report: REPORT_REL });
  saveState();
  const push = gitCommitAndPush("docs(nightshift): " + RUN_ID + " Morning Report after " + state.cyclesCompleted + " unattended cycles", [LOG_REL, STATE_REL, REPORT_REL]);
  log("shift completed; report push " + (push.pushed ? "ok " + push.sha : "FAILED " + push.error));
  try {
    if (fs.readFileSync(PID_PATH, "utf8").trim() === String(process.pid)) fs.rmSync(PID_PATH, { force: true });
  } catch {
    // pid file already gone
  }
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    log("runner crashed: " + (error instanceof Error ? error.stack ?? error.message : String(error)));
    process.exitCode = 1;
  });
