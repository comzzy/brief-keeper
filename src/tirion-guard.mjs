/**
 * Tirion PreToolUse guard: keeps automated edits limited to instruction files.
 *
 * Inspects a Tirion hook payload (tool name plus tool input) and blocks file
 * mutation tools or shell commands that would modify anything other than the
 * allowed instruction files (AGENTS.md, CLAUDE.md, CONTRIBUTING.md by default).
 *
 * Node.js 22+ ESM. Zero external dependencies.
 */

/** Instruction files the overnight agent is allowed to edit. */
export const DEFAULT_ALLOWED_FILES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md"];

/** Tool names (lowercased) that mutate files on disk. */
const FILE_MUTATION_TOOL_NAMES = new Set([
  "write",
  "write_file",
  "writefile",
  "edit",
  "edit_file",
  "editfile",
  "patch",
  "patch_file",
  "patchfile",
  "apply_patch",
  "applypatch",
  "create_file",
  "createfile",
  "delete_file",
  "deletefile",
  "remove_file",
  "removefile",
  "str_replace",
  "strreplace",
  "str_replace_editor",
  "strreplaceeditor",
  "search_replace",
  "searchreplace",
  "multiedit",
  "multi_edit",
  "notebook_edit",
  "notebookedit",
]);

/** Tool names (lowercased) that execute shell commands. */
const SHELL_TOOL_NAMES = new Set([
  "shell",
  "bash",
  "sh",
  "zsh",
  "fish",
  "powershell",
  "pwsh",
  "cmd",
  "command",
  "commandprompt",
  "terminal",
  "exec",
  "execute",
  "run_command",
  "runcommand",
  "run_shell_command",
  "runshellcommand",
]);

/** Tool input fields that may carry a file target. */
const TARGET_FIELDS = ["path", "file_path", "filePath", "target", "file", "filename"];

/** Tool names suggesting command execution when not in SHELL_TOOL_NAMES. */
const SHELL_NAME_HINT = /shell|bash|terminal|exec|command|run/i;

/** True when the value is a non-array object. */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Lowercases and trims a tool name for set lookups. */
function normalizeToolName(name) {
  return typeof name === "string" ? name.trim().toLowerCase() : "";
}

/** Normalizes a target path: trimmed, forward slashes, no leading "./". */
function normalizeRelativePath(target) {
  return String(target).trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Returns the final path segment of a target path. */
function basenameOf(target) {
  const segments = normalizeRelativePath(target).replace(/\/+$/, "").split("/");
  return segments[segments.length - 1] ?? "";
}

/** Strips one layer of surrounding single or double quotes. */
function unquote(token) {
  if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
    return token.slice(1, -1);
  }
  return token;
}

/** Normalizes the allowlist to trimmed, slash-normalized entries. */
function normalizeAllowedFiles(allowedFiles) {
  if (!Array.isArray(allowedFiles)) {
    return [];
  }
  return allowedFiles
    .filter((entry) => typeof entry === "string" && entry.trim() !== "")
    .map((entry) => normalizeRelativePath(entry));
}

/** Builds the allowlist predicate matching basenames and relative paths. */
function makeAllowedMatcher(allowedFiles) {
  const entries = normalizeAllowedFiles(allowedFiles);
  const relativePaths = new Set(entries);
  const basenames = new Set(entries.map((entry) => basenameOf(entry)));
  return (target) => {
    if (typeof target !== "string" || target.trim() === "") {
      return false;
    }
    const normalized = normalizeRelativePath(target);
    return relativePaths.has(normalized) || basenames.has(basenameOf(normalized));
  };
}

/** Renders the allowlist for human-readable block reasons. */
function describeAllowedFiles(allowedFiles) {
  const entries = normalizeAllowedFiles(allowedFiles);
  return entries.length === 0 ? "none" : entries.join(", ");
}

/** Collects target paths from a tool input object. */
function extractTargetPaths(toolInput) {
  const paths = [];
  for (const field of TARGET_FIELDS) {
    const value = toolInput[field];
    if (typeof value === "string" && value.trim() !== "") {
      paths.push(value);
    }
  }
  if (Array.isArray(toolInput.operations)) {
    for (const operation of toolInput.operations) {
      if (isPlainObject(operation) && typeof operation.path === "string" && operation.path.trim() !== "") {
        paths.push(operation.path);
      }
    }
  }
  return paths;
}

/** Output redirection with an optional file descriptor prefix, e.g. "2> log". */
const REDIRECT_PATTERN = /\d*>{1,2}\s*("[^"]*"|'[^']*'|[^\s;&|<>]+)/;

/** Extracts the redirection target of a segment, or null (fd duplicates excluded). */
function findRedirectTarget(segment) {
  const match = REDIRECT_PATTERN.exec(segment);
  if (match === null) {
    return null;
  }
  const target = unquote(match[1]);
  return target.startsWith("&") ? null : target;
}

/** True for tokens that are neither empty nor flags. */
function isPlainToken(token) {
  return token !== "" && !token.startsWith("-");
}

/** True for sed s/// expression tokens. */
function isSedExpression(token) {
  return /^s[^a-zA-Z0-9]/.test(token);
}

/** True when sed args contain an in-place editing flag. */
function hasInPlaceFlag(args) {
  return args.some((arg) => arg === "--in-place" || /^-i\b/.test(arg));
}

/** Returns a violation for the first non-allowed target, or null. */
function firstViolation(targets, isAllowed, mechanism) {
  for (const target of targets) {
    if (!isAllowed(target)) {
      return { mechanism, target };
    }
  }
  return null;
}

/** Returns the first allowlist violation in one command segment, or null. */
function findSegmentViolation(segment, isAllowed) {
  const redirectTarget = findRedirectTarget(segment);
  if (redirectTarget !== null && !isAllowed(redirectTarget)) {
    return { mechanism: "output redirection", target: redirectTarget };
  }
  const tokens = segment.trim().split(/\s+/).filter((token) => token !== "");
  if (tokens.length === 0) {
    return null;
  }
  const program = basenameOf(tokens[0]);
  const args = tokens.slice(1).map(unquote);
  const plainArgs = args.filter(isPlainToken);
  if (program === "sed" && hasInPlaceFlag(args)) {
    return firstViolation(
      plainArgs.filter((arg) => !isSedExpression(arg)),
      isAllowed,
      "sed in-place edit",
    );
  }
  if (program === "tee") {
    return firstViolation(plainArgs, isAllowed, "tee write");
  }
  if (program === "rm" || program === "rmdir" || program === "mv") {
    return firstViolation(plainArgs, isAllowed, program === "mv" ? "mv relocation" : "file removal");
  }
  if (program === "cp") {
    const destination = plainArgs[plainArgs.length - 1];
    return destination === undefined ? null : firstViolation([destination], isAllowed, "cp copy");
  }
  return null;
}

/** Splits a command line into segments at control operators. */
function splitCommandSegments(command) {
  return command.split(/[;&|]/);
}

/** Returns the first allowlist violation across command segments, or null. */
function analyzeShellCommand(command, isAllowed) {
  for (const segment of splitCommandSegments(command)) {
    const violation = findSegmentViolation(segment, isAllowed);
    if (violation !== null) {
      return violation;
    }
  }
  return null;
}

/**
 * Evaluates a Tirion PreToolUse payload against the instruction-file allowlist.
 *
 * File mutation tools targeting non-allowed files and shell commands that would
 * modify non-allowed files (redirection, sed -i, tee, rm, mv, cp) are blocked
 * with exit code 2; everything else is allowed.
 *
 * @param {object} payload Hook payload carrying the tool name and tool input.
 * @param {string[]} [allowedFiles] Allowed files, matched by basename or relative path.
 * @returns {{ allowed: boolean, exitCode: number, reason: string }} Guard verdict.
 */
export function evaluateToolGuard(payload, allowedFiles = DEFAULT_ALLOWED_FILES) {
  if (!isPlainObject(payload)) {
    return { allowed: false, exitCode: 2, reason: "Blocked: hook payload is not an object" };
  }
  const toolName = normalizeToolName(payload.tool_name ?? payload.tool ?? payload.toolName);
  const rawInput = payload.tool_input ?? payload.input ?? payload.arguments ?? {};
  const toolInput = isPlainObject(rawInput) ? rawInput : {};
  const isAllowed = makeAllowedMatcher(allowedFiles);
  const allowedList = describeAllowedFiles(allowedFiles);
  if (FILE_MUTATION_TOOL_NAMES.has(toolName)) {
    for (const target of extractTargetPaths(toolInput)) {
      if (!isAllowed(target)) {
        return {
          allowed: false,
          exitCode: 2,
          reason: `Blocked: file tool "${toolName}" targets "${target}", which is not an allowed file (allowed: ${allowedList})`,
        };
      }
    }
    return { allowed: true, exitCode: 0, reason: "Allowed" };
  }
  const command = typeof toolInput.command === "string" ? toolInput.command : "";
  const isShellTool = SHELL_TOOL_NAMES.has(toolName) || (command !== "" && SHELL_NAME_HINT.test(toolName));
  if (isShellTool && command !== "") {
    const violation = analyzeShellCommand(command, isAllowed);
    if (violation !== null) {
      return {
        allowed: false,
        exitCode: 2,
        reason: `Blocked: shell command attempts to modify "${violation.target}" via ${violation.mechanism}; only these files may be modified (allowed: ${allowedList})`,
      };
    }
  }
  return { allowed: true, exitCode: 0, reason: "Allowed" };
}