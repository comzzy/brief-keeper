import "./style.css";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Render `backtick` spans in report text as inline code, escaping everything else.
const rich = (s) => esc(s).replace(/\x60([^\x60]+)\x60/g, '<code class="inl">$1</code>');

const WAT = "Africa/Lagos";
const fmtTime = (iso) =>
  iso ? new Intl.DateTimeFormat("en-GB", { timeZone: WAT, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date(iso)) : "—";
const fmtDate = (iso) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: WAT, day: "2-digit", month: "short", year: "numeric" }).format(new Date(iso));
const short = (h, n = 7) => (h ? String(h).slice(0, n) : "—");
const secs = (a, b) => ((new Date(b) - new Date(a)) / 1000).toFixed(1) + " s";

function statusClass(status) {
  if (status === "passed" || status === "succeeded" || status === "verified") return "ok";
  if (status === "failed" || status === "crashed") return "bad";
  if (!status) return "neutral";
  return "warn";
}

// The Morning Report is loaded from the live backend, which reads the published
// shift-report.json straight from comzzy/brief-keeper main on GitHub.
let LIVE = null;
async function load() {
  const res = await fetch("/api/live-status", { cache: "no-store" });
  if (!res.ok) throw new Error("/api/live-status " + res.status);
  const live = await res.json();
  if (!live || !live.shiftReport || !live.shiftReport.report) {
    throw new Error("live shift report unavailable" + (live && live.fallbackReason ? ": " + live.fallbackReason : ""));
  }
  LIVE = live;
  const report = live.shiftReport.report;
  report.__live = live;
  return report;
}

function applyLiveToReport(d) {
  const live = d.__live;
  if (!live) return;
  // Overlay the live PR state from GitHub onto the recorded ticket.
  const pr = live.pullRequest;
  if (pr) {
    const link = [...document.querySelectorAll("#ticket-rows a")].find((a) => a.href === d.pullRequest.url);
    if (link) link.insertAdjacentHTML("afterend", ' <span class="status ' + (pr.merged ? "ok" : pr.state === "open" ? "ok" : "neutral") + '" id="ticket-pr-live">' + esc(pr.merged ? "merged" : pr.state) + " · live</span>");
    d.pullRequest.state = pr.merged ? "merged" : pr.state;
  }
}

function fillStatic(d) {
  const map = { runId: d.run.runId, status: d.run.status, targetRepo: d.run.targetRepo, branch: d.pullRequest.branch };
  $$("[data-f]").forEach((el) => {
    const v = map[el.dataset.f];
    if (v != null) el.textContent = v;
  });
}

// Build an element with a class and plain text (textContent, never innerHTML).
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

// Build an external link whose label is set as plain text.
function extLink(href, label) {
  const a = el("a", null, label);
  a.href = String(href ?? "");
  a.target = "_blank";
  a.rel = "noopener";
  return a;
}

// Ticket rows are built with DOM nodes and textContent, so report data can
// never be parsed as HTML.
function renderTicket(d) {
  const pr = d.pullRequest;
  const target = el("dd");
  target.append(extLink(d.run.targetRepoUrl, d.run.targetRepo));
  const pull = el("dd");
  pull.append(extLink(pr.url, "#" + pr.number + " " + pr.title));
  const approval = el("dd");
  approval.append(el("span", "status warn", d.approvalInbox.status));
  const rows = [
    ["Run", el("dd", null, d.run.runId)],
    ["Date", el("dd", null, fmtDate(d.run.startedAt))],
    ["Target", target],
    ["Started", el("dd", null, fmtTime(d.run.startedAt) + " WAT")],
    ["Finished", el("dd", null, fmtTime(d.run.finishedAt) + " WAT")],
    ["Duration", el("dd", null, d.run.duration)],
    ["Model", el("dd", null, d.run.model.provider + " / " + d.run.model.model)],
    ["Branch", el("dd", null, pr.branch)],
    ["Commit", el("dd", null, short(pr.headSha))],
    ["Pull request", pull],
    ["Approval", approval],
  ];
  const frag = document.createDocumentFragment();
  for (const [k, dd] of rows) {
    const row = el("div");
    row.append(el("dt", null, k), dd);
    frag.append(row);
  }
  $("#ticket-rows").replaceChildren(frag);
}

function renderMetrics(d) {
  const c = d.verify.comparison;
  const items = [
    [esc(c.findingsBefore) + ' <small>→ ' + esc(c.findingsAfter) + "</small>", "Drift findings in AGENTS.md, before → after"],
    [esc(c.failedCommandsBefore) + ' <small>→ ' + esc(c.failedCommandsAfter) + "</small>", "Failing documented commands, before → after"],
    ["1 <small>PR</small>", "Opened, 0 duplicates after crash and resume"],
    [esc(d.project.tests.passed) + "<small>/" + esc(d.project.tests.total) + "</small>", "Unit tests passing · " + esc(d.project.coverage.lines) + "% line coverage"],
  ];
  $("#metrics").innerHTML = items
    .map(([v, l]) => '<li><div class="metric-value">' + v + '</div><div class="metric-label">' + esc(l) + "</div></li>")
    .join("");
}

/* ---------------- Replay ---------------- */
function buildSteps(d) {
  const r = d.run;
  const s = d.scout;
  const log = r.shiftLog;
  const resumeStart = log.find((e) => e.mode === "manual_resume" && e.event === "start");
  const j = journal(d);
  return [
    {
      id: "start",
      name: "start",
      time: r.startedAt,
      state: "ok",
      label: "completed",
      title: "Shift started",
      text: "Brief Keeper began a single pass over " + r.targetRepo + " with run id " + r.runId + ".",
      facts: [["mode", "once"], ["repo", r.targetRepo], ["logged", fmtTime(log[0]?.timestamp) + " WAT"]],
      ckptName: "runs/shift.jsonl · start",
      ckpt: log[0],
    },
    {
      id: "scout_check",
      name: "scout_check",
      time: s.at,
      state: "ok",
      label: "completed",
      title: "Scout checked every claim",
      text: "Parsed " + s.instructionFiles.join(", ") + " and compared its commands, paths and Node version against package.json and the real file tree. Found " + s.findings.length + " drift findings and 1 failing command.",
      facts: [
        ["elapsed", secs(r.startedAt, s.at) + " since start"],
        ["findings", String(s.summary.totalFindings)],
        ["failed cmds", String(s.summary.failedCommands)],
        ["skipped", String(s.summary.skippedUnsafeCommands) + " unsafe"],
      ],
      ckptName: "run-context · steps.scout_check",
      ckpt: {
        step: "scout_check",
        at: s.at,
        defaultBranch: r.defaultBranch,
        instructionFiles: s.instructionFiles,
        claims: { commands: s.claims.commands, paths: s.claims.paths, nodeVersion: s.claims.nodeVersion },
        findings: s.findings.map((f) => ({ category: f.category, severity: f.severity, claim: f.claim, actual: f.actual })),
        summary: s.summary,
      },
    },
    {
      id: "review_findings",
      name: "review_findings",
      time: d.review.at,
      state: "ok",
      label: "completed",
      title: "Reviewer triaged the evidence",
      text: "The Omega Reviewer agent on " + r.model.model + " sorted the findings into " + d.review.triage.actionable_fix.length + " actionable fixes, " + d.review.triage.needs_human.length + " items for a human, and " + d.review.triage.skipped_unsafe.length + " unsafe command.",
      facts: [
        ["elapsed", secs(s.at, d.review.at) + " since scout"],
        ["actionable", String(d.review.triage.actionable_fix.length)],
        ["needs_human", String(d.review.triage.needs_human.length)],
        ["fallback", String(d.review.usedFallback)],
      ],
      ckptName: "run-context · steps.review_findings",
      ckpt: {
        step: "review_findings",
        at: d.review.at,
        sessionId: d.review.sessionId,
        usedFallback: d.review.usedFallback,
        triage: {
          actionable_fix: d.review.triage.actionable_fix.map((f) => f.id.slice(0, 12) + "… " + f.filePath),
          needs_human: d.review.triage.needs_human.length,
          skipped_unsafe: d.review.triage.skipped_unsafe,
        },
      },
    },
    {
      id: "tirion_fix",
      name: "tirion_fix",
      time: d.fix.at,
      state: "ok",
      label: "completed",
      title: "Tirion repaired AGENTS.md",
      text: "Tirion edited only instruction files on branch " + d.fix.branch + " and committed “" + d.fix.commitMessage + "” as " + short(d.pullRequest.headSha) + ".",
      facts: [
        ["elapsed", secs(d.review.at, d.fix.at) + " since review"],
        ["changed", d.fix.changedFiles.join(", ")],
        ["instr. only", String(d.pullRequest.instructionFilesOnly)],
        ["tirion exit", String(d.fix.tirionExitCode)],
      ],
      ckptName: "run-context · steps.tirion_fix",
      ckpt: {
        step: "tirion_fix",
        at: d.fix.at,
        branch: d.fix.branch,
        findingHash: d.pullRequest.findingHash,
        changedFiles: d.fix.changedFiles,
        instructionFilesOnly: d.pullRequest.instructionFilesOnly,
        committed: d.fix.committed,
        commitMessage: d.fix.commitMessage,
        tirion: { exitCode: d.fix.tirionExitCode, session_id: d.fix.tirionSessionId },
      },
    },
    {
      id: "crash",
      name: "SIGKILL 137",
      time: null,
      state: "bad",
      label: "exit 137",
      crash: true,
      title: "Process killed after tirion_fix",
      text: "The pull-the-plug test stopped the process with exit code 137 right after tirion_fix. The checkpoint had already been flushed to state/crash-checkpoints/" + r.runId + ".json, so the finished work survived.",
      facts: [
        ["exit code", "137"],
        ["after step", d.crashAudit.crashAfterStep],
        ["checkpoints", String(d.crashAudit.checkpointsPersisted) + " persisted"],
      ],
      ckptName: "checkpoint flushed to disk",
      ckpt: {
        file: "state/crash-checkpoints/" + r.runId + ".json",
        runId: r.runId,
        completedNodeIds: r.skippedCompletedSteps,
        exitCode: 137,
        note: "completed steps recorded by the resume",
      },
    },
    {
      id: "resume",
      name: "resume",
      time: r.resumedAt,
      state: "ok",
      label: "resumed",
      title: "Omega resumed from disk",
      text: "Resuming " + r.runId + " loaded the checkpoint and skipped the " + r.skippedCompletedSteps.length + " steps that had already completed, so Tirion was not asked to redo the repair.",
      facts: [
        ["mode", resumeStart?.mode ?? "manual_resume"],
        ["skipped", r.skippedCompletedSteps.join(", ")],
      ],
      ckptName: "run-context · resume",
      ckpt: {
        resumedFromCheckpoint: r.resumedFromCheckpoint,
        resumedFromRunId: r.runId,
        resumedAt: r.resumedAt,
        skippedCompletedSteps: r.skippedCompletedSteps,
      },
    },
    {
      id: "verify_and_gate",
      name: "verify_and_gate",
      time: d.verify.at,
      state: "ok",
      label: "completed",
      title: "Re-ran commands and checked the gate",
      text: "Every documented command was run again on the fix branch. Failing commands went from " + d.verify.comparison.failedCommandsBefore + " to " + d.verify.comparison.failedCommandsAfter + ". SonarQube Cloud is " + d.verify.sonar.status + ", which is recorded as-is and not counted as a pass.",
      facts: [
        ["elapsed", secs(r.resumedAt, d.verify.at) + " since resume"],
        ["failed after", String(d.verify.comparison.failedCommandsAfter)],
        ["findings", d.verify.comparison.findingsBefore + " → " + d.verify.comparison.findingsAfter],
        ["sonar", d.verify.sonar.status],
      ],
      ckptName: "run-context · steps.verify_and_gate",
      ckpt: {
        step: "verify_and_gate",
        at: d.verify.at,
        comparison: {
          failedCommandsBefore: d.verify.comparison.failedCommandsBefore,
          failedCommandsAfter: d.verify.comparison.failedCommandsAfter,
          findingsBefore: d.verify.comparison.findingsBefore,
          findingsAfter: d.verify.comparison.findingsAfter,
        },
        after: d.verify.after.summary,
        sonar: { status: d.verify.sonar.status, passed: d.verify.sonar.passed, reason: d.verify.sonar.reason },
      },
    },
    {
      id: "open_pr_and_queue",
      name: "PR #1 opened",
      time: d.pullRequest.createdAt,
      state: "ok",
      label: "queued",
      title: "One pull request, queued for review",
      text: "Brief Keeper opened " + d.run.targetRepo + "#" + d.pullRequest.number + " and placed it in the Approval Inbox as " + d.approvalInbox.status + ". The idempotency journal holds exactly 1 entry for this finding, so a replay cannot open a second PR.",
      facts: [
        ["elapsed", secs(d.verify.at, d.pullRequest.createdAt) + " since verify"],
        ["pr", d.pullRequest.url.replace("https://github.com/", "")],
        ["journal", "1 entry"],
        ["approval", d.approvalInbox.status],
      ],
      ckptName: "state/idempotency-journal.json",
      ckpt: j,
    },
  ];
}

function journal(d) {
  return d.idempotencyJournal;
}

function highlightJson(obj) {
  const json = JSON.stringify(obj, null, 2);
  return esc(json).replace(
    /(&quot;(?:\\.|[^&\\]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|-?\b\d+(?:\.\d+)?\b/g,
    (m, str, colon, lit) => {
      if (str) return colon ? '<span class="j-key">' + str + "</span>" + colon : '<span class="j-str">' + str + "</span>";
      return '<span class="j-num">' + m + "</span>";
    },
  );
}

function setupReplay(d) {
  const steps = buildSteps(d);
  const track = $("#rp-track");
  track.innerHTML = steps
    .map(
      (s, i) =>
        '<li data-i="' + i + '" class="' + (s.crash ? "crash" : "") + '" tabindex="0" role="button" aria-label="Go to step ' + (i + 1) + ": " + esc(s.name) + '">' +
        '<span class="node"></span><span class="t-name">' + esc(s.name) + '</span><span class="t-time">' + (s.time ? fmtTime(s.time) : "exit 137") + "</span></li>",
    )
    .join("");
  let idx = 0;
  let timer = null;
  const playBtn = $("#rp-play");

  function show(i, animate = true) {
    idx = Math.max(0, Math.min(steps.length - 1, i));
    const s = steps[idx];
    $$("li", track).forEach((li, k) => {
      li.classList.toggle("done", k < idx);
      li.classList.toggle("current", k === idx);
      if (k === idx) li.setAttribute("aria-current", "step");
      else li.removeAttribute("aria-current");
    });
    $("#rp-count").textContent = String(idx + 1).padStart(2, "0") + " / " + String(steps.length).padStart(2, "0");
    const detail = $("#rp-detail");
    detail.innerHTML =
      '<div class="sd-kicker"><span>STEP ' + String(idx + 1).padStart(2, "0") + "</span><span>" + (s.time ? fmtTime(s.time) + " WAT" : "simulated crash") + '</span><span class="status ' + s.state + '">' + esc(s.label) + "</span></div>" +
      "<h3>" + esc(s.title) + "</h3><p>" + esc(s.text) + "</p>" +
      '<dl class="sd-facts">' + s.facts.map(([k, v]) => "<div><dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd></div>").join("") + "</dl>";
    $("#rp-ckpt-name").textContent = s.ckptName;
    const pre = $("#rp-json");
    pre.innerHTML = highlightJson(s.ckpt);
    if (animate) {
      for (const el of [detail, pre]) {
        el.classList.remove("swap");
        void el.offsetWidth;
        el.classList.add("swap");
      }
    }
    $("#rp-prev").disabled = idx === 0;
    $("#rp-next").disabled = idx === steps.length - 1;
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    playBtn.textContent = "▶ Play";
    playBtn.setAttribute("aria-pressed", "false");
  }
  function play() {
    if (idx === steps.length - 1) show(0);
    playBtn.textContent = "❚❚ Pause";
    playBtn.setAttribute("aria-pressed", "true");
    timer = setInterval(() => {
      if (idx >= steps.length - 1) return stop();
      show(idx + 1);
      if (idx === steps.length - 1) stop();
    }, 2200);
  }
  playBtn.addEventListener("click", () => (timer ? stop() : play()));
  $("#rp-next").addEventListener("click", () => { stop(); show(idx + 1); });
  $("#rp-prev").addEventListener("click", () => { stop(); show(idx - 1); });
  $("#rp-reset").addEventListener("click", () => { stop(); show(0); });
  $$("li", track).forEach((li) => {
    const go = () => { stop(); show(Number(li.dataset.i)); };
    li.addEventListener("click", go);
    li.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
  });
  show(0, false);
  $("#ckpt-note").textContent = "Source: " + d.crashAudit.checkpointNote;
}

/* ---------------- Diff ---------------- */
function setupDiff(d) {
  const pane = $("#diff-pane");
  const tabs = { unified: $("#tab-unified"), before: $("#tab-before"), after: $("#tab-after") };

  const line = (cls, no, mk, tx) =>
    '<div class="ln ' + cls + '"><span class="no">' + no + '</span><span class="mk">' + mk + '</span><span class="tx">' + esc(tx) + "</span></div>";

  function unified() {
    const lines = d.diff.unified.replace(/\n$/, "").split("\n");
    let o = 0, n = 0;
    const out = [];
    for (const l of lines) {
      const h = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (h) { o = Number(h[1]); n = Number(h[2]); out.push(line("hunk", "", "", l)); continue; }
      if (/^(diff |index |--- |\+\+\+ )/.test(l)) { out.push(line("meta", "", "", l)); continue; }
      if (l.startsWith("-")) out.push(line("del", o++, "−", l.slice(1)));
      else if (l.startsWith("+")) out.push(line("add", n++, "+", l.slice(1)));
      else { out.push(line("", o++, " ", l.slice(1))); n++; }
    }
    return out.join("");
  }
  function whole(text, marks, cls) {
    return text.replace(/\n$/, "").split("\n").map((l, i) => line(marks.has(i + 1) ? cls : "", i + 1, marks.has(i + 1) ? (cls === "del" ? "−" : "+") : " ", l)).join("");
  }
  // Changed line numbers, derived from the real patch hunks.
  function changed() {
    const del = new Set(), add = new Set();
    let o = 0, n = 0;
    for (const l of d.diff.unified.split("\n")) {
      const h = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (h) { o = Number(h[1]); n = Number(h[2]); continue; }
      if (/^(diff |index |--- |\+\+\+ )/.test(l) || (!o && !n)) continue;
      if (l.startsWith("-")) del.add(o++);
      else if (l.startsWith("+")) add.add(n++);
      else if (l.startsWith(" ")) { o++; n++; }
    }
    return { del, add };
  }
  const ch = changed();
  const views = {
    unified: () => unified(),
    before: () => whole(d.diff.before, ch.del, "del"),
    after: () => whole(d.diff.after, ch.add, "add"),
  };
  function select(key) {
    for (const [k, t] of Object.entries(tabs)) t.setAttribute("aria-selected", String(k === key));
    pane.setAttribute("aria-labelledby", "tab-" + key);
    pane.innerHTML = '<div class="lines">' + views[key]() + "</div>";
    pane.classList.remove("swap");
    void pane.offsetWidth;
    pane.classList.add("swap");
  }
  for (const [k, t] of Object.entries(tabs)) {
    t.addEventListener("click", () => select(k));
    t.addEventListener("keydown", (e) => {
      const keys = Object.keys(tabs);
      const i = keys.indexOf(k);
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        const nk = keys[(i + (e.key === "ArrowRight" ? 1 : keys.length - 1)) % keys.length];
        tabs[nk].focus();
        select(nk);
      }
    });
  }
  pane.innerHTML = '<div class="lines">' + unified() + "</div>";
}

function renderFindings(d) {
  const fixes = {
    missing_script: "npm run lint:fix / npm run lint",
    node_version_mismatch: ">= 26.13",
    missing_path: "lib/",
  };
  $("#findings").innerHTML = d.scout.findings
    .map(
      (f) =>
        '<article class="finding"><div class="f-top"><span>' + esc(f.category) + '</span><span>severity ' + esc(f.severity) + "</span></div>" +
        '<div class="f-change"><span class="f-from">' + esc(f.claim) + '</span><span aria-hidden="true">→</span><span class="f-to">' + esc(fixes[f.category] ?? "") + "</span></div>" +
        '<p class="f-msg">' + esc(f.message) + "</p></article>",
    )
    .join("");
}

/* ---------------- Commands ---------------- */
function cell(side) {
  if (!side) return '<span class="cell"><span class="status neutral">not run</span></span>';
  const exit = side.exitCode == null ? "" : '<span class="exit">exit ' + side.exitCode + "</span>";
  return '<span class="cell"><span class="status ' + statusClass(side.status) + '">' + esc(side.status) + "</span>" + exit + "</span>";
}

function renderCommands(d) {
  const c = d.verify.comparison;
  $("#cmd-summary").innerHTML =
    "<span>Failing commands <b>" + c.failedCommandsBefore + " → " + c.failedCommandsAfter + "</b></span>" +
    "<span>Findings <b>" + c.findingsBefore + " → " + c.findingsAfter + "</b></span>" +
    "<span>Checked before <b>" + fmtTime(d.verify.before.checkedAt) + " WAT</b></span>" +
    "<span>Checked after <b>" + fmtTime(d.verify.after.checkedAt) + " WAT</b></span>";
  const notes = {
    "npm run format:check": "Script missing from package.json. AGENTS.md now points to scripts that exist.",
    "npm run lint": "Replacement check, passes on the fix branch.",
    "npx semantic-release --no-ci": "Never executed: dangerous command detected.",
  };
  $("table.cmds tbody").innerHTML = c.entries
    .map((e) => {
      const note = notes[e.command] ?? (e.before?.status === "passed" && e.after?.status === "passed" ? "Still passing." : "");
      return (
        '<tr><td class="cmd">' + esc(e.command) + '</td><td data-label="Before">' + cell(e.before) + '</td><td data-label="After">' + cell(e.after) + '</td><td data-label="Result"><span class="result-text">' + esc(note) + "</span></td></tr>"
      );
    })
    .join("");
}

/* ---------------- Honest report ---------------- */
function group(title, badge, cls, body) {
  return '<section class="h-group"><div class="h-head"><h3>' + title + '</h3><span class="status ' + cls + '">' + esc(badge) + "</span></div>" + body + "</section>";
}

function renderHonest(d) {
  const skipped = d.review.triage.skipped_unsafe;
  const needs = d.review.triage.needs_human;
  const sonar = d.verify.sonar;
  const after = d.verify.after.findings;
  const html = [
    group(
      "Skipped as unsafe",
      skipped.length + " command",
      "warn",
      '<ul class="h-list">' + skipped.map((s, i) => '<li><span class="h-idx">' + String(i + 1).padStart(2, "0") + '</span><div><p><code class="inl">' + esc(s.command) + "</code> was not executed.</p><span class=\"h-src\">" + esc(s.reason) + "</span></div></li>").join("") + "</ul>",
    ),
    group(
      "Needs human review",
      needs.length + " items",
      "warn",
      '<ul class="h-list">' + needs.map((n, i) => '<li><span class="h-idx">' + String(i + 1).padStart(2, "0") + "</span><div><p>" + rich(n.message) + '</p><span class="h-src">source: ' + esc(n.source) + "</span></div></li>").join("") + "</ul>",
    ),
    group(
      "Still flagged after the repair",
      after.length + " finding",
      "warn",
      '<ul class="h-list">' + after.map((f, i) => '<li><span class="h-idx">' + String(i + 1).padStart(2, "0") + "</span><div><p>" + esc(f.message) + ". The new Node.js line cites <code class=\"inl\">engines.node</code> in package.json, and the checker reads that dotted name as a file path. It looks like a false positive, but it is counted, not hidden.</p><span class=\"h-src\">" + esc(f.category) + " · " + esc(f.id) + "</span></div></li>").join("") + "</ul>",
    ),
    group(
      "SonarQube Cloud quality gate",
      sonar.status,
      "warn",
      '<div class="h-body">Gate result: <span class="mono">' + esc(String(sonar.passed)) + "</span>. " + esc(sonar.reason) + ". No gate result is claimed, so this is <strong>not</strong> a pass. The repository itself ships <span class=\"mono\">sonar-project.properties</span> and a CI job that scans once <span class=\"mono\">SONAR_TOKEN</span> is set.</div>",
    ),
    group(
      "Approval Inbox",
      d.approvalInbox.status,
      "warn",
      '<div class="h-body">PR <a href="' + esc(d.approvalInbox.prUrl) + '" target="_blank" rel="noopener">#' + d.pullRequest.number + "</a> is queued as <span class=\"mono\">" + esc(d.approvalInbox.status) + "</span> since " + fmtTime(d.approvalInbox.createdAt) + " WAT. Brief Keeper never merges its own pull requests; a person reviews and merges.</div>",
    ),
    group(
      "Errors and warnings during the shift",
      d.run.warnings.length ? d.run.warnings.length + " recorded" : "none recorded",
      d.run.warnings.length ? "warn" : "ok",
      '<div class="h-body">' + (d.run.warnings.length ? d.run.warnings.map(esc).join("<br>") : "None recorded.") + "</div>",
    ),
  ];
  $("#honest").innerHTML = html.join("");
}

/* ---------------- Audit ---------------- */
function renderAudit(d) {
  const a = d.crashAudit;
  const rows = [
    ["Checkpoints persisted", String(a.checkpointsPersisted)],
    ["Resumed from a crash", a.resumedFromCrash ? "yes, run " + d.run.runId : "no"],
    ["Crash exit code", String(a.crashExitCode) + " (simulated after " + a.crashAfterStep + ")"],
    ["Completed steps skipped on resume", d.run.skippedCompletedSteps.join(", ")],
    ["Idempotency replays", d.run.idempotentReplays.length ? String(d.run.idempotentReplays.length) : "none, no recorded finding was replayed"],
    ["Pull requests for this finding", "1 · " + d.pullRequest.url.replace("https://github.com/", "")],
    ["Finding key", d.pullRequest.findingKey],
    ["Approval id", d.approvalInbox.id],
  ];
  $("#audit-kv").innerHTML = rows.map(([k, v]) => "<div><dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd></div>").join("");
  $("#shift-log").textContent = d.run.shiftLog.map((e) => JSON.stringify(e)).join("\n");
  $("#footer-meta").textContent = "MIT · " + d.project.tests.passed + "/" + d.project.tests.total + " tests · " + d.project.coverage.lines + "% lines · Tirion " + d.project.stack.tirion + " · Omega " + d.project.stack.omega;
}

/* ---------------- Copy + reveal + nav ---------------- */
function setupCopy() {
  document.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-copy-target]");
    if (!btn) return;
    const el = document.getElementById(btn.dataset.copyTarget);
    const text = el ? el.textContent : "";
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    const prev = btn.dataset.label ?? btn.textContent;
    btn.dataset.label = prev;
    btn.textContent = "Copied";
    btn.classList.add("copied");
    setTimeout(() => { btn.textContent = prev; btn.classList.remove("copied"); }, 1600);
  });
}

function setupReveal() {
  const els = $$(".reveal");
  els.forEach((el, i) => el.style.setProperty("--d", (i % 4) * 70 + "ms"));
  if (!("IntersectionObserver" in window)) { els.forEach((el) => el.classList.add("in")); return; }
  const io = new IntersectionObserver((entries) => {
    for (const en of entries) if (en.isIntersecting) { en.target.classList.add("in"); io.unobserve(en.target); }
  }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });
  els.forEach((el) => io.observe(el));
}

function setupNav() {
  const links = $$(".nav a");
  const sections = links.map((a) => $(a.getAttribute("href"))).filter(Boolean);
  if (!("IntersectionObserver" in window)) return;
  const io = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      links.forEach((a) => a.classList.toggle("active", a.getAttribute("href") === "#" + en.target.id));
    }
  }, { rootMargin: "-30% 0px -60% 0px" });
  sections.forEach((s) => io.observe(s));
}


/* ---------------- Live backend status + drift scanner ---------------- */
const fmtStamp = (iso) => (iso ? fmtDate(iso) + " " + fmtTime(iso) + " WAT" : "—");

async function fetchJson(url, options) {
  const res = await fetch(url, { cache: "no-store", ...(options || {}) });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, ok: res.ok, body };
}

function setPill(state, text) {
  const pill = $("#live-pill");
  pill.classList.remove("is-live", "is-warn", "is-bad");
  if (state) pill.classList.add(state);
  $("#live-pill-text").textContent = text;
}

let liveBusy = false;
async function refreshLiveStatus() {
  if (liveBusy) return;
  liveBusy = true;
  const btn = $("#live-refresh");
  btn.disabled = true;
  btn.textContent = "Refreshing…";
  setPill("", "Live backend · connecting…");
  try {
    const [health, live] = await Promise.all([
      fetchJson("/api/health").catch(() => ({ ok: false, status: 0, body: null })),
      fetchJson("/api/live-status").catch(() => ({ ok: false, status: 0, body: null })),
    ]);
    const h = health.body;
    $("#live-backend").innerHTML = h && h.ok
      ? '<span class="status ok">ok</span> ' + esc(h.service) + " · Node " + esc(h.nodeVersion) + " · GitHub API " + (h.githubReachable ? "reachable" : "unreachable")
      : '<span class="status bad">unreachable</span> /api/health returned ' + esc(health.status || "network error");

    const d = live.body;
    if (!live.ok || !d || !d.ok) {
      setPill("is-bad", "Live backend · unavailable");
      for (const id of ["#live-pr", "#live-commit", "#live-shift", "#live-sonar", "#live-report"]) $(id).textContent = "Unavailable";
      $("#live-synced").textContent = fmtStamp(new Date().toISOString());
      return;
    }
    const pr = d.pullRequest;
    $("#live-pr").innerHTML = pr
      ? '<span class="status ' + (pr.merged ? "ok" : pr.state === "open" ? "ok" : "neutral") + '">' + esc(pr.merged ? "merged" : pr.state) + "</span> " +
        '<a href="' + esc(pr.html_url) + '" target="_blank" rel="noopener">#' + esc(pr.number) + " " + esc(pr.title) + "</a>" +
        '<span class="live-sub">' + esc(pr.changed_files ?? "—") + " file · +" + esc(pr.additions ?? "—") + " −" + esc(pr.deletions ?? "—") + " · updated " + esc(fmtStamp(pr.updated_at)) + "</span>"
      : '<span class="status warn">unavailable</span>';
    const c = d.latestCommit;
    $("#live-commit").innerHTML = c
      ? '<a href="' + esc(c.html_url) + '" target="_blank" rel="noopener">' + esc(c.shortSha) + "</a> " + esc(c.message || "") + '<span class="live-sub">' + esc(fmtStamp(c.date)) + "</span>"
      : '<span class="status warn">unavailable</span>';
    const sl = d.shiftLog;
    $("#live-shift").innerHTML = !sl
      ? '<span class="status warn">unavailable</span>'
      : sl.present
        ? esc(sl.lineCount) + " lines · last entry " + esc(fmtStamp(sl.lastTimestamp))
        : '<span class="status neutral">not published</span><span class="live-sub">' + esc(sl.note || "") + "</span>";
    const sr = d.shiftReport;
    const mr = d.morningReport;
    $("#live-report").innerHTML = sr
      ? '<span class="status ok">loaded</span> <a href="' + esc(sr.url) + '" target="_blank" rel="noopener">' + esc(sr.path) + "</a>" +
        '<span class="live-sub">run ' + esc(sr.report?.run?.runId ?? "—") + " · generated " + esc(fmtStamp(sr.report?.generatedAt)) +
        (mr ? ' · <a href="' + esc(mr.url) + '" target="_blank" rel="noopener">' + esc(mr.path) + "</a> (" + esc(mr.lines) + " lines)" : "") + "</span>"
      : '<span class="status warn">unavailable</span>';
    const so = d.sonar || {};
    const soClass = so.status === "OK" ? "ok" : so.status === "ERROR" ? "bad" : so.status === "not_configured" ? "neutral" : "warn";
    $("#live-sonar").innerHTML = '<span class="status ' + soClass + '">' + esc(so.status || "unknown") + "</span>" + (so.note ? '<span class="live-sub">' + esc(so.note) + "</span>" : "");
    $("#live-synced").innerHTML = esc(fmtStamp(d.fetchedAt)) + '<span class="live-sub">source: ' + esc(d.source) + (d.fallbackReason ? " · " + esc(d.fallbackReason) : "") + "</span>";

    if (d.fallback) setPill("is-warn", "Live backend · partial (GitHub fallback)");
    else if (h && h.ok) setPill("is-live", "Live backend · connected");
    else setPill("is-warn", "Live status loaded · health check failed");
  } finally {
    liveBusy = false;
    btn.disabled = false;
    btn.textContent = "Refresh live status";
  }
}

function setupLiveStatus() {
  $("#live-refresh").addEventListener("click", () => { void refreshLiveStatus(); });
  void refreshLiveStatus();
}

const SEV_CLASS = { high: "bad", medium: "warn", low: "neutral" };

function renderScanError(status, body) {
  const code = body && body.error ? body.error : "http_" + status;
  const msg = body && body.message ? body.message : "The scan request failed (HTTP " + status + ").";
  $("#scan-result").innerHTML =
    '<div class="scan-state bad-edge" id="scan-error" data-error="' + esc(code) + '"><span class="status bad">' + esc(code) + "</span><p>" + esc(msg) + "</p></div>";
}

function renderScan(d) {
  const s = d.summary || {};
  const head =
    '<div class="scan-summary" id="scan-summary">' +
    '<div class="scan-title"><a class="mono" href="' + esc(d.repoUrl) + '" target="_blank" rel="noopener">' + esc(d.repo) + "</a>" +
    '<span class="mono scan-ref">@ ' + esc(d.ref) + (d.ref === d.defaultBranch ? " (default)" : "") + "</span></div>" +
    '<dl class="scan-stats mono">' +
    "<div><dt>Instruction files</dt><dd>" + (d.instructionFilesFound.length ? esc(d.instructionFilesFound.join(", ")) : '<span class="status neutral">none found</span>') + "</dd></div>" +
    "<div><dt>Drift findings</dt><dd>" + esc(s.totalFindings ?? 0) + "</dd></div>" +
    "<div><dt>Safe commands</dt><dd>" + esc(s.safeAllowlisted ?? 0) + "</dd></div>" +
    "<div><dt>skipped_unsafe</dt><dd>" + esc(s.skippedUnsafe ?? 0) + "</dd></div>" +
    "<div><dt>engines.node</dt><dd>" + esc(d.repository?.enginesNode ?? "—") + "</dd></div>" +
    "<div><dt>Scanned</dt><dd>" + esc(fmtStamp(d.scannedAt)) + "</dd></div>" +
    "</dl></div>";

  let findingsHtml;
  if (d.instructionFilesFound.length === 0) {
    findingsHtml = '<div class="scan-state" id="scan-no-instructions"><span class="status neutral">no instruction files</span><p>' + esc(d.message || "No instruction files found.") + "</p></div>";
  } else if (d.findings.length === 0) {
    findingsHtml = '<div class="scan-state ok-edge" id="scan-clean"><span class="status ok">no drift</span><p>Every claim in ' + esc(d.instructionFilesFound.join(", ")) + " matches the repository at " + esc(d.ref) + ".</p></div>";
  } else {
    findingsHtml = '<ul class="scan-findings" id="scan-findings">' + d.findings.map((f) =>
      '<li><div class="sf-top"><span class="status ' + (SEV_CLASS[f.severity] || "neutral") + '">' + esc(f.category) + '</span><span class="mono sf-file">' + esc(f.filePath) + " · " + esc(f.severity) + "</span></div>" +
      "<p>" + esc(f.message) + "</p>" +
      '<p class="mono sf-fix"><span>Suggested fix:</span> ' + esc(f.suggestedFix || "—") + "</p></li>").join("") + "</ul>";
  }

  const cmdsHtml = d.commands.length === 0 ? "" :
    '<div class="table-wrap scan-cmds"><table class="cmds" id="scan-commands"><thead><tr><th scope="col">Documented command</th><th scope="col">Classification</th><th scope="col">Reason</th></tr></thead><tbody>' +
    d.commands.map((c) =>
      '<tr><td class="cmd mono" data-label="Command">' + esc(c.command) + '</td><td data-label="Classification"><span class="status ' + (c.safe ? "ok" : "warn") + '">' + esc(c.classification) + '</span></td><td data-label="Reason">' + esc(c.reason) + "</td></tr>").join("") +
    "</tbody></table></div>";

  $("#scan-result").innerHTML = head +
    '<h3 class="scan-h mono">Findings</h3>' + findingsHtml +
    (cmdsHtml ? '<h3 class="scan-h mono">Documented commands · classified, not executed</h3>' + cmdsHtml : "") +
    '<p class="note mono">Engine: ' + esc(d.engine) + "</p>";
}

let scanBusy = false;
async function runScan(repo, ref) {
  if (scanBusy) return;
  const value = String(repo || "").trim();
  const btn = $("#scan-run");
  if (value === "") {
    renderScanError(400, { error: "missing_repo", message: "Enter a repository in the form owner/repo." });
    return;
  }
  scanBusy = true;
  btn.disabled = true;
  btn.textContent = "Scanning…";
  $("#scan-result").setAttribute("aria-busy", "true");
  $("#scan-result").innerHTML = '<div class="scan-state loading" id="scan-loading"><span class="scan-spinner" aria-hidden="true"></span><p class="mono">Scanning ' + esc(value) + (ref ? " @ " + esc(ref) : "") + " live via /api/scan…</p></div>";
  try {
    const payload = ref ? { repo: value, ref } : { repo: value };
    const r = await fetchJson("/api/scan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    if (r.ok && r.body && r.body.ok) renderScan(r.body);
    else renderScanError(r.status, r.body);
  } catch {
    renderScanError(0, { error: "network_error", message: "Could not reach /api/scan. Check your connection and try again." });
  } finally {
    scanBusy = false;
    btn.disabled = false;
    btn.textContent = "Run live scan";
    $("#scan-result").removeAttribute("aria-busy");
  }
}

function setupScanner() {
  $("#scan-form").addEventListener("submit", (e) => {
    e.preventDefault();
    void runScan($("#scan-repo").value);
  });
  $$(".chip").forEach((chip) => chip.addEventListener("click", () => {
    $("#scan-repo").value = chip.dataset.repo;
    void runScan(chip.dataset.repo, chip.dataset.ref);
  }));
}

load()
  .then((d) => {
    fillStatic(d);
    renderTicket(d);
    applyLiveToReport(d);
    renderMetrics(d);
    setupReplay(d);
    renderFindings(d);
    setupDiff(d);
    renderCommands(d);
    renderHonest(d);
    renderAudit(d);
    setupCopy();
    setupReveal();
    setupNav();
    setupLiveStatus();
    setupScanner();
    document.documentElement.dataset.ready = "true";
  })
  .catch((err) => {
    console.error(err);
    $("#main").insertAdjacentHTML("afterbegin", '<p class="wrap">Could not load the shift report data.</p>');
  });
