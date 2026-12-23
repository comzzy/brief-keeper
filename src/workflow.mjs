/**
 * Brief-Keeper overnight pipeline on the Omega workflow runtime.
 *
 * A single run is a linear Omega workflow: scout_check clones or resets the
 * target repository and runs the deterministic instruction-file check, the
 * Reviewer agent triages the findings, tirion_fix repairs the confirmed drift
 * in instruction files only, verify_and_gate re-runs the check and consults
 * the SonarQube quality gate and open issues, open_pr_and_queue pushes and opens an
 * idempotent pull request queued for human approval (refused when the SonarQube gate failed), and morning_report
 * renders the shift report.
 *
 * Crash safety: every tool step persists its full evidence to a shared run
 * context file, the runner checkpoints synchronously after every superstep,
 * and checkpoints are persisted to state/crash-checkpoints/<runId>.json so
 * resumeBriefKeeperRun can continue a crashed run without repeating
 * completed steps or duplicating pull requests.
 *
 * Node.js 22+ ESM.
 */

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agent,
  agentStep,
  chatCompletionsModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import { runDeterministicCheck } from "./checker.mjs";
import { ApprovalInbox, IdempotencyJournal, makeFindingKey } from "./idempotency.mjs";
import { writeMorningReports } from "./report.mjs";
import { checkSonarQualityGate, fetchOpenSonarIssues } from "./sonar.mjs";
import { DEFAULT_ALLOWED_FILES } from "./tirion-guard.mjs";

/** Provider id agents name in `model`, and the default model behind it. */
const PROVIDER_ID = "fortytwo";
const DEFAULT_MODEL = "qwen/qwen4-35b-a3b";
const DEFAULT_BASE_URL = "https://api.fortytwo.network/v1";

/** Default target repository and fixed pipeline identities. */
const DEFAULT_REPO = "comzzy/gitlab";
const FIX_COMMIT_MESSAGE = "docs: repair verified AGENTS.md drift (Brief Keeper)";
const PR_TITLE = "docs: repair verified AGENTS.md drift (Brief Keeper)";

/** Bounded Tirion invocation. */
const TIRION_BIN = "/home/box/.local/bin/tirion";
const TIRION_TIMEOUT_MS = 240_000;
const GIT_TIMEOUT_MS = 120_000;
const CLONE_TIMEOUT_MS = 600_000;
const NPM_TIMEOUT_MS = 600_000;

/** Simulated-crash exit code and run-context file version. */
const CRASH_EXIT_CODE = 137;
const RUN_CONTEXT_VERSION = 1;

/** Canonical step ids, in workflow order. */
const STEP_IDS = Object.freeze({
  scout: "scout_check",
  review: "review_findings",
  fix: "tirion_fix",
  verify: "verify_and_gate",
  pr: "open_pr_and_queue",
  report: "morning_report",
});

/** True when the value is a non-array object. */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns the value as an array, or an empty array. */
function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/** Current time as an ISO-8601 string. */
function nowIso() {
  return new Date().toISOString();
}

/** Truncates text to a readable excerpt for evidence and error messages. */
function truncateText(text, limit = 600) {
  const value = typeof text === "string" ? text.trim() : "";
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

/** Best-effort error message extraction. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Splits captured output into non-empty trimmed lines. */
function splitLines(text) {
  return (typeof text === "string" ? text : "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
}

/** Extracts the first http(s) URL from text, or an empty string. */
function extractUrl(text) {
  const match = /https?:\/\/\S+/.exec(typeof text === "string" ? text : "");
  return match === null ? "" : match[0];
}

/** Generates a run id when the caller did not supply one. */
function generateRunId() {
  return `bk-${Date.now()}-${randomBytes(3).toString("hex")}`;
}

/** Replaces characters that are unsafe in file names with dashes. */
function sanitizeToken(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, "-");
}

/** Child-process environment with GH_TOKEN always stripped. */
function buildCleanEnv() {
  const cleanEnv = { ...process.env };
  delete cleanEnv.GH_TOKEN;
  return cleanEnv;
}

/**
 * Runs one child process without a shell, capturing its outcome.
 *
 * @param {string} command Executable path or name.
 * @param {string[]} args Argument list.
 * @param {{ cwd?: string, timeoutMs?: number, env?: object }} [options] Run options.
 * @returns {object} Outcome record with ok, exitCode, stdout, stderr and timing.
 */
function runProcess(command, args, { cwd, timeoutMs, env } = {}) {
  const startedAt = Date.now();
  const result = spawnSync(command, args, {
    cwd,
    timeout: timeoutMs,
    env: env ?? buildCleanEnv(),
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  const exitCode = typeof result.status === "number" ? result.status : null;
  return {
    command: [command, ...args].join(" "),
    ok: exitCode === 0 && result.error === undefined,
    exitCode,
    signal: typeof result.signal === "string" ? result.signal : null,
    error: result.error === undefined ? "" : result.error.message,
    stdout,
    stderr,
    durationMs: Date.now() - startedAt,
  };
}

/** Runs a child process and throws a descriptive error when it fails. */
function runProcessOrThrow(command, args, options, description) {
  const result = runProcess(command, args, options);
  if (!result.ok) {
    const detail = result.error !== "" ? result.error : truncateText(result.stderr || result.stdout, 400);
    const signal = result.signal === null ? "" : `, signal ${result.signal}`;
    throw new Error(`${description} failed (exit ${String(result.exitCode)}${signal}): ${detail}`);
  }
  return result;
}

/** Writes JSON atomically via a temporary file and rename. */
function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    renameSync(temporaryPath, filePath);
  } catch (error) {
    try {
      rmSync(temporaryPath, { force: true });
    } catch {
      // Best-effort cleanup of the temporary file.
    }
    throw new Error(`Failed to write ${filePath}: ${messageOf(error)}`);
  }
}

/** Reads a JSON file, returning null when it does not exist. */
function readJsonFileOrNull(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** Path of the shared per-run evidence file. */
function runContextPath(workDir, runKey) {
  return join(workDir, "state", `run-context-${sanitizeToken(runKey)}.json`);
}

/** Reads the run context, returning an empty record when absent. */
function readRunContext(workDir, runKey) {
  const parsed = readJsonFileOrNull(runContextPath(workDir, runKey));
  return isRecord(parsed) ? parsed : {};
}

/** Persists the run context. */
function writeRunContext(workDir, runKey, context) {
  writeJsonAtomic(runContextPath(workDir, runKey), context);
  return context;
}

/** Merges one step's structured evidence into the run context. */
function saveStepEvidence(workDir, runKey, stepId, evidence) {
  const context = readRunContext(workDir, runKey);
  const steps = isRecord(context.steps) ? context.steps : {};
  steps[stepId] = evidence;
  return writeRunContext(workDir, runKey, { ...context, runKey, steps });
}

/** Appends one warning line to the run context. */
function addRunWarning(workDir, runKey, warning) {
  const context = readRunContext(workDir, runKey);
  const warnings = asArray(context.warnings).map((item) => String(item));
  warnings.push(String(warning));
  return writeRunContext(workDir, runKey, { ...context, runKey, warnings });
}

/** Appends one string to a named list in the run context (e.g. idempotentReplays). */
function addRunContextList(workDir, runKey, listKey, item) {
  const context = readRunContext(workDir, runKey);
  const list = asArray(context[listKey]).map((entry) => String(entry));
  list.push(String(item));
  return writeRunContext(workDir, runKey, { ...context, runKey, [listKey]: list });
}

/** Counts the crash-checkpoint files persisted for this work directory. */
function countCheckpointFiles(workDir) {
  try {
    return readdirSync(join(workDir, "state", "crash-checkpoints")).filter((name) => name.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

/** Path of a crash-checkpoint file for a run id. */
function checkpointPath(workDir, runId) {
  return join(workDir, "state", "crash-checkpoints", `${sanitizeToken(runId)}.json`);
}

/**
 * Node outputs captured in a checkpoint.
 *
 * Honors a direct `nodeOutputs` map when present and otherwise reads the
 * serialized `state.nodes` map the runtime persists.
 */
function checkpointNodeOutputs(checkpoint) {
  if (isRecord(checkpoint.nodeOutputs)) {
    return checkpoint.nodeOutputs;
  }
  const nodes = isRecord(checkpoint.state) ? checkpoint.state.nodes : undefined;
  return isRecord(nodes) ? nodes : {};
}

/** Step results stored alongside a persisted checkpoint. */
function checkpointSteps(checkpoint) {
  return asArray(isRecord(checkpoint.state) ? checkpoint.state.steps : undefined);
}

/** Runs git inside a repository directory with the clean environment. */
function gitIn(repoDir, args, timeoutMs = GIT_TIMEOUT_MS) {
  return runProcess("git", args, { cwd: repoDir, timeoutMs });
}

/** Determines the repository's default branch from origin/HEAD or common names. */
function detectDefaultBranch(repoDir) {
  const symbolic = gitIn(repoDir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], 30_000);
  if (symbolic.ok) {
    const ref = symbolic.stdout.trim();
    if (ref.startsWith("origin/")) {
      return ref.slice("origin/".length);
    }
    if (ref !== "") {
      return ref;
    }
  }
  for (const candidate of ["main", "master"]) {
    if (gitIn(repoDir, ["rev-parse", "--verify", `refs/remotes/origin/${candidate}`], 30_000).ok) {
      return candidate;
    }
  }
  throw new Error("Could not determine the default branch of the repository");
}

/**
 * Clones or hard-resets the target repository and returns its checkout facts.
 *
 * @param {{ repo: string, workDir: string }} target Repository and work directory.
 * @returns {{ repoDir: string, repoSlug: string, defaultBranch: string }} Checkout facts.
 */
function ensureRepoCheckout({ repo, workDir }) {
  const repoSlug = repo.replace(/[^A-Za-z0-9._-]+/g, "-");
  const repoDir = join(workDir, "sandboxes", repoSlug);
  if (!existsSync(join(repoDir, ".git"))) {
    mkdirSync(dirname(repoDir), { recursive: true });
    const cloned = runProcess("gh", ["repo", "clone", repo, repoDir], { timeoutMs: CLONE_TIMEOUT_MS });
    if (!cloned.ok) {
      runProcessOrThrow("git", ["clone", `https://github.com/${repo}.git`, repoDir], { timeoutMs: CLONE_TIMEOUT_MS }, `git clone ${repo}`);
    }
  }
  const defaultBranch = detectDefaultBranch(repoDir);
  runProcessOrThrow("git", ["fetch", "origin", "--prune"], { cwd: repoDir, timeoutMs: CLONE_TIMEOUT_MS }, "git fetch origin");
  runProcessOrThrow("git", ["checkout", defaultBranch], { cwd: repoDir }, `git checkout ${defaultBranch}`);
  runProcessOrThrow("git", ["reset", "--hard", `origin/${defaultBranch}`], { cwd: repoDir }, `git reset --hard origin/${defaultBranch}`);
  return { repoDir, repoSlug, defaultBranch };
}

/** Runs npm install when the repository has no node_modules yet. */
function ensureDependencies(repoDir) {
  if (existsSync(join(repoDir, "node_modules"))) {
    return { installed: false };
  }
  runProcessOrThrow("npm", ["install", "--no-audit", "--no-fund"], { cwd: repoDir, timeoutMs: NPM_TIMEOUT_MS }, "npm install");
  return { installed: true };
}

/** Lists tracked files modified or staged in the working tree. */
function listTrackedChanges(repoDir) {
  const result = gitIn(repoDir, ["diff", "--name-only", "HEAD"]);
  return result.ok ? splitLines(result.stdout) : [];
}

/** Lists untracked (not ignored) files in the working tree. */
function listUntrackedFiles(repoDir) {
  const result = gitIn(repoDir, ["ls-files", "--others", "--exclude-standard"]);
  return result.ok ? splitLines(result.stdout) : [];
}

/** Best-effort label for one documented command entry. */
function commandLabelOf(entry) {
  if (typeof entry === "string") {
    return entry;
  }
  if (isRecord(entry)) {
    return String(entry.command ?? entry.name ?? "");
  }
  return "";
}

/** Compact { status, exitCode } view of one command result for the report. */
function compactCommandResult(entry) {
  if (!isRecord(entry)) {
    return null;
  }
  return {
    status: typeof entry.status === "string" ? entry.status : "",
    exitCode: typeof entry.exitCode === "number" ? entry.exitCode : null,
  };
}

/**
 * Merges the scout (before) and verify (after) command results into the
 * per-command comparison the morning report renders.
 */
function buildCommandComparison(scoutCheck, afterCheck) {
  const before = asArray(scoutCheck.commandResults).map((entry) => [commandLabelOf(entry), entry]);
  const after = asArray(afterCheck.commandResults).map((entry) => [commandLabelOf(entry), entry]);
  const beforeByCommand = new Map(before);
  const afterByCommand = new Map(after);
  const commands = [...new Set([...beforeByCommand.keys(), ...afterByCommand.keys()])].filter((command) => command !== "");
  const entries = commands.map((command) => ({
    command,
    before: compactCommandResult(beforeByCommand.get(command)),
    after: compactCommandResult(afterByCommand.get(command)),
  }));
  const failedBefore = asArray(scoutCheck.commandResults).filter((entry) => isRecord(entry) && entry.status === "failed").length;
  const failedAfter = asArray(afterCheck.commandResults).filter((entry) => isRecord(entry) && entry.status === "failed").length;
  const findingsBefore = asArray(scoutCheck.findings).length;
  const findingsAfter = asArray(afterCheck.findings).length;
  return {
    entries,
    failedCommandsBefore: failedBefore,
    failedCommandsAfter: failedAfter,
    findingsBefore,
    findingsAfter,
    findingsDropped: findingsBefore - findingsAfter,
  };
}

/** Attempts a lenient JSON parse of text that may carry fences or prose. */
function tryParseJsonLenient(text) {
  const raw = typeof text === "string" ? text.trim() : "";
  if (raw === "") {
    return undefined;
  }
  const unfenced = raw.replace(/^```[a-zA-Z]*\s*/, "").replace(/```\s*$/, "");
  const candidates = [raw, unfenced];
  const first = unfenced.indexOf("{");
  const last = unfenced.lastIndexOf("}");
  if (first !== -1 && last > first) {
    candidates.push(unfenced.slice(first, last + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (isRecord(parsed)) {
        return parsed;
      }
    } catch {
      // Try the next candidate form.
    }
  }
  return undefined;
}

/**
 * Recursively coerces a tool input (or nested runner wrapper, or fenced
 * string) into the Reviewer's triage record.
 */
function coerceTriageInput(value, depth = 0) {
  if (depth > 6) {
    return undefined;
  }
  if (isRecord(value)) {
    if (Array.isArray(value.actionable_fix) || Array.isArray(value.needs_human) || Array.isArray(value.skipped_unsafe)) {
      return value;
    }
    for (const key of ["input", "output", "text", "content", "message", "result", "value", "response"]) {
      if (key in value) {
        const nested = coerceTriageInput(value[key], depth + 1);
        if (nested !== undefined) {
          return nested;
        }
      }
    }
    return undefined;
  }
  if (typeof value === "string") {
    const parsed = tryParseJsonLenient(value);
    return parsed === undefined ? undefined : coerceTriageInput(parsed, depth + 1);
  }
  return undefined;
}

/** Normalizes a parsed triage record into the three canonical lists. */
function normalizeTriage(record) {
  const items = (key) => asArray(record[key]).filter((item) => isRecord(item) || typeof item === "string");
  return {
    actionable_fix: items("actionable_fix"),
    needs_human: items("needs_human"),
    skipped_unsafe: items("skipped_unsafe"),
    summary: typeof record.summary === "string" ? record.summary : "",
  };
}

/** Fallback triage built from deterministic findings when parsing fails. */
function fallbackTriageFromScout(scoutCheck) {
  const commandResults = asArray(scoutCheck.commandResults);
  return {
    actionable_fix: asArray(scoutCheck.findings).map((finding) => ({
      id: isRecord(finding) ? finding.id ?? null : null,
      filePath: isRecord(finding) ? finding.filePath ?? null : null,
      issue: isRecord(finding) ? finding.message ?? finding.claim ?? "deterministic drift finding" : "deterministic drift finding",
      fix: isRecord(finding) ? finding.suggestedFix ?? "repair the documented claim to match the repository" : "repair the documented claim to match the repository",
    })),
    needs_human: [],
    skipped_unsafe: commandResults
      .filter((entry) => isRecord(entry) && entry.status === "skipped_unsafe")
      .map((entry) => ({
        command: commandLabelOf(entry),
        reason: typeof entry.reason === "string" ? entry.reason : "Command is not in the safe allowlist.",
      })),
    summary: "Fallback triage: the Reviewer agent output could not be parsed, so every deterministic finding was treated as actionable.",
  };
}

/** Instructions for the Reviewer agent that triages scout evidence. */
const REVIEWER_INSTRUCTIONS = `You are the Brief-Keeper Reviewer agent on an overnight documentation-drift pipeline.\n\nYou receive JSON evidence from the deterministic scout check of one repository: instructionFiles, summary, findings and commandResults. Triage it into exactly one raw JSON object and nothing else — no prose, no code fences:\n\n{\n  "actionable_fix": [ { "id": "<finding id or null>", "filePath": "<repo-relative instruction file>", "issue": "<what is wrong>", "fix": "<the exact corrected value and how to write it>" } ],\n  "needs_human": [ { "message": "<why a human must decide>", "source": "<finding id, command or file>" } ],\n  "skipped_unsafe": [ { "command": "<command string>", "reason": "<why it was skipped>" } ],\n  "summary": "<one paragraph>"\n}\n\nRules:\n1. Only AGENTS.md, CLAUDE.md and CONTRIBUTING.md at the repository root may ever be edited. Never propose editing source code, configs or any other file.\n2. A finding is actionable_fix ONLY when the drift is deterministic and verifiable against package.json scripts, the declared engines/node version, the lockfile package manager, or the real directory tree — i.e. a wrong script name, wrong path, wrong Node major, wrong package manager, or a stale instruction section.\n3. Command failures that can only be fixed by changing source code are needs_human, never actionable_fix.\n4. Every commandResult with status "skipped_unsafe" belongs in skipped_unsafe with the checker's reason.\n5. Never invent findings that are not in the evidence. When in doubt, prefer needs_human.\n6. Output raw JSON only.`;

/** Builds the Reviewer agent definition for the workflow. */
function buildReviewerAgent() {
  return agent({
    id: "reviewer",
    name: "reviewer",
    model: PROVIDER_ID,
    tools: [],
    instructions: REVIEWER_INSTRUCTIONS,
  });
}

/** Builds the focused, constraint-heavy Tirion repair prompt. */
function buildFixPrompt({ repo, branch, triage }) {
  const actionable = asArray(triage.actionable_fix);
  const lines = [
    `# Repair verified AGENTS.md drift in ${repo}`,
    "",
    `You are working on branch \`${branch}\` of the repository in the current directory.`,
    "Your ONLY job is to repair documentation drift in the instruction files.",
    "",
    "## Hard constraints",
    `- You may create or modify ONLY these files at the repository root: ${DEFAULT_ALLOWED_FILES.map((name) => `\`${name}\``).join(", ")}.`,
    "- You must NOT touch any other file, not even to format it. Any other modification is a pipeline failure.",
    "- Do not run git commit, git push, or any network command; the pipeline commits and pushes for you.",
    "- Do not delete instruction files; repair them in place.",
    "",
    "## Confirmed drift to repair",
  ];
  for (const [index, item] of actionable.entries()) {
    const record = isRecord(item) ? item : {};
    lines.push(
      `${index + 1}. File: \`${typeof record.filePath === "string" ? record.filePath : "unknown"}\`\n` +
        `   Issue: ${typeof record.issue === "string" ? record.issue : String(item)}\n` +
        `   Fix: ${typeof record.fix === "string" ? record.fix : "repair the claim to match the repository"}`,
    );
  }
  if (actionable.length === 0) {
    lines.push("- none recorded.");
  }
  lines.push(
    "",
    "## Verify against the real repository before writing",
    "- Read package.json and use its EXACT script names and engines field.",
    "- Inspect the actual directory tree and use real paths only.",
    "- Keep every section that is not listed above byte-identical.",
    "",
    "## Done criteria",
    "The instruction files document only commands, paths, Node versions and package managers that actually exist in this repository.",
  );
  return `${lines.join("\n")}\n`;
}

/** Reverts violations of the instruction-file allowlist after a Tirion run. */
function revertViolations(repoDir, violations, baselineTracked) {
  const baselineTrackedSet = new Set(baselineTracked);
  const reverted = [];
  for (const file of violations) {
    const absolute = resolve(repoDir, file);
    if (!absolute.startsWith(`${resolve(repoDir)}${sep}`)) {
      continue;
    }
    const isTracked = baselineTrackedSet.has(file) || gitIn(repoDir, ["ls-files", "--error-unmatch", "--", file]).ok;
    if (isTracked) {
      gitIn(repoDir, ["restore", "--staged", "--worktree", "--", file]);
    } else {
      rmSync(absolute, { force: true });
    }
    reverted.push(file);
  }
  return reverted;
}

/** Creates the scout_check tool: checkout, dependencies, deterministic check. */
function createScoutTool(resolved) {
  return tool({
    name: STEP_IDS.scout,
    description: "Clones or hard-resets the target repository, installs dependencies when missing, and runs the deterministic instruction-file check.",
    inputSchema: { type: "object", additionalProperties: true },
    async execute() {
      const checkout = ensureRepoCheckout({ repo: resolved.repo, workDir: resolved.workDir });
      const dependencies = ensureDependencies(checkout.repoDir);
      const before = runDeterministicCheck(checkout.repoDir);
      const evidence = {
        step: STEP_IDS.scout,
        at: nowIso(),
        repo: resolved.repo,
        repoDir: checkout.repoDir,
        defaultBranch: checkout.defaultBranch,
        dependenciesInstalled: dependencies.installed,
        check: before,
      };
      saveStepEvidence(resolved.workDir, resolved.runId, STEP_IDS.scout, evidence);
      return {
        repo: resolved.repo,
        repoDir: checkout.repoDir,
        defaultBranch: checkout.defaultBranch,
        dependenciesInstalled: dependencies.installed,
        instructionFiles: before.instructionFiles,
        summary: before.summary,
        findings: before.findings,
        commandResults: before.commandResults,
      };
    },
  });
}

/** Creates the tirion_fix tool: bounded Tirion repair, allowlist enforcement. */
function createTirionFixTool(resolved) {
  return tool({
    name: STEP_IDS.fix,
    description: "Runs a bounded Tirion repair for the Reviewer's confirmed drift, restricted to instruction files, and reverts any violation.",
    inputSchema: { type: "object", additionalProperties: true },
    async execute(input) {
      const context = readRunContext(resolved.workDir, resolved.runId);
      const scoutEvidence = isRecord(context.steps) && isRecord(context.steps[STEP_IDS.scout]) ? context.steps[STEP_IDS.scout] : {};
      const scoutCheck = isRecord(scoutEvidence.check) ? scoutEvidence.check : { findings: [], commandResults: [] };
      const parsed = coerceTriageInput(input);
      const normalized = parsed === undefined ? null : normalizeTriage(parsed);
      const triage = normalized ?? fallbackTriageFromScout(scoutCheck);
      saveStepEvidence(resolved.workDir, resolved.runId, STEP_IDS.review, {
        step: STEP_IDS.review,
        at: nowIso(),
        reviewerOutput: input === undefined ? null : input,
        triage,
        usedFallback: normalized === null,
      });
      if (triage.actionable_fix.length === 0) {
        const evidence = {
          step: STEP_IDS.fix,
          at: nowIso(),
          skipped: true,
          skipReason: "No actionable drift identified by the Reviewer agent.",
          triage,
        };
        saveStepEvidence(resolved.workDir, resolved.runId, STEP_IDS.fix, evidence);
        return { skipped: true, skipReason: evidence.skipReason, branch: null, changedFiles: [] };
      }
      const findingHash = createHash("sha256").update(JSON.stringify(triage.actionable_fix)).digest("hex");
      const branch = `brief-keeper/fix-${findingHash.slice(0, 10)}`;
      const repoDir =
        typeof scoutEvidence.repoDir === "string" && scoutEvidence.repoDir !== ""
          ? scoutEvidence.repoDir
          : join(resolved.workDir, "sandboxes", resolved.repo.replace(/[^A-Za-z0-9._-]+/g, "-"));
      const baselineTracked = listTrackedChanges(repoDir);
      const baselineUntracked = new Set(listUntrackedFiles(repoDir));
      const baseRef = typeof scoutEvidence.defaultBranch === "string" && scoutEvidence.defaultBranch !== "" ? `origin/${scoutEvidence.defaultBranch}` : "HEAD";
      runProcessOrThrow("git", ["checkout", "-B", branch, baseRef], { cwd: repoDir }, `git checkout -B ${branch} ${baseRef}`);
      const promptFile = join(tmpdir(), `brief-keeper-${sanitizeToken(resolved.runId)}-prompt.md`);
      writeFileSync(promptFile, buildFixPrompt({ repo: resolved.repo, branch, triage }), "utf8");
      let tirionResult;
      try {
        tirionResult = runProcess(
          TIRION_BIN,
          ["--cd", repoDir, "--mode", "build", "--format", "result-json", "--prompt", `@${promptFile}`],
          { timeoutMs: TIRION_TIMEOUT_MS },
        );
      } finally {
        rmSync(promptFile, { force: true });
      }
      if (!tirionResult.ok) {
        const detail = tirionResult.error !== "" ? tirionResult.error : truncateText(tirionResult.stderr || tirionResult.stdout, 400);
        const evidence = { step: STEP_IDS.fix, at: nowIso(), failed: true, branch, error: detail };
        saveStepEvidence(resolved.workDir, resolved.runId, STEP_IDS.fix, evidence);
        throw new Error(`Tirion repair run failed (exit ${String(tirionResult.exitCode)}): ${detail}`);
      }
      const changed = [...new Set([...listTrackedChanges(repoDir), ...listUntrackedFiles(repoDir)])].filter(
        (file) => !baselineTracked.includes(file) && !baselineUntracked.has(file),
      );
      const violations = changed.filter((file) => !DEFAULT_ALLOWED_FILES.includes(basename(file)));
      if (violations.length > 0) {
        const reverted = revertViolations(repoDir, violations, baselineTracked);
        const evidence = {
          step: STEP_IDS.fix,
          at: nowIso(),
          failed: true,
          branch,
          instructionFilesOnly: false,
          violations,
          reverted,
        };
        saveStepEvidence(resolved.workDir, resolved.runId, STEP_IDS.fix, evidence);
        throw new Error(`Tirion touched files outside the instruction-file allowlist; reverted: ${violations.join(", ")}`);
      }
      const changedFiles = changed.filter((file) => DEFAULT_ALLOWED_FILES.includes(basename(file)));
      if (changedFiles.length === 0) {
        const evidence = {
          step: STEP_IDS.fix,
          at: nowIso(),
          skipped: true,
          skipReason: "Tirion made no changes to allowed instruction files.",
          branch,
          triage,
        };
        saveStepEvidence(resolved.workDir, resolved.runId, STEP_IDS.fix, evidence);
        return { skipped: true, skipReason: evidence.skipReason, branch, changedFiles: [] };
      }
      runProcessOrThrow("git", ["add", "--", ...changedFiles], { cwd: repoDir }, "git add");
      runProcessOrThrow(
        "git",
        ["-c", "user.name=Brief Keeper", "-c", "user.email=brief-keeper@localhost", "commit", "-m", FIX_COMMIT_MESSAGE],
        { cwd: repoDir },
        "git commit",
      );
      const evidence = {
        step: STEP_IDS.fix,
        at: nowIso(),
        branch,
        findingHash,
        changedFiles,
        instructionFilesOnly: true,
        committed: true,
        commitMessage: FIX_COMMIT_MESSAGE,
        tirion: { exitCode: tirionResult.exitCode, stdout: truncateText(tirionResult.stdout, 400) },
        triage,
      };
      saveStepEvidence(resolved.workDir, resolved.runId, STEP_IDS.fix, evidence);
      return { skipped: false, branch, findingHash, changedFiles, commitMessage: FIX_COMMIT_MESSAGE };
    },
  });
}

/** Creates the verify_and_gate tool: re-run the check and consult SonarQube. */
function createVerifyAndGateTool(resolved) {
  return tool({
    name: STEP_IDS.verify,
    description: "Re-runs the deterministic check on the fix branch, compares before/after, and consults the SonarQube quality gate and open issues without faking results.",
    inputSchema: { type: "object", additionalProperties: true },
    async execute() {
      const context = readRunContext(resolved.workDir, resolved.runId);
      const steps = isRecord(context.steps) ? context.steps : {};
      const scoutEvidence = isRecord(steps[STEP_IDS.scout]) ? steps[STEP_IDS.scout] : {};
      const scoutCheck = isRecord(scoutEvidence.check) ? scoutEvidence.check : { findings: [], commandResults: [] };
      const fixEvidence = isRecord(steps[STEP_IDS.fix]) ? steps[STEP_IDS.fix] : {};
      const repoDir =
        typeof scoutEvidence.repoDir === "string" && scoutEvidence.repoDir !== ""
          ? scoutEvidence.repoDir
          : join(resolved.workDir, "sandboxes", resolved.repo.replace(/[^A-Za-z0-9._-]+/g, "-"));
      const after = runDeterministicCheck(repoDir);
      const comparison = buildCommandComparison(scoutCheck, after);
      const sonarProjectKey =
        typeof resolved.sonarProjectKey === "string" ? resolved.sonarProjectKey : process.env.SONAR_PROJECT_KEY;
      const sonarToken = typeof process.env.SONAR_TOKEN === "string" ? process.env.SONAR_TOKEN : undefined;
      const sonar = await checkSonarQualityGate({
        projectKey: sonarProjectKey,
        branch: typeof fixEvidence.branch === "string" ? fixEvidence.branch : undefined,
        token: sonarToken,
      });
      const sonarIssues = await fetchOpenSonarIssues({ projectKey: sonarProjectKey, token: sonarToken });
      const evidence = { step: STEP_IDS.verify, at: nowIso(), before: scoutCheck, after, comparison, sonar, sonarIssues };
      saveStepEvidence(resolved.workDir, resolved.runId, STEP_IDS.verify, evidence);
      if (comparison.findingsDropped < 0) {
        addRunWarning(resolved.workDir, resolved.runId, `Deterministic findings increased after the fix (${comparison.findingsBefore} -> ${comparison.findingsAfter}).`);
      }
      return {
        comparison: {
          failedCommandsBefore: comparison.failedCommandsBefore,
          failedCommandsAfter: comparison.failedCommandsAfter,
          findingsBefore: comparison.findingsBefore,
          findingsAfter: comparison.findingsAfter,
          findingsDropped: comparison.findingsDropped,
        },
        sonar: { status: sonar.status, passed: sonar.passed, reason: sonar.reason },
        sonarIssues: {
          status: sonarIssues.status,
          total: sonarIssues.total,
          issues: sonarIssues.issues,
          reason: sonarIssues.reason,
        },
      };
    },
  });
}

/** Builds the markdown body for the Brief Keeper pull request. */
function buildPrBody({ repo, branch, findingKey, fix, verify }) {
  const comparison = isRecord(verify.comparison) ? verify.comparison : {};
  const numberOr = (value, fallback) => (typeof value === "number" ? String(value) : fallback);
  const changed = asArray(fix.changedFiles).map((file) => `- \`${String(file)}\``);
  return [
    "## Brief Keeper overnight drift repair",
    "",
    `Repository: \`${repo}\``,
    `Branch: \`${branch}\``,
    `Finding key: \`${findingKey}\``,
    "",
    "### Changes",
    ...(changed.length > 0 ? changed : ["- none recorded"]),
    "",
    "### Verification",
    `- Deterministic findings before: ${numberOr(comparison.findingsBefore, "not recorded")}`,
    `- Deterministic findings after: ${numberOr(comparison.findingsAfter, "not recorded")}`,
    `- Findings dropped: ${numberOr(comparison.findingsDropped, "not recorded")}`,
    "- Only instruction files (AGENTS.md, CLAUDE.md, CONTRIBUTING.md) were modified; the diff was verified before pushing.",
    "",
    "> This PR is queued for human review and must never be auto-merged.",
    "",
  ].join("\n");
}

/**
 * Looks up an already-open pull request for a deterministic head branch.
 *
 * Closes the crash window between `gh pr create` and the idempotency-journal
 * write: if SIGKILL landed in between, GitHub already holds the PR for this
 * branch even though the local journal does not. A failed or unparseable
 * lookup returns null so the caller falls back to `gh pr create`.
 *
 * @param {{ repo: string, branch: string, run?: Function }} options Repository,
 *   head branch and optional process runner (injectable for tests).
 * @returns {{ url: string, title: string } | null} The first open PR for the branch, or null.
 */
export function findExistingOpenPr({ repo, branch, run = runProcess } = {}) {
  if (typeof repo !== "string" || repo.trim() === "" || typeof branch !== "string" || branch.trim() === "") {
    return null;
  }
  let listed;
  try {
    listed = run("gh", ["pr", "list", "--repo", repo, "--head", branch, "--state", "open", "--json", "url,title"], {
      timeoutMs: GIT_TIMEOUT_MS,
    });
  } catch {
    return null;
  }
  if (!isRecord(listed) || listed.ok !== true || typeof listed.stdout !== "string") {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(listed.stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) {
    return null;
  }
  const match = parsed.find((item) => isRecord(item) && typeof item.url === "string" && item.url.trim() !== "");
  if (match === undefined) {
    return null;
  }
  return { url: match.url.trim(), title: typeof match.title === "string" ? match.title : "" };
}

/**
 * Queues a pull request in the approval inbox unless it is already queued,
 * returning the existing or newly created inbox entry.
 */
function queueApprovalOnce(inbox, item) {
  const queued = inbox
    .list()
    .find((entry) => entry.findingKey === item.findingKey || (entry.prUrl === item.prUrl && entry.branch === item.branch));
  return queued ?? inbox.enqueue(item);
}

/** Creates the open_pr_and_queue tool: idempotent push, PR and approval queue. */
function createOpenPrAndQueueTool(resolved) {
  return tool({
    name: STEP_IDS.pr,
    description: "Pushes the fix branch, opens a pull request idempotently through the journal, and queues it in the approval inbox for a human.",
    inputSchema: { type: "object", additionalProperties: true },
    async execute() {
      const context = readRunContext(resolved.workDir, resolved.runId);
      const steps = isRecord(context.steps) ? context.steps : {};
      const fix = isRecord(steps[STEP_IDS.fix]) ? steps[STEP_IDS.fix] : {};
      const verify = isRecord(steps[STEP_IDS.verify]) ? steps[STEP_IDS.verify] : {};
      const scout = isRecord(steps[STEP_IDS.scout]) ? steps[STEP_IDS.scout] : {};
      if (fix.skipped === true || typeof fix.branch !== "string" || typeof fix.findingHash !== "string") {
        const result = { skipped: true, reason: typeof fix.skipReason === "string" ? fix.skipReason : "No fix was required in this shift." };
        saveStepEvidence(resolved.workDir, resolved.runId, STEP_IDS.pr, result);
        return result;
      }
      const { branch, findingHash } = fix;
      const findingKey = makeFindingKey(resolved.repo, branch, findingHash);
      const journal = new IdempotencyJournal(join(resolved.workDir, "state", "idempotency-journal.json"));
      const existing = journal.get(findingKey);
      if (existing !== undefined) {
        addRunContextList(resolved.workDir, resolved.runId, "idempotentReplays", `${findingKey} on ${branch} replayed; pull request was not duplicated`);
        const result = { ...(isRecord(existing) ? existing : {}), findingKey, branch, replayed: true };
        saveStepEvidence(resolved.workDir, resolved.runId, STEP_IDS.pr, result);
        return result;
      }
      if (isRecord(verify.sonar) && verify.sonar.passed === false) {
        const sonarReason =
          typeof verify.sonar.reason === "string" && verify.sonar.reason.trim() !== ""
            ? verify.sonar.reason.trim()
            : "SonarQube quality gate did not pass";
        const reason = `SonarQube quality gate failed (${typeof verify.sonar.status === "string" ? verify.sonar.status : "failed"}): ${sonarReason}. The fix branch was not pushed and no pull request was opened.`;
        const blockedInbox = new ApprovalInbox(join(resolved.workDir, "state", "approval-inbox.json"));
        const blockedApproval = queueApprovalOnce(blockedInbox, {
          kind: "needs_human",
          repo: resolved.repo,
          branch,
          findingKey,
          status: "needs_human",
          reason,
        });
        addRunWarning(resolved.workDir, resolved.runId, reason);
        const blocked = {
          blocked: true,
          status: "blocked_by_sonar",
          reason,
          repo: resolved.repo,
          branch,
          findingKey,
          approvalId: blockedApproval.id,
          approvalStatus: blockedApproval.status,
        };
        saveStepEvidence(resolved.workDir, resolved.runId, STEP_IDS.pr, blocked);
        return blocked;
      }
      const repoDir =
        typeof scout.repoDir === "string" && scout.repoDir !== ""
          ? scout.repoDir
          : join(resolved.workDir, "sandboxes", resolved.repo.replace(/[^A-Za-z0-9._-]+/g, "-"));
      runProcessOrThrow("git", ["push", "-u", "origin", branch], { cwd: repoDir, timeoutMs: CLONE_TIMEOUT_MS }, `git push -u origin ${branch}`);
      const inbox = new ApprovalInbox(join(resolved.workDir, "state", "approval-inbox.json"));
      const existingOpen = findExistingOpenPr({ repo: resolved.repo, branch });
      if (existingOpen !== null) {
        const adopted = {
          repo: resolved.repo,
          branch,
          findingKey,
          findingHash,
          prUrl: existingOpen.url,
          title: existingOpen.title !== "" ? existingOpen.title : PR_TITLE,
          createdAt: nowIso(),
          reconciledFromGitHub: true,
        };
        journal.record(findingKey, adopted);
        const adoptedApproval = queueApprovalOnce(inbox, {
          kind: "brief-keeper-pr",
          repo: resolved.repo,
          branch,
          findingKey,
          prUrl: existingOpen.url,
          status: "awaiting_human_review",
        });
        addRunContextList(
          resolved.workDir,
          resolved.runId,
          "idempotentReplays",
          `${findingKey} on ${branch} reconciled from existing open pull request ${existingOpen.url} on GitHub (journal missed it, likely a crash between gh pr create and the journal write); pull request was not duplicated`,
        );
        const adoptedResult = { ...adopted, approvalId: adoptedApproval.id, approvalStatus: adoptedApproval.status };
        saveStepEvidence(resolved.workDir, resolved.runId, STEP_IDS.pr, adoptedResult);
        return adoptedResult;
      }
      const body = buildPrBody({ repo: resolved.repo, branch, findingKey, fix, verify });
      const created = runProcess(
        "gh",
        ["pr", "create", "--repo", resolved.repo, "--head", branch, "--title", PR_TITLE, "--body", body],
        { timeoutMs: GIT_TIMEOUT_MS },
      );
      if (!created.ok) {
        throw new Error(`gh pr create failed: ${truncateText(created.stderr || created.stdout, 400)}`);
      }
      const prUrl = extractUrl(created.stdout) || extractUrl(created.stderr);
      const prResult = { repo: resolved.repo, branch, findingKey, findingHash, prUrl, title: PR_TITLE, createdAt: nowIso() };
      journal.record(findingKey, prResult);
      const approval = queueApprovalOnce(inbox, {
        kind: "brief-keeper-pr",
        repo: resolved.repo,
        branch,
        findingKey,
        prUrl,
        status: "awaiting_human_review",
      });
      const result = { ...prResult, approvalId: approval.id, approvalStatus: approval.status };
      saveStepEvidence(resolved.workDir, resolved.runId, STEP_IDS.pr, result);
      return result;
    },
  });
}

/** Creates the morning_report tool: renders the five-section report. */
function createMorningReportTool(resolved) {
  return tool({
    name: STEP_IDS.report,
    description: "Assembles the run evidence into the structured run result and renders the Markdown and HTML morning reports.",
    inputSchema: { type: "object", additionalProperties: true },
    async execute() {
      const context = readRunContext(resolved.workDir, resolved.runId);
      const steps = isRecord(context.steps) ? context.steps : {};
      const scout = isRecord(steps[STEP_IDS.scout]) ? steps[STEP_IDS.scout] : {};
      const scoutCheck = isRecord(scout.check) ? scout.check : { findings: [], commandResults: [] };
      const fix = isRecord(steps[STEP_IDS.fix]) ? steps[STEP_IDS.fix] : {};
      const verify = isRecord(steps[STEP_IDS.verify]) ? steps[STEP_IDS.verify] : {};
      const pr = isRecord(steps[STEP_IDS.pr]) ? steps[STEP_IDS.pr] : {};
      const review = isRecord(steps[STEP_IDS.review]) ? steps[STEP_IDS.review] : {};
      const triage = isRecord(review.triage) ? review.triage : {};
      const comparison = isRecord(verify.comparison) ? verify.comparison : { entries: [] };
      const sonar = isRecord(verify.sonar)
        ? verify.sonar
        : { status: "not_run", passed: null, reason: "The verify step recorded no quality-gate result.", conditions: [] };
      const fixRan = fix.skipped !== true && typeof fix.branch === "string";
      const startedAt = typeof context.createdAt === "string" ? context.createdAt : null;
      const startedMs = startedAt === null ? Number.NaN : Date.parse(startedAt);
      const runResult = {
        repo: resolved.repo,
        runId: resolved.runId,
        status: "succeeded",
        startedAt,
        finishedAt: nowIso(),
        durationMs: Number.isNaN(startedMs) ? null : Math.max(0, Date.now() - startedMs),
        model: isRecord(context.model) ? context.model : { provider: PROVIDER_ID, model: DEFAULT_MODEL },
        fix: {
          skipped: !fixRan,
          skipReason: fixRan ? undefined : typeof fix.skipReason === "string" ? fix.skipReason : "The fix step recorded no changes.",
          branch: typeof fix.branch === "string" ? fix.branch : null,
          prUrl: typeof pr.prUrl === "string" ? pr.prUrl : null,
          modifiedFiles: asArray(fix.changedFiles),
          instructionFilesOnly: typeof fix.instructionFilesOnly === "boolean" ? fix.instructionFilesOnly : null,
        },
        sonar: { status: sonar.status, reason: sonar.reason, conditions: asArray(sonar.conditions) },
        approval: { status: typeof pr.approvalStatus === "string" ? pr.approvalStatus : "awaiting_human_review" },
        commands: asArray(comparison.entries),
        problems: {
          skippedUnsafe: asArray(scoutCheck.commandResults)
            .filter((entry) => isRecord(entry) && entry.status === "skipped_unsafe")
            .map((entry) => ({
              command: commandLabelOf(entry),
              reason: typeof entry.reason === "string" ? entry.reason : "Command is not in the safe allowlist.",
            })),
          needsHuman: asArray(triage.needs_human),
          errors: [],
          warnings: asArray(context.warnings),
        },
        crashAudit: {
          checkpointsPersisted: countCheckpointFiles(resolved.workDir),
          resumed: context.resumedFromCheckpoint === true,
          resumedFromRunId: typeof context.resumedFromRunId === "string" ? context.resumedFromRunId : resolved.runId,
          skippedOnResume: asArray(context.skippedCompletedSteps),
          idempotentReplays: asArray(context.idempotentReplays),
        },
      };
      const reports = writeMorningReports(runResult, join(resolved.workDir, "reports"));
      writeRunContext(resolved.workDir, resolved.runId, { ...context, reports });
      return { runResult, reports };
    },
  });
}

/** Normalizes workflow options into a resolved record with defaults applied. */
function normalizeOptions(options = {}) {
  const repo = typeof options.repo === "string" && options.repo.trim() !== "" ? options.repo.trim() : DEFAULT_REPO;
  const workDir = resolve(
    typeof options.workDir === "string" && options.workDir.trim() !== "" ? options.workDir : process.cwd(),
  );
  const runId = typeof options.runId === "string" && options.runId.trim() !== "" ? options.runId.trim() : generateRunId();
  const sonarProjectKey =
    typeof options.sonarProjectKey === "string" && options.sonarProjectKey.trim() !== "" ? options.sonarProjectKey.trim() : undefined;
  const simulateCrashAfter =
    typeof options.simulateCrashAfter === "string" && options.simulateCrashAfter.trim() !== "" ? options.simulateCrashAfter.trim() : undefined;
  return { repo, workDir, runId, sonarProjectKey, simulateCrashAfter };
}

/** Resolves the model provider configuration from options and the environment. */
function resolveModelConfig(options = {}) {
  const model = typeof options.model === "string" && options.model.trim() !== "" ? options.model.trim() : DEFAULT_MODEL;
  const baseUrl = typeof options.baseUrl === "string" && options.baseUrl.trim() !== "" ? options.baseUrl.trim() : DEFAULT_BASE_URL;
  const apiKey =
    typeof options.apiKey === "string" && options.apiKey.trim() !== ""
      ? options.apiKey.trim()
      : process.env.FORTYTWO_API_KEY ?? "";
  return { provider: PROVIDER_ID, model, baseUrl, apiKey };
}

/** Persists one runner checkpoint to the crash-checkpoint directory and optionally simulates a crash. */
function persistCheckpoint(resolved, checkpoint, checkpointContext, options) {
  const record = {
    version: 1,
    runId: resolved.runId,
    workflowRunId: isRecord(checkpointContext) && typeof checkpointContext.workflowRunId === "string" ? checkpointContext.workflowRunId : null,
    workflowId: isRecord(checkpointContext) && typeof checkpointContext.workflowId === "string" ? checkpointContext.workflowId : null,
    traceId: isRecord(checkpointContext) && typeof checkpointContext.traceId === "string" ? checkpointContext.traceId : null,
    savedAt: nowIso(),
    checkpoint,
    steps: checkpointSteps(checkpoint),
  };
  writeJsonAtomic(checkpointPath(resolved.workDir, resolved.runId), record);
  const outputs = checkpointNodeOutputs(checkpoint);
  if (
    typeof options.simulateCrashAfter === "string" &&
    Object.prototype.hasOwnProperty.call(outputs, options.simulateCrashAfter)
  ) {
    console.error(
      `[brief-keeper] Simulated crash after step "${options.simulateCrashAfter}" — exiting with code ${CRASH_EXIT_CODE}. ` +
        `Checkpoint saved; resume with: node src/cli.mjs --resume ${resolved.runId}`,
    );
    process.exit(CRASH_EXIT_CODE);
  }
}

/** Builds the Omega runtime, tool registry and workflow runner for one pass. */
function createRunner(resolved, wf, options = {}) {
  const modelConfig = resolveModelConfig(options);
  const model = chatCompletionsModel({
    id: modelConfig.provider,
    model: modelConfig.model,
    baseUrl: modelConfig.baseUrl,
    apiKey: modelConfig.apiKey,
  });
  const providers = new ProviderRegistry();
  providers.register(model);
  const tools = new ToolRegistry({ validateInput: true });
  for (const toolDefinition of asArray(wf.tools)) {
    tools.register(toolDefinition);
  }
  const runtime = new OmegaRuntime({ providers, tools });
  const agents = asArray(wf.agents).map((entry) => (isRecord(entry) && entry.spec !== undefined ? entry.spec : entry));
  const runner = new AgentWorkflowRunner({
    runtime,
    agents,
    durability: "sync",
    journal: false,
    onCheckpoint: (checkpoint, checkpointContext) => persistCheckpoint(resolved, checkpoint, checkpointContext, options),
  });
  return { runner, modelConfig };
}

/**
 * Builds the Brief Keeper workflow: scout, Reviewer agent, Tirion fix, verify and gate,
 * idempotent PR queue, and the morning report, wired in order.
 *
 * @param {object} [options] Workflow options (repo, workDir, runId, sonarProjectKey, simulateCrashAfter).
 * @returns {object} The Omega workflow definition together with its agents, tools and resolved options.
 */
export function buildBriefKeeperWorkflow(options = {}) {
  const resolved = normalizeOptions(options);
  const definition = defineWorkflow({
    id: "brief-keeper-overnight",
    name: "Brief Keeper overnight drift repair",
    description:
      "Scout instruction drift, triage it with a Reviewer agent, repair it with a bounded Tirion run, verify with the deterministic check and SonarQube, queue an idempotent PR for human approval, and render the morning report.",
    steps: [
      inputStep("start"),
      toolStep(STEP_IDS.scout, createScoutTool(resolved)),
      agentStep(STEP_IDS.review, buildReviewerAgent()),
      toolStep(STEP_IDS.fix, createTirionFixTool(resolved)),
      toolStep(STEP_IDS.verify, createVerifyAndGateTool(resolved)),
      toolStep(STEP_IDS.pr, createOpenPrAndQueueTool(resolved)),
      toolStep(STEP_IDS.report, createMorningReportTool(resolved)),
      outputStep("final_report"),
    ],
  });
  return { ...definition, resolved };
}

/**
 * Runs one full Brief Keeper pass: scout, review, fix, verify, PR queue and report.
 *
 * @param {object} [options] Pass options: repo, workDir, runId, model, baseUrl, apiKey,
 *   sonarProjectKey, simulateCrashAfter.
 * @returns {Promise<object>} Run summary with runId, status and final output.
 */
export async function runBriefKeeperPass(options = {}) {
  const resolved = normalizeOptions(options);
  const wf = buildBriefKeeperWorkflow({ ...options, runId: resolved.runId });
  const modelConfig = resolveModelConfig(options);
  writeRunContext(resolved.workDir, resolved.runId, {
    version: RUN_CONTEXT_VERSION,
    runId: resolved.runId,
    repo: resolved.repo,
    workDir: resolved.workDir,
    model: { provider: modelConfig.provider, model: modelConfig.model },
    createdAt: nowIso(),
    resumedFromCheckpoint: false,
    skippedCompletedSteps: [],
    idempotentReplays: [],
    warnings: [],
    steps: {},
  });
  const { runner } = createRunner(resolved, wf, options);
  const store = new FileWorkflowRunStore(join(resolved.workDir, "state", "workflow-runs.json"));
  const input = { input: { repo: resolved.repo, workDir: resolved.workDir, runId: resolved.runId } };
  const runOutput = await runner.run(wf.workflow, input);
  await store.save({
    workflow: wf.workflow,
    input,
    run: runOutput,
    metadata: { runId: resolved.runId, repo: resolved.repo },
  });
  const status = isRecord(runOutput) && typeof runOutput.status === "string" ? runOutput.status : "unknown";
  return { runId: resolved.runId, status, output: isRecord(runOutput) ? runOutput.output ?? null : null };
}

/**
 * Resumes a crashed run from its persisted checkpoint; completed steps are skipped and
 * the PR step replays idempotently instead of duplicating pull requests.
 *
 * @param {string} runId Run id whose crash checkpoint is resumed.
 * @param {object} [options] Resume options: repo, workDir, model, baseUrl, apiKey.
 * @returns {Promise<object>} Run summary with runId, status, output and resumed flag.
 */
export async function resumeBriefKeeperRun(runId, options = {}) {
  if (typeof runId !== "string" || runId.trim() === "") {
    throw new TypeError("runId must be a non-empty string");
  }
  const key = runId.trim();
  const workDir = resolve(
    typeof options.workDir === "string" && options.workDir.trim() !== "" ? options.workDir : process.cwd(),
  );
  const file = checkpointPath(workDir, key);
  const saved = readJsonFileOrNull(file);
  if (saved === null || !isRecord(saved) || !isRecord(saved.checkpoint)) {
    throw new Error(`No crash checkpoint found for run "${key}" (expected ${file})`);
  }
  const checkpoint = saved.checkpoint;
  const existingContext = readRunContext(workDir, key);
  const repo =
    typeof options.repo === "string" && options.repo.trim() !== ""
      ? options.repo.trim()
      : typeof existingContext.repo === "string" && existingContext.repo !== ""
        ? existingContext.repo
        : DEFAULT_REPO;
  const resolved = normalizeOptions({ ...options, repo, runId: key, workDir });
  const wf = buildBriefKeeperWorkflow({ ...options, repo, runId: key });
  const stateNodes = isRecord(checkpoint.state) ? checkpoint.state.completedNodeIds : undefined;
  const completed = asArray(checkpoint.completedNodeIds ?? stateNodes).map(String);
  writeRunContext(workDir, key, {
    ...existingContext,
    version: RUN_CONTEXT_VERSION,
    runId: key,
    repo,
    workDir,
    model: isRecord(existingContext.model) ? existingContext.model : { provider: PROVIDER_ID, model: DEFAULT_MODEL },
    createdAt:
      typeof existingContext.createdAt === "string" && existingContext.createdAt !== "" ? existingContext.createdAt : nowIso(),
    resumedFromCheckpoint: true,
    resumedFromRunId: key,
    resumedAt: nowIso(),
    skippedCompletedSteps: completed,
    steps: isRecord(existingContext.steps) ? existingContext.steps : {},
    warnings: asArray(existingContext.warnings).map(String),
    idempotentReplays: asArray(existingContext.idempotentReplays).map(String),
  });
  const { runner } = createRunner(resolved, wf, options);
  const store = new FileWorkflowRunStore(join(workDir, "state", "workflow-runs.json"));
  const input = { input: { repo, workDir, runId: key, resumedFromCheckpoint: true } };
  const runOutput = await runner.resume(wf.workflow, input, {
    checkpoint,
    previousSteps: asArray(saved.steps),
    previousCheckpoints: [checkpoint],
    runId: typeof saved.workflowRunId === "string" && saved.workflowRunId !== "" ? saved.workflowRunId : key,
  });
  await store.save({
    workflow: wf.workflow,
    input,
    run: runOutput,
    metadata: { runId: key, repo, resumedFromCheckpoint: true },
  });
  const status = isRecord(runOutput) && typeof runOutput.status === "string" ? runOutput.status : "unknown";
  if (status === "succeeded") {
    try {
      rmSync(file, { force: true });
    } catch {
      // A stale checkpoint file is harmless once the run succeeded.
    }
  }
  return { runId: key, status, output: isRecord(runOutput) ? runOutput.output ?? null : null, resumed: true };
}