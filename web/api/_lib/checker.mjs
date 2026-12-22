/**
 * Deterministic verification of coding-agent instruction files.
 *
 * Parses instruction documents (AGENTS.md, CLAUDE.md, CONTRIBUTING.md),
 * extracts their claims (documented commands, npm scripts, repository paths,
 * Node.js version and package manager), compares those claims against the
 * actual repository state, and runs documented commands that pass the safe
 * command allowlist.
 *
 * Node.js 22+ ESM. Zero external dependencies.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/** Instruction documents verified by the checker. */
export const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md"];

/** Maximum length of a captured stdout/stderr excerpt (characters). */
const MAX_EXCERPT_CHARS = 400;

/** Default per-command timeout in milliseconds. */
const DEFAULT_TIMEOUT_MS = 60_000;

/** Executable prefixes recognized when extracting documented commands. */
const COMMAND_PREFIXES = ["npm", "yarn", "pnpm", "npx", "node"];

/**
 * Allowlist of read/test/lint/build commands that are safe to execute
 * without a shell. Matching is performed on whitespace-normalized text.
 */
export const SAFE_COMMAND_PATTERNS = Object.freeze([
  "npm test",
  "npm run test",
  "npm run lint",
  "npm run lint:fix",
  "npm run format:check",
  "npm run build",
  "npm run check",
  "npm run typecheck",
  "node --test",
]);

/** `node --test` followed only by plain (non-flag) file arguments. */
const NODE_TEST_PATTERN = /^node --test(?:\s+[^-\s]\S*)*$/;

/** Commands that are never safe to auto-run, even without shell features. */
const DANGEROUS_COMMAND_CHECKS = [
  { pattern: /\bnpm\s+publish\b/, label: "npm publish" },
  { pattern: /\bsemantic-release\b/, label: "semantic-release" },
  { pattern: /\bgit\s+push\b/, label: "git push" },
  { pattern: /\bgit\s+commit\b/, label: "git commit" },
  { pattern: /\bgit\s+reset\b/, label: "git reset" },
  { pattern: /\bgit\s+clean\b/, label: "git clean" },
];

/** First-token programs rejected outright. */
const DENIED_COMMAND_NAMES = new Set([
  "rm",
  "rmdir",
  "sudo",
  "curl",
  "wget",
  "chmod",
  "chown",
  "kill",
  "pkill",
  "dd",
  "mkfs",
  "shutdown",
  "reboot",
  "nc",
  "ssh",
  "scp",
]);

/** Characters that would hand control back to a shell. */
const SHELL_METACHARACTERS = [";", "&", "|", ">", "<", "$", "`", "\n", "\r"];

/** A documented command must start with a known package executable. */
const COMMAND_START_PATTERN = new RegExp(`^(${COMMAND_PREFIXES.join("|")})\\s+\\S`);

/** Inline single-backtick spans (no nested backticks, single line). */
const INLINE_SPAN_SOURCE = "`([^`\\n]+)`";

/** Fenced code block: info string on the opening line, body until closing fence. */
const FENCED_BLOCK_SOURCE = "```([^`\\n]*)\\n([\\s\\S]*?)```";

/** Labelled Node.js version claim, e.g. "Node.js Version: 20.8.1+". */
const NODE_VERSION_LABEL_PATTERN = /\bNode(?:\.js)?\s+Version\**\s*:\s*v?(\d+(?:\.\d+)*(?:\+)?)/i;

/** Bare Node.js version mention, e.g. "Node 20+" or "Node.js >= 18". */
const NODE_VERSION_MENTION_PATTERN = /\bNode(?:\.js)?\s*(?:(?:>=|<=|>|<|=)\s*v?|v\s*v?)?(\d+(?:\.\d+)*(?:\+)?)/i;

/** Explicit package manager claim, e.g. "Package manager: pnpm". */
const PACKAGE_MANAGER_LABEL_PATTERN = /\bpackage\s+manager\s*(?:[:=]\s*)?(npm|yarn|pnpm)\b/i;

/**
 * Decides whether a documented command is safe to execute without a shell.
 *
 * @param {string} cmd Candidate command line.
 * @returns {{ safe: boolean, reason: string }} Verdict with a human-readable reason.
 */
export function isCommandSafe(cmd) {
  if (typeof cmd !== "string" || cmd.trim() === "") {
    return { safe: false, reason: "Command is empty or not a string" };
  }
  const command = cmd.trim();
  for (const meta of SHELL_METACHARACTERS) {
    if (command.includes(meta)) {
      return { safe: false, reason: `Shell metacharacter not allowed: ${JSON.stringify(meta)}` };
    }
  }
  const firstToken = command.split(/\s+/)[0];
  if (DENIED_COMMAND_NAMES.has(firstToken)) {
    return { safe: false, reason: `Command "${firstToken}" is denied` };
  }
  for (const check of DANGEROUS_COMMAND_CHECKS) {
    if (check.pattern.test(command)) {
      return { safe: false, reason: `Dangerous command detected: ${check.label}` };
    }
  }
  const normalized = command.replace(/\s+/g, " ");
  if (SAFE_COMMAND_PATTERNS.includes(normalized)) {
    return { safe: true, reason: "Exact match in the safe command allowlist" };
  }
  if (NODE_TEST_PATTERN.test(normalized)) {
    return { safe: true, reason: "node --test with plain file arguments" };
  }
  return { safe: false, reason: "Command is not in the safe command allowlist" };
}

/** Deduplicates values while preserving first-seen order. */
function unique(values) {
  return [...new Set(values)];
}

/** Truncates output text to the excerpt cap. */
function truncate(text) {
  if (typeof text !== "string" || text === "") {
    return "";
  }
  if (text.length > MAX_EXCERPT_CHARS) {
    return `${text.slice(0, MAX_EXCERPT_CHARS - 3)}...`;
  }
  return text;
}

/** True when the value is a non-array object. */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extracts command lines from fenced bash/sh/shell code blocks. */
function extractFencedCommandLines(markdown) {
  const pattern = new RegExp(FENCED_BLOCK_SOURCE, "g");
  const lines = [];
  let match = pattern.exec(markdown);
  while (match !== null) {
    const info = match[1].trim().toLowerCase();
    if (info === "bash" || info === "sh" || info === "shell") {
      for (const rawLine of match[2].split(/\r?\n/)) {
        const line = rawLine.trim().replace(/^\$\s*/, "");
        if (line !== "" && !line.startsWith("#")) {
          lines.push(line);
        }
      }
    }
    match = pattern.exec(markdown);
  }
  return lines;
}

/** Removes fenced code blocks so their contents are not double-counted inline. */
function stripFencedBlocks(markdown) {
  return markdown.replace(new RegExp(FENCED_BLOCK_SOURCE, "g"), "\n");
}

/** Extracts inline single-backtick span contents. */
function extractInlineSpans(markdown) {
  return (markdown.match(new RegExp(INLINE_SPAN_SOURCE, "g")) ?? []).map((span) => span.slice(1, -1));
}

/** True when a backtick span looks like a documented command. */
function looksLikeDocumentedCommand(candidate) {
  return COMMAND_START_PATTERN.test(candidate);
}

/** Strips trailing slashes with a linear scan (no regex backtracking). */
function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * True when a backtick span looks like a repo-relative file or directory path.
 * Requires a trailing slash (directory), a directory separator, or a bare file
 * name with a known file extension. Dotted configuration keys (engines.node,
 * scripts.test) are rejected, as are URLs, commands and version strings.
 */
function looksLikeRepoPath(candidate) {
  if (!/^[A-Za-z@._][\w@.\-+/]*$/.test(candidate)) {
    return false;
  }
  const trimmed = stripTrailingSlashes(candidate);
  if (trimmed === "") {
    return false;
  }
  if (candidate.endsWith("/")) {
    return true;
  }
  if (trimmed.includes("/")) {
    // Contains a directory separator: a nested file or directory entry.
    return true;
  }
  if (!trimmed.includes(".")) {
    return false;
  }
  return looksLikeBareFileName(trimmed);
}

/**
 * File extensions that mark a bare (slash-free) backtick span as a file name.
 * Dotted configuration keys such as engines.node or scripts.test end in a
 * segment that is not a file extension, so they are not treated as paths.
 */
const KNOWN_FILE_EXTENSIONS = new Set([
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx",
  "json", "jsonc", "md", "mdx", "txt", "yml", "yaml", "toml", "xml",
  "html", "htm", "css", "scss", "sass", "less", "svg",
  "py", "rb", "go", "rs", "java", "kt", "c", "h", "cpp", "hpp", "cs", "php", "swift",
  "sh", "bash", "zsh", "sql", "lock", "csv", "ini", "cfg", "conf", "env",
  "png", "jpg", "jpeg", "gif", "webp", "ico", "pdf", "wasm", "map", "snap",
]);

/** Well-known extensionless or dotfile names that are real repository files. */
const KNOWN_FILE_NAMES = new Set([
  "dockerfile", "makefile", "license", "readme", "procfile",
  ".nvmrc", ".node-version", ".gitignore", ".npmrc", ".npmignore", ".editorconfig",
  ".prettierrc", ".eslintrc", ".dockerignore", ".env.example",
]);

/**
 * True when a slash-free dotted span names a file rather than a config key.
 * Accepts known file names, plain dotfiles and spans whose final segment is a
 * known file extension (e.g. package.json, index.js, vite.config.ts).
 */
function looksLikeBareFileName(candidate) {
  const lower = candidate.toLowerCase();
  if (KNOWN_FILE_NAMES.has(lower)) {
    return true;
  }
  if (lower.startsWith(".") && lower.indexOf(".", 1) === -1) {
    // Plain dotfiles such as .nvmrc are files.
    return true;
  }
  const lastDot = lower.lastIndexOf(".");
  if (lastDot <= 0) {
    return false;
  }
  return KNOWN_FILE_EXTENSIONS.has(lower.slice(lastDot + 1));
}

/** Extracts referenced npm script names from documented commands. */
function extractScriptNames(commands) {
  const names = [];
  for (const command of commands) {
    const runMatch = /\bnpm\s+run\s+(\S+)/.exec(command);
    if (runMatch !== null) {
      names.push(runMatch[1]);
      continue;
    }
    if (/^npm\s+test\b/.test(command)) {
      names.push("test");
    }
  }
  return names;
}

/** Extracts a claimed Node.js version from the document text. */
function extractNodeVersion(markdown) {
  const labelled = NODE_VERSION_LABEL_PATTERN.exec(markdown);
  if (labelled !== null) {
    return labelled[1];
  }
  const mentioned = NODE_VERSION_MENTION_PATTERN.exec(markdown);
  if (mentioned !== null) {
    return mentioned[1];
  }
  return null;
}

/** Detects the claimed package manager from an explicit label or command usage. */
function detectPackageManager(markdown, commands) {
  const labelled = PACKAGE_MANAGER_LABEL_PATTERN.exec(markdown);
  if (labelled !== null) {
    return labelled[1];
  }
  const counts = new Map([
    ["npm", 0],
    ["yarn", 0],
    ["pnpm", 0],
  ]);
  for (const command of commands) {
    const match = /^(npm|yarn|pnpm)\b/.exec(command);
    if (match !== null) {
      counts.set(match[1], counts.get(match[1]) + 1);
    }
  }
  let best = null;
  let bestCount = 0;
  for (const [manager, count] of counts) {
    if (count > bestCount) {
      best = manager;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Parses the claims made by an instruction document.
 *
 * @param {string} markdown Raw document content.
 * @param {string} filePath Repo-relative path of the document, kept for provenance.
 * @returns {{ filePath: string, commands: string[], npmScripts: string[], paths: string[], nodeVersion: string | null, packageManager: string | null }}
 */
export function parseInstructionClaims(markdown, filePath) {
  if (typeof markdown !== "string") {
    throw new TypeError("markdown must be a string");
  }
  if (typeof filePath !== "string" || filePath === "") {
    throw new TypeError("filePath must be a non-empty string");
  }
  const candidates = [...extractFencedCommandLines(markdown), ...extractInlineSpans(stripFencedBlocks(markdown))];
  const commands = unique(candidates.filter((candidate) => looksLikeDocumentedCommand(candidate)));
  const paths = unique(
    candidates
      .filter((candidate) => !looksLikeDocumentedCommand(candidate) && looksLikeRepoPath(candidate))
      .map((candidate) => (candidate.endsWith("/") ? `${stripTrailingSlashes(candidate)}/` : candidate)),
  );
  return {
    filePath,
    commands,
    npmScripts: unique(extractScriptNames(commands)),
    paths,
    nodeVersion: extractNodeVersion(markdown),
    packageManager: detectPackageManager(markdown, commands),
  };
}

/** Reads and parses package.json, returning null when absent or invalid. */
function readPackageJson(repoDir) {
  try {
    return JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8"));
  } catch {
    // Missing or unreadable package.json: the checks that need it are skipped.
    return null;
  }
}

/** Reads a text file when it exists, otherwise returns null. */
function readTextFileIfExists(path) {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  } catch {
    // Unreadable files are treated as absent.
    return null;
  }
}

/** Extracts the major version number from a version string or range, or null. */
function majorOf(version) {
  const match = /\d+/.exec(String(version));
  return match === null ? null : Number(match[0]);
}

/** Determines the package manager implied by the repository lockfile, or null. */
function detectRepoPackageManager(repoDir) {
  if (existsSync(join(repoDir, "package-lock.json"))) {
    return "npm";
  }
  if (existsSync(join(repoDir, "yarn.lock"))) {
    return "yarn";
  }
  if (existsSync(join(repoDir, "pnpm-lock.yaml"))) {
    return "pnpm";
  }
  return null;
}

/** Finds the Node.js version requirement declared by the repository, or null. */
function readDeclaredNodeVersion(repoDir, packageJson) {
  const nvmrc = readTextFileIfExists(join(repoDir, ".nvmrc"));
  if (nvmrc !== null && nvmrc.trim() !== "") {
    return { raw: nvmrc.trim(), source: ".nvmrc" };
  }
  const nodeVersionFile = readTextFileIfExists(join(repoDir, ".node-version"));
  if (nodeVersionFile !== null && nodeVersionFile.trim() !== "") {
    return { raw: nodeVersionFile.trim(), source: ".node-version" };
  }
  const engines = isPlainObject(packageJson) && isPlainObject(packageJson.engines) ? packageJson.engines : {};
  if (typeof engines.node === "string" && engines.node.trim() !== "") {
    return { raw: engines.node.trim(), source: "package.json engines.node" };
  }
  return null;
}

/** Deterministic finding id derived from its distinguishing fields. */
function findingId(filePath, category, claim, actual) {
  const material = `${filePath}\u0000${category}\u0000${claim}\u0000${actual ?? ""}`;
  return createHash("sha256").update(material).digest("hex");
}

/** Builds a structured finding object. */
function buildFinding(filePath, category, severity, claim, actual, message, suggestedFix) {
  return {
    id: findingId(filePath, category, claim, actual),
    filePath,
    category,
    severity,
    claim,
    actual,
    message,
    suggestedFix,
  };
}

/** True when the resolved candidate path stays inside the repository root. */
function isInsideRepo(repoDir, candidate) {
  const relativePath = relative(resolve(repoDir), candidate);
  return relativePath !== "" && !relativePath.startsWith("..");
}

/** Reports documented npm scripts that package.json does not define. */
function checkScripts(claims, filePath, packageJson) {
  const findings = [];
  if (packageJson === null || !Array.isArray(claims.npmScripts)) {
    return findings;
  }
  const scripts = isPlainObject(packageJson.scripts) ? packageJson.scripts : {};
  for (const name of claims.npmScripts) {
    if (Object.hasOwn(scripts, name)) {
      continue;
    }
    findings.push(
      buildFinding(
        filePath,
        "missing_script",
        "high",
        name === "test" ? "npm test" : `npm run ${name}`,
        "script not defined in package.json",
        `Instruction file references npm script "${name}" but package.json does not define it`,
        `Add "${name}" to the "scripts" section of package.json or remove the reference in ${filePath}`,
      ),
    );
  }
  return findings;
}

/** Reports documented repository paths that do not exist. */
function checkPaths(repoDir, claims, filePath) {
  const findings = [];
  if (!Array.isArray(claims.paths)) {
    return findings;
  }
  for (const claimedPath of claims.paths) {
    const absolute = resolve(repoDir, claimedPath);
    if (!isInsideRepo(repoDir, absolute)) {
      // Claims escaping the repository are not repo-relative path claims.
      continue;
    }
    if (!existsSync(absolute)) {
      findings.push(
        buildFinding(
          filePath,
          "missing_path",
          "medium",
          claimedPath,
          "path does not exist in the repository",
          `Instruction file references path "${claimedPath}" but it does not exist in the repository`,
          `Create ${claimedPath} or update the reference in ${filePath}`,
        ),
      );
    }
  }
  return findings;
}

/** Reports a mismatch between the claimed and declared Node.js versions. */
function checkNodeVersion(repoDir, claims, filePath, packageJson) {
  const findings = [];
  const claimed = claims.nodeVersion;
  if (typeof claimed !== "string" || claimed === "") {
    return findings;
  }
  const declared = readDeclaredNodeVersion(repoDir, packageJson);
  if (declared === null) {
    return findings;
  }
  const claimedMajor = majorOf(claimed);
  const declaredMajor = majorOf(declared.raw);
  if (claimedMajor === null || declaredMajor === null || claimedMajor === declaredMajor) {
    return findings;
  }
  findings.push(
    buildFinding(
      filePath,
      "node_version_mismatch",
      "high",
      claimed,
      declared.raw,
      `Instruction file claims Node.js ${claimed} but the repository declares "${declared.raw}" in ${declared.source}`,
      "Align the Node.js version claim with .nvmrc, .node-version or package.json engines.node",
    ),
  );
  return findings;
}

/** Reports a mismatch between the claimed and lockfile-detected package manager. */
function checkPackageManager(repoDir, claims, filePath) {
  const findings = [];
  const claimed = claims.packageManager;
  if (typeof claimed !== "string" || claimed === "") {
    return findings;
  }
  const actual = detectRepoPackageManager(repoDir);
  if (actual === null || actual === claimed) {
    return findings;
  }
  findings.push(
    buildFinding(
      filePath,
      "package_manager_mismatch",
      "medium",
      claimed,
      actual,
      `Instruction file claims the ${claimed} package manager but the repository lockfile indicates ${actual}`,
      `Use ${actual} commands in ${filePath} or switch the repository package manager to ${claimed}`,
    ),
  );
  return findings;
}

/**
 * Compares parsed instruction claims against the actual repository state.
 *
 * @param {string} repoDir Repository root directory.
 * @param {object} claims Result of parseInstructionClaims.
 * @param {string} filePath Repo-relative path of the instruction document.
 * @returns {Array<object>} Structured findings.
 */
export function compareClaimsWithRepo(repoDir, claims, filePath) {
  if (!isPlainObject(claims)) {
    throw new TypeError("claims must be an object produced by parseInstructionClaims");
  }
  const packageJson = readPackageJson(repoDir);
  return [
    ...checkScripts(claims, filePath, packageJson),
    ...checkPaths(repoDir, claims, filePath),
    ...checkNodeVersion(repoDir, claims, filePath, packageJson),
    ...checkPackageManager(repoDir, claims, filePath),
  ];
}

/** Builds the sanitized child-process environment with GH_TOKEN removed. */
function buildChildEnv(extraEnv) {
  const env = { ...process.env };
  if (isPlainObject(extraEnv)) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (typeof value === "string") {
        env[key] = value;
      }
    }
  }
  delete env.GH_TOKEN;
  return env;
}

/** Human-readable failure description for a spawnSync result. */
function describeChildFailure(result) {
  if (result.error !== undefined) {
    return result.error.message;
  }
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  if (result.signal) {
    return `${stderr}${stderr === "" ? "" : "\n"}(killed by signal ${result.signal})`;
  }
  return stderr;
}

/** Executes one command after the safety verdict, capturing its outcome. */
function executeSingleCommand(repoDir, command, timeout, env) {
  const verdict = isCommandSafe(command);
  if (!verdict.safe) {
    return {
      command,
      status: "skipped_unsafe",
      exitCode: null,
      reason: verdict.reason,
      stdoutExcerpt: "",
      stderrExcerpt: "",
      durationMs: 0,
    };
  }
  const [program, ...args] = command.trim().split(/\s+/);
  const startedAt = Date.now();
  const result = spawnSync(program, args, {
    cwd: repoDir,
    timeout,
    env,
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const durationMs = Date.now() - startedAt;
  const exitCode = typeof result.status === "number" ? result.status : null;
  return {
    command,
    status: exitCode === 0 ? "passed" : "failed",
    exitCode,
    reason: "",
    stdoutExcerpt: truncate(typeof result.stdout === "string" ? result.stdout : ""),
    stderrExcerpt: truncate(describeChildFailure(result)),
    durationMs,
  };
}

/**
 * Runs documented commands that pass the safe command allowlist.
 *
 * Unsafe commands are recorded as skipped instead of being executed.
 *
 * @param {string} repoDir Repository root used as the working directory.
 * @param {string[]} commands Command lines to execute.
 * @param {{ timeout?: number, env?: object }} [options] Per-command timeout (default 60000 ms) and extra environment.
 * @returns {Array<object>} One result object per command, in input order.
 */
export function executeDocumentedCommands(repoDir, commands, options = {}) {
  if (typeof repoDir !== "string" || repoDir === "") {
    throw new TypeError("repoDir must be a non-empty string");
  }
  if (!Array.isArray(commands)) {
    throw new TypeError("commands must be an array of command strings");
  }
  const root = resolve(repoDir);
  const timeout = Number.isFinite(options.timeout) && options.timeout > 0 ? options.timeout : DEFAULT_TIMEOUT_MS;
  const env = buildChildEnv(options.env);
  return commands.map((command) => executeSingleCommand(root, command, timeout, env));
}

/**
 * Runs the full deterministic check over a repository.
 *
 * Finds the instruction files present in the repository, parses their claims,
 * compares those claims with the repository state and (unless skipped)
 * executes the documented commands that are safe to run.
 *
 * @param {string} repoDir Repository root directory.
 * @param {{ skipCommands?: boolean, timeout?: number, env?: object }} [options] Options forwarded to executeDocumentedCommands.
 * @returns {object} Structured check report.
 */
export function runDeterministicCheck(repoDir, options = {}) {
  if (typeof repoDir !== "string" || repoDir === "") {
    throw new TypeError("repoDir must be a non-empty string");
  }
  const root = resolve(repoDir);
  let stats = null;
  try {
    stats = statSync(root);
  } catch {
    stats = null;
  }
  if (stats === null || !stats.isDirectory()) {
    throw new Error(`Repository directory not found or not a directory: ${root}`);
  }
  const claimsByFile = {};
  const findings = [];
  const instructionFiles = [];
  for (const name of INSTRUCTION_FILES) {
    const documentPath = join(root, name);
    if (!existsSync(documentPath)) {
      continue;
    }
    instructionFiles.push(name);
    const claims = parseInstructionClaims(readFileSync(documentPath, "utf8"), name);
    claimsByFile[name] = claims;
    findings.push(...compareClaimsWithRepo(root, claims, name));
  }
  const commands = unique(Object.values(claimsByFile).flatMap((claims) => claims.commands));
  const commandResults = options.skipCommands === true ? [] : executeDocumentedCommands(root, commands, options);
  return {
    repoDir: root,
    checkedAt: new Date().toISOString(),
    instructionFiles,
    claimsByFile,
    findings,
    commandResults,
    summary: {
      totalFindings: findings.length,
      failedCommands: commandResults.filter((result) => result.status === "failed").length,
      passedCommands: commandResults.filter((result) => result.status === "passed").length,
      skippedUnsafeCommands: commandResults.filter((result) => result.status === "skipped_unsafe").length,
    },
  };
}