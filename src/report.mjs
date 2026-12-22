/**
 * Morning report rendering for Brief-Keeper.
 *
 * Pure rendering module: it takes the structured run result produced by the
 * workflow (src/workflow.mjs) and renders it as Markdown and as a
 * self-contained, responsive HTML page. No network access, no external CDN
 * dependencies, and no side effects beyond the two files that
 * writeMorningReports persists.
 *
 * Node.js 22+ ESM. Zero external dependencies.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Markdown file name written into the output directory. */
const MARKDOWN_FILENAME = "morning-report.md";

/** HTML file name written into the output directory. */
const HTML_FILENAME = "morning-report.html";

/** Placeholder shown whenever a report field carries no value. */
const EMPTY_PLACEHOLDER = "—";

/** Section headings of the report, in the fixed order the pipeline promises. */
export const REPORT_SECTIONS = Object.freeze([
  "Executive Summary",
  "Verified Fixes & Open PRs",
  "Before & After Command Exit Codes",
  "What Went Wrong, Skipped & Needs Human Review",
  "Crash & Resume Audit",
]);

/** True when the value is a non-array object. */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads one field of a possibly-missing record. */
function field(source, key) {
  return isRecord(source) ? source[key] : undefined;
}

/** Returns the value as an array, or an empty array. */
function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/** Renders text for humans, with a placeholder for missing values. */
function textOf(value, placeholder = EMPTY_PLACEHOLDER) {
  if (typeof value === "string" && value.trim() !== "") {
    return value.trim();
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return placeholder;
}

/** Normalizes a status string for badge matching. */
function normalizeStatus(status) {
  return typeof status === "string" ? status.trim().toLowerCase() : "";
}

/** Statuses rendered with the green badge. */
const GREEN_STATUSES = new Set(["passed", "ok", "fixed", "succeeded", "completed", "green", "yes"]);

/** Statuses rendered with the red badge. */
const RED_STATUSES = new Set(["failed", "error", "fetch_error", "red", "broken", "no"]);

/** Maps a status onto a badge tone; unknown statuses stay amber (never falsely green). */
function badgeTone(status) {
  const value = normalizeStatus(status);
  if (GREEN_STATUSES.has(value)) {
    return "green";
  }
  if (RED_STATUSES.has(value)) {
    return "red";
  }
  return "amber";
}

/** Formats an exit code for tables and lists. */
function formatExitCode(exitCode) {
  return typeof exitCode === "number" ? String(exitCode) : EMPTY_PLACEHOLDER;
}

/** Formats an ISO timestamp, or a placeholder when absent. */
function formatTimestamp(value) {
  if (typeof value !== "string" || value.trim() === "") {
    return EMPTY_PLACEHOLDER;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value.trim() : parsed.toISOString();
}

/** Formats a duration in milliseconds as a compact human string. */
function formatDuration(durationMs) {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    return EMPTY_PLACEHOLDER;
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  const totalSeconds = Math.round(durationMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (hours > 0) {
    parts.push(`${hours}h`);
  }
  if (hours > 0 || minutes > 0) {
    parts.push(`${String(minutes).padStart(2, "0")}m`);
  }
  parts.push(`${String(seconds).padStart(2, "0")}s`);
  return parts.join(" ");
}

/** Escapes Markdown table cells: pipes and newlines would break the table. */
function markdownCell(text) {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/** Renders one Markdown bullet from a label and a value. */
function bullet(label, value) {
  return `- **${label}:** ${value}`;
}

/** Builds the Executive Summary section lines. */
function markdownExecutiveSummary(runResult) {
  const model = field(runResult, "model");
  const provider = textOf(field(model, "provider"));
  const modelName = textOf(field(model, "model"));
  const duration = formatDuration(field(runResult, "durationMs"));
  return [
    "## 1. Executive Summary",
    "",
    bullet("Target repo", markdownCell(textOf(field(runResult, "repo")))),
    bullet("Run ID", markdownCell(textOf(field(runResult, "runId")))),
    bullet("Status", textOf(field(runResult, "status"))),
    bullet("Started", textOf(formatTimestamp(field(runResult, "startedAt")))),
    bullet("Finished", textOf(formatTimestamp(field(runResult, "finishedAt")))),
    bullet("Model provider", `${markdownCell(provider)} (${markdownCell(modelName)})`),
    bullet("Duration", duration),
    "",
  ];
}

/** Builds the Verified Fixes & Open PRs section lines. */
function markdownFixSection(runResult) {
  const fix = field(runResult, "fix");
  const sonar = field(runResult, "sonar");
  const approval = field(runResult, "approval");
  const lines = ["## 2. Verified Fixes & Open PRs", ""];
  if (!isRecord(fix) || fix.skipped === true) {
    lines.push(
      `- No verified drift required a code fix in this shift${isRecord(fix) && typeof fix.skipReason === "string" ? ` (${markdownCell(fix.skipReason)})` : ""}.`,
      "",
    );
    return lines;
  }
  const branch = textOf(field(fix, "branch"));
  const prUrl = textOf(field(fix, "prUrl"));
  const modifiedFiles = asArray(field(fix, "modifiedFiles"));
  lines.push(bullet("Branch", markdownCell(branch)));
  lines.push(bullet("PR URL", prUrl === EMPTY_PLACEHOLDER ? prUrl : `<${prUrl}>`));
  lines.push(
    bullet(
      "Files modified",
      modifiedFiles.length === 0
        ? "none recorded"
        : modifiedFiles.map((file) => markdownCell(textOf(typeof file === "string" ? file : field(file, "path")))).join(", "),
    ),
  );
  const onlyInstruction = field(fix, "instructionFilesOnly");
  lines.push(
    bullet(
      "Instruction-file-only verification",
      onlyInstruction === true
        ? "PASSED — only instruction files (AGENTS.md, CLAUDE.md, CONTRIBUTING.md) were edited"
        : onlyInstruction === false
          ? "FAILED — files outside the instruction-file allowlist were touched"
          : "not recorded",
    ),
  );
  const sonarStatus = textOf(field(sonar, "status"));
  const sonarReason = textOf(field(sonar, "reason"));
  lines.push(bullet("SonarQube quality gate", `${sonarStatus} — ${markdownCell(sonarReason)}`));
  const approvalStatus = textOf(field(approval, "status"), "awaiting_human_review");
  lines.push(
    bullet(
      "Approval Inbox status",
      `${markdownCell(approvalStatus)} — the PR is **never auto-merged**; a human must review and merge it`,
    ),
  );
  lines.push("");
  return lines;
}

/** Builds the Before & After Command Exit Codes section lines. */
function markdownCommandTable(runResult) {
  const lines = ["## 3. Before & After Command Exit Codes", ""];
  const commands = asArray(field(runResult, "commands"));
  if (commands.length === 0) {
    lines.push("No documented commands were captured for this repository.", "");
    return lines;
  }
  lines.push("| Command | Before status | Before exitCode | After status | After exitCode |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const entry of commands) {
    const before = field(entry, "before");
    const after = field(entry, "after");
    lines.push(
      `| ${markdownCell(textOf(field(entry, "command")))} ` +
        `| ${markdownCell(textOf(field(before, "status")))} ` +
        `| ${markdownCell(formatExitCode(field(before, "exitCode")))} ` +
        `| ${markdownCell(textOf(field(after, "status")))} ` +
        `| ${markdownCell(formatExitCode(field(after, "exitCode")))} |`,
    );
  }
  lines.push("");
  return lines;
}

/** Collects one human-readable line per needs_human item. */
function needsHumanLines(items) {
  return asArray(items).map((item) => {
    if (typeof item === "string") {
      return item;
    }
    const message = textOf(field(item, "message"), textOf(field(item, "reason"), textOf(field(item, "detail"))));
    const source = textOf(field(item, "source"), textOf(field(item, "command")));
    return source === EMPTY_PLACEHOLDER ? message : `${message} (source: ${source})`;
  });
}

/** Builds the What Went Wrong, Skipped & Needs Human Review section lines. */
function markdownProblemsSection(runResult) {
  const problems = field(runResult, "problems");
  const sonar = field(runResult, "sonar");
  const lines = [
    "## 4. What Went Wrong, Skipped & Needs Human Review",
    "",
    "> This section is intentionally candid. Everything the shift could not do, " +
      "skipped, or could not verify is listed here in full.",
    "",
  ];
  const skippedUnsafe = asArray(field(problems, "skippedUnsafe"));
  lines.push("### Skipped (unsafe) commands", "");
  if (skippedUnsafe.length === 0) {
    lines.push("- None: every documented command was either safe to run or absent.", "");
  } else {
    for (const item of skippedUnsafe) {
      const command = textOf(typeof item === "string" ? item : field(item, "command"));
      const reason = textOf(field(item, "reason"));
      lines.push(`- \`${markdownCell(command)}\` — skipped: ${markdownCell(reason)}`);
    }
    lines.push("");
  }
  lines.push("### Needs human review (Reviewer agent)", "");
  const needsHuman = needsHumanLines(field(problems, "needsHuman"));
  if (needsHuman.length === 0) {
    lines.push("- None reported by the Reviewer agent.", "");
  } else {
    for (const item of needsHuman) {
      lines.push(`- ${markdownCell(item)}`);
    }
    lines.push("");
  }
  lines.push("### SonarQube conditions", "");
  const sonarStatus = normalizeStatus(field(sonar, "status"));
  const sonarConditions = asArray(field(sonar, "conditions"));
  if (sonarStatus === "" || sonarStatus === "ok") {
    lines.push("- Quality gate passed (or was not part of this shift).", "");
  } else if (sonarStatus === "not_configured") {
    lines.push(
      `- **not_configured** — ${markdownCell(textOf(field(sonar, "reason")))}. No gate result is claimed; this is NOT a pass.`,
      "",
    );
  } else {
    lines.push(`- **${markdownCell(sonarStatus)}** — ${markdownCell(textOf(field(sonar, "reason")))}`);
    for (const condition of sonarConditions) {
      const status = textOf(field(condition, "status"));
      const metric = textOf(field(condition, "metricKey"), textOf(field(condition, "metric")));
      const actual = textOf(field(condition, "actualValue"));
      lines.push(`  - condition ${markdownCell(metric)}: ${markdownCell(status)} (actual: ${markdownCell(actual)})`);
    }
  }
  lines.push("");
  lines.push("### Errors & warnings encountered during the shift", "");
  const errors = asArray(field(problems, "errors")).map((item) => textOf(item));
  const warnings = asArray(field(problems, "warnings")).map((item) => textOf(item));
  if (errors.length === 0 && warnings.length === 0) {
    lines.push("- None recorded.", "");
  } else {
    for (const item of errors) {
      lines.push(`- ERROR: ${markdownCell(item)}`);
    }
    for (const item of warnings) {
      lines.push(`- WARNING: ${markdownCell(item)}`);
    }
  }
  lines.push("");
  return lines;
}

/** Builds the Crash & Resume Audit section lines. */
function markdownCrashAuditSection(runResult) {
  const audit = field(runResult, "crashAudit");
  const lines = ["## 5. Crash & Resume Audit", ""];
  const checkpoints = field(audit, "checkpointsPersisted");
  lines.push(bullet("Checkpoints persisted", typeof checkpoints === "number" ? String(checkpoints) : EMPTY_PLACEHOLDER));
  const resumed = field(audit, "resumed");
  if (resumed === true) {
    const from = textOf(field(audit, "resumedFromRunId"));
    lines.push(bullet("Resumed from a crash", `YES — resumed run \`${markdownCell(from)}\``));
    const skipped = asArray(field(audit, "skippedOnResume"));
    lines.push(
      bullet(
        "Completed steps skipped on resume",
        skipped.length === 0 ? "none recorded" : skipped.map((step) => markdownCell(textOf(step))).join(", "),
      ),
    );
  } else {
    lines.push(bullet("Resumed from a crash", "NO — this was a clean run (no crash checkpoint was resumed)"));
  }
  const replays = asArray(field(audit, "idempotentReplays"));
  lines.push(
    bullet(
      "Idempotency replays preventing duplicate PRs",
      replays.length === 0
        ? "none — no previously recorded finding was replayed this run"
        : replays.map((item) => markdownCell(textOf(item))).join("; "),
    ),
  );
  lines.push("");
  return lines;
}

/**
 * Renders the morning report as Markdown.
 *
 * @param {object} runResult Structured run result from the workflow.
 * @returns {string} Markdown document with the five fixed report sections.
 */
export function renderMorningReportMarkdown(runResult) {
  if (!isRecord(runResult)) {
    throw new TypeError("runResult must be an object");
  }
  const header = [
    "# Brief-Keeper Morning Report",
    "",
    `Generated: ${formatTimestamp(new Date().toISOString())}`,
    "",
  ];
  const sections = [
    ...markdownExecutiveSummary(runResult),
    ...markdownFixSection(runResult),
    ...markdownCommandTable(runResult),
    ...markdownProblemsSection(runResult),
    ...markdownCrashAuditSection(runResult),
  ];
  return `${[...header, ...sections].join("\n")}`;
}

/**
 * Renders the morning report as a self-contained, responsive HTML page.
 *
 * @param {object} runResult Structured run result from the workflow.
 * @returns {string} HTML document with the five fixed report sections.
 */
export function renderMorningReportHtml(runResult) {
  if (!isRecord(runResult)) {
    throw new TypeError("runResult must be an object");
  }
  return renderHtmlPage(
    "Brief-Keeper Morning Report",
    renderMarkdownToHtml(renderMorningReportMarkdown(runResult)),
  );
}

/** Escapes the characters that would break an HTML text node. */
function escapeHtml(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Converts the inline Markdown subset (code spans, bold, autolinks) to safe HTML. */
function inlineMarkdownToHtml(text) {
  const escaped = escapeHtml(text);
  return escaped
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/&lt;(https?:\/\/[^\s&gt;]+)&gt;/g, '<a href="$1">$1</a>');
}

/** Splits one Markdown table row into trimmed cell texts, honouring escaped pipes. */
function splitTableRow(line) {
  const trimmed = line.trim();
  const inner = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  const withoutTail = inner.endsWith("|") ? inner.slice(0, -1) : inner;
  return withoutTail.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

/** True when every cell of a table row is a Markdown separator cell. */
function isSeparatorRow(cells) {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

/** Renders one Markdown table block (header row, separator, body rows). */
function renderTableBlock(block) {
  const rows = block
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|"))
    .map(splitTableRow);
  if (rows.length === 0) {
    return "";
  }
  const [header, ...rest] = rows;
  const bodyRows = rest.filter((row) => !isSeparatorRow(row));
  const headerHtml = header.map((cell) => `<th>${inlineMarkdownToHtml(cell)}</th>`).join("");
  const bodyHtml = bodyRows
    .map((row) => `<tr>${row.map((cell) => `<td>${inlineMarkdownToHtml(cell)}</td>`).join("")}</tr>`)
    .join("\n");
  return `<div class="table-wrap"><table><thead><tr>${headerHtml}</tr></thead><tbody>\n${bodyHtml}\n</tbody></table></div>`;
}

/** Renders one Markdown bullet-list block (flat; indentation is ignored). */
function renderListBlock(block) {
  const items = block
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => `<li>${inlineMarkdownToHtml(line.slice(2))}</li>`)
    .join("\n");
  return `<ul>\n${items}\n</ul>`;
}

/** Renders one Markdown blockquote block. */
function renderQuoteBlock(block) {
  const text = block
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(">"))
    .map((line) => line.replace(/^>\s?/, ""))
    .join(" ");
  return `<blockquote><p>${inlineMarkdownToHtml(text)}</p></blockquote>`;
}

/** Renders one heading block. */
function renderHeadingBlock(block) {
  const match = /^(#{1,6})\s+(\S.*)$/.exec(block.split(/\r?\n/)[0].trim());
  if (match === null) {
    return `<p>${inlineMarkdownToHtml(block)}</p>`;
  }
  const level = match[1].length;
  return `<h${level}>${inlineMarkdownToHtml(match[2])}</h${level}>`;
}

/** Converts the Markdown subset the report renderer emits into HTML blocks. */
function renderMarkdownToHtml(markdown) {
  const parts = [];
  for (const block of markdown.split(/\n{2,}/)) {
    const trimmed = block.trim();
    if (trimmed === "") {
      continue;
    }
    if (trimmed.startsWith("|")) {
      parts.push(renderTableBlock(trimmed));
    } else if (trimmed.startsWith("- ")) {
      parts.push(renderListBlock(trimmed));
    } else if (trimmed.startsWith(">")) {
      parts.push(renderQuoteBlock(trimmed));
    } else if (trimmed.startsWith("#")) {
      parts.push(renderHeadingBlock(trimmed));
    } else {
      parts.push(`<p>${inlineMarkdownToHtml(trimmed)}</p>`);
    }
  }
  return parts.join("\n");
}

/** Wraps rendered HTML blocks in a self-contained, responsive page (no external assets). */
function renderHtmlPage(title, bodyHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; line-height: 1.55; margin: 0; background: light-dark(#ffffff, #0d1117); color: light-dark(#1f2328, #e6edf3); }
  main { max-width: 60rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; }
  h1, h2, h3 { line-height: 1.25; }
  h2 { border-bottom: 1px solid light-dark(#d0d7de, #30363d); padding-bottom: .3rem; }
  .table-wrap { overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; font-size: .95rem; }
  th, td { border: 1px solid light-dark(#d0d7de, #30363d); padding: .4rem .6rem; text-align: left; vertical-align: top; }
  thead th { background: light-dark(#f6f8fa, #161b22); }
  blockquote { border-left: 4px solid light-dark(#d0d7de, #30363d); margin: 1rem 0; padding: .2rem 1rem; color: light-dark(#57606a, #9da7b3); }
  code { background: light-dark(#f6f8fa, #161b22); border-radius: 4px; padding: .1rem .3rem; font-size: .9em; }
  a { color: light-dark(#0969da, #4493f8); }
</style>
</head>
<body>
<main>
${bodyHtml}
</main>
</body>
</html>
`;
}

/**
 * Renders and persists the morning report (Markdown + self-contained HTML).
 *
 * @param {object} runResult Structured run result from the workflow.
 * @param {string} outputDir Directory the two report files are written into (created if missing).
 * @returns {{ outputDir: string, markdownPath: string, htmlPath: string }} The written report paths.
 */
export function writeMorningReports(runResult, outputDir) {
  if (!isRecord(runResult)) {
    throw new TypeError("runResult must be an object");
  }
  if (typeof outputDir !== "string" || outputDir.trim() === "") {
    throw new TypeError("outputDir must be a non-empty string");
  }
  const markdown = renderMorningReportMarkdown(runResult);
  const html = renderMorningReportHtml(runResult);
  mkdirSync(outputDir, { recursive: true });
  const markdownPath = join(outputDir, MARKDOWN_FILENAME);
  const htmlPath = join(outputDir, HTML_FILENAME);
  writeFileSync(markdownPath, markdown, "utf8");
  writeFileSync(htmlPath, html, "utf8");
  return { outputDir, markdownPath, htmlPath };
}