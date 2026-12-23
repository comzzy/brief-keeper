import "./style.css";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];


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
    if (link) {
      const badge = statusSpan(pr.merged ? "ok" : pr.state === "open" ? "ok" : "neutral", (pr.merged ? "merged" : pr.state) + " · live");
      badge.id = "ticket-pr-live";
      link.after(" ", badge);
    }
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

// Append children, turning strings and numbers into text nodes.
function add(parent, ...children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    parent.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return parent;
}

// Replace an element's contents with DOM nodes (no HTML parsing).
function setContent(target, ...children) {
  target.replaceChildren();
  add(target, ...children);
}

// Only http(s) links are kept; anything else becomes "#".
function safeHref(url) {
  try {
    const parsed = new URL(String(url ?? ""), location.href);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "#";
  } catch {
    return "#";
  }
}

// Build an external link whose label is set as plain text.
function extLink(href, label, className) {
  const a = el("a", className, label);
  a.setAttribute("href", safeHref(href));
  a.target = "_blank";
  a.rel = "noopener";
  return a;
}

function statusSpan(cls, text) {
  return el("span", "status " + cls, text);
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

// Render `backtick` spans in report text as inline <code>, everything else as text.
function richNodes(s) {
  const text = String(s ?? "");
  const out = [];
  const re = /\x60([^\x60]+)\x60/g;
  let last = 0;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(el("code", "inl", m[1]));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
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
  const item = (value, smallText, label) => {
    const li = el("li");
    const valueBox = el("div", "metric-value");
    add(valueBox, value, " ", el("small", null, smallText));
    add(li, valueBox, el("div", "metric-label", label));
    return li;
  };
  setContent(
    $("#metrics"),
    item(c.findingsBefore, "→ " + c.findingsAfter, "Drift findings in AGENTS.md, before → after"),
    item(c.failedCommandsBefore, "→ " + c.failedCommandsAfter, "Failing documented commands, before → after"),
    item("1", "PR", "Opened, 0 duplicates after crash and resume"),
    item(d.project.tests.passed, "/" + d.project.tests.total, "Unit tests passing · " + d.project.coverage.lines + "% line coverage"),
  );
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
  const frag = document.createDocumentFragment();
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\b\d+(?:\.\d+)?\b/g;
  let last = 0;
  for (let m = re.exec(json); m !== null; m = re.exec(json)) {
    if (m.index > last) add(frag, json.slice(last, m.index));
    if (m[1] !== undefined) {
      add(frag, el("span", m[2] ? "j-key" : "j-str", m[1]), m[2] ?? null);
    } else {
      add(frag, el("span", "j-num", m[0]));
    }
    last = m.index + m[0].length;
  }
  if (last < json.length) add(frag, json.slice(last));
  return frag;
}
function setupReplay(d) {
  const steps = buildSteps(d);
  const track = $("#rp-track");
  setContent(
    track,
    steps.map((s, i) => {
      const li = el("li", s.crash ? "crash" : "");
      li.dataset.i = String(i);
      li.tabIndex = 0;
      li.setAttribute("role", "button");
      li.setAttribute("aria-label", "Go to step " + (i + 1) + ": " + s.name);
      add(li, el("span", "node"), el("span", "t-name", s.name), el("span", "t-time", s.time ? fmtTime(s.time) : "exit 137"));
      return li;
    }),
  );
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
    const kicker = el("div", "sd-kicker");
    add(
      kicker,
      el("span", null, "STEP " + pad2(idx + 1)),
      el("span", null, s.time ? fmtTime(s.time) + " WAT" : "simulated crash"),
      statusSpan(s.state, s.label),
    );
    const facts = el("dl", "sd-facts");
    for (const [k, v] of s.facts) {
      const row = el("div");
      add(row, el("dt", null, k), el("dd", null, v));
      facts.append(row);
    }
    setContent(detail, kicker, el("h3", null, s.title), el("p", null, s.text), facts);
    $("#rp-ckpt-name").textContent = s.ckptName;
    const pre = $("#rp-json");
    setContent(pre, highlightJson(s.ckpt));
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

  const line = (cls, no, mk, tx) => {
    const div = el("div", cls ? "ln " + cls : "ln");
    add(div, el("span", "no", no), el("span", "mk", mk), el("span", "tx", tx));
    return div;
  };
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
    return out;
  }
  function whole(text, marks, cls) {
    return text.replace(/\n$/, "").split("\n").map((l, i) => line(marks.has(i + 1) ? cls : "", i + 1, marks.has(i + 1) ? (cls === "del" ? "−" : "+") : " ", l));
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
    setContent(pane, add(el("div", "lines"), views[key]()));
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
  setContent(pane, add(el("div", "lines"), unified()));
}

function renderFindings(d) {
  const fixes = {
    missing_script: "npm run lint:fix / npm run lint",
    node_version_mismatch: ">= 26.13",
    missing_path: "lib/",
  };
  setContent(
    $("#findings"),
    d.scout.findings.map((f) => {
      const article = el("article", "finding");
      const top = el("div", "f-top");
      add(top, el("span", null, f.category), el("span", null, "severity " + f.severity));
      const change = el("div", "f-change");
      const arrow = el("span", null, "→");
      arrow.setAttribute("aria-hidden", "true");
      add(change, el("span", "f-from", f.claim), arrow, el("span", "f-to", fixes[f.category] ?? ""));
      add(article, top, change, el("p", "f-msg", f.message));
      return article;
    }),
  );
}

/* ---------------- Commands ---------------- */
function cell(side) {
  const wrap = el("span", "cell");
  if (!side) {
    wrap.append(statusSpan("neutral", "not run"));
    return wrap;
  }
  wrap.append(statusSpan(statusClass(side.status), side.status));
  if (side.exitCode != null) wrap.append(el("span", "exit", "exit " + side.exitCode));
  return wrap;
}
function renderCommands(d) {
  const c = d.verify.comparison;
  const summaryItem = (label, value) => {
    const span = el("span");
    add(span, label + " ", el("b", null, value));
    return span;
  };
  setContent(
    $("#cmd-summary"),
    summaryItem("Failing commands", c.failedCommandsBefore + " → " + c.failedCommandsAfter),
    summaryItem("Findings", c.findingsBefore + " → " + c.findingsAfter),
    summaryItem("Checked before", fmtTime(d.verify.before.checkedAt) + " WAT"),
    summaryItem("Checked after", fmtTime(d.verify.after.checkedAt) + " WAT"),
  );
  const notes = {
    "npm run format:check": "Script missing from package.json. AGENTS.md now points to scripts that exist.",
    "npm run lint": "Replacement check, passes on the fix branch.",
    "npx semantic-release --no-ci": "Never executed: dangerous command detected.",
  };
  setContent(
    $("table.cmds tbody"),
    c.entries.map((e) => {
      const note = notes[e.command] ?? (e.before?.status === "passed" && e.after?.status === "passed" ? "Still passing." : "");
      const tr = el("tr");
      const td = (label, child, cls) => {
        const node = el("td", cls);
        if (label) node.dataset.label = label;
        add(node, child);
        return node;
      };
      add(tr, td(null, e.command, "cmd"), td("Before", cell(e.before)), td("After", cell(e.after)), td("Result", el("span", "result-text", note)));
      return tr;
    }),
  );
}

/* ---------------- Honest report ---------------- */
function group(title, badge, cls, body) {
  const section = el("section", "h-group");
  const head = el("div", "h-head");
  add(head, el("h3", null, title), statusSpan(cls, badge));
  add(section, head, body);
  return section;
}

function hList(items, render) {
  const ul = el("ul", "h-list");
  items.forEach((item, i) => {
    const li = el("li");
    add(li, el("span", "h-idx", pad2(i + 1)), add(el("div"), render(item)));
    ul.append(li);
  });
  return ul;
}

function hBody(...children) {
  return add(el("div", "h-body"), children);
}

function mono(text) {
  return el("span", "mono", text);
}

function renderHonest(d) {
  const skipped = d.review.triage.skipped_unsafe;
  const needs = d.review.triage.needs_human;
  const sonar = d.verify.sonar;
  const after = d.verify.after.findings;
  const prLink = extLink(d.approvalInbox.prUrl, "#" + d.pullRequest.number);
  setContent(
    $("#honest"),
    group(
      "Skipped as unsafe",
      skipped.length + " command",
      "warn",
      hList(skipped, (s) => [add(el("p"), el("code", "inl", s.command), " was not executed."), el("span", "h-src", s.reason)]),
    ),
    group(
      "Needs human review",
      needs.length + " items",
      "warn",
      hList(needs, (n) => [add(el("p"), richNodes(n.message)), el("span", "h-src", "source: " + n.source)]),
    ),
    group(
      "Still flagged after the repair",
      after.length + " finding",
      "warn",
      hList(after, (f) => [
        add(el("p"), f.message + ". The new Node.js line cites ", el("code", "inl", "engines.node"), " in package.json, and the checker reads that dotted name as a file path. It looks like a false positive, but it is counted, not hidden."),
        el("span", "h-src", f.category + " · " + f.id),
      ]),
    ),
    group(
      "SonarQube Cloud quality gate",
      sonar.status,
      "warn",
      hBody("Gate result: ", mono(String(sonar.passed)), ". " + sonar.reason + ". No gate result is claimed, so this is ", el("strong", null, "not"), " a pass. The repository itself ships ", mono("sonar-project.properties"), " and a CI job that scans once ", mono("SONAR_TOKEN"), " is set."),
    ),
    group(
      "Approval Inbox",
      d.approvalInbox.status,
      "warn",
      hBody("PR ", prLink, " is queued as ", mono(d.approvalInbox.status), " since " + fmtTime(d.approvalInbox.createdAt) + " WAT. Brief Keeper never merges its own pull requests; a person reviews and merges."),
    ),
    group(
      "Errors and warnings during the shift",
      d.run.warnings.length ? d.run.warnings.length + " recorded" : "none recorded",
      d.run.warnings.length ? "warn" : "ok",
      hBody(d.run.warnings.length ? d.run.warnings.flatMap((w, i) => (i ? [el("br"), w] : [w])) : "None recorded."),
    ),
  );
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
  setContent(
    $("#audit-kv"),
    rows.map(([k, v]) => {
      const row = el("div");
      add(row, el("dt", null, k), el("dd", null, v));
      return row;
    }),
  );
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
    if (h && h.ok) {
      setContent($("#live-backend"), statusSpan("ok", "ok"), " " + h.service + " · Node " + h.nodeVersion + " · GitHub API " + (h.githubReachable ? "reachable" : "unreachable"));
    } else {
      setContent($("#live-backend"), statusSpan("bad", "unreachable"), " /api/health returned " + (health.status || "network error"));
    }

    const d = live.body;
    if (!live.ok || !d || !d.ok) {
      setPill("is-bad", "Live backend · unavailable");
      for (const id of ["#live-pr", "#live-commit", "#live-shift", "#live-sonar", "#live-report"]) $(id).textContent = "Unavailable";
      $("#live-synced").textContent = fmtStamp(new Date().toISOString());
      return;
    }
    const sub = (text) => el("span", "live-sub", text);
    const pr = d.pullRequest;
    if (pr) {
      setContent(
        $("#live-pr"),
        statusSpan(pr.merged ? "ok" : pr.state === "open" ? "ok" : "neutral", pr.merged ? "merged" : pr.state),
        " ",
        extLink(pr.html_url, "#" + pr.number + " " + pr.title),
        sub((pr.changed_files ?? "—") + " file · +" + (pr.additions ?? "—") + " −" + (pr.deletions ?? "—") + " · updated " + fmtStamp(pr.updated_at)),
      );
    } else {
      setContent($("#live-pr"), statusSpan("warn", "unavailable"));
    }
    const c = d.latestCommit;
    if (c) {
      setContent($("#live-commit"), extLink(c.html_url, c.shortSha), " " + (c.message || ""), sub(fmtStamp(c.date)));
    } else {
      setContent($("#live-commit"), statusSpan("warn", "unavailable"));
    }
    const sl = d.shiftLog;
    if (!sl) {
      setContent($("#live-shift"), statusSpan("warn", "unavailable"));
    } else if (sl.present) {
      setContent($("#live-shift"), sl.lineCount + " lines · last entry " + fmtStamp(sl.lastTimestamp));
    } else {
      setContent($("#live-shift"), statusSpan("neutral", "not published"), sub(sl.note || ""));
    }
    const sr = d.shiftReport;
    const mr = d.morningReport;
    if (sr) {
      const reportSub = ["run " + (sr.report?.run?.runId ?? "—") + " · generated " + fmtStamp(sr.report?.generatedAt)];
      if (mr) reportSub.push(" · ", extLink(mr.url, mr.path), " (" + mr.lines + " lines)");
      setContent($("#live-report"), statusSpan("ok", "loaded"), " ", extLink(sr.url, sr.path), add(sub(""), reportSub));
    } else {
      setContent($("#live-report"), statusSpan("warn", "unavailable"));
    }
    const so = d.sonar || {};
    const soClass = so.status === "OK" ? "ok" : so.status === "ERROR" ? "bad" : so.status === "not_configured" ? "neutral" : "warn";
    const sonarParts = [statusSpan(soClass, so.status || "unknown")];
    if (so.metrics) {
      const m = so.metrics;
      const fmt = (v) => (v === undefined || v === null ? "—" : v);
      sonarParts.push(sub("bugs " + fmt(m.bugs) + " · vulnerabilities " + fmt(m.vulnerabilities) + " · hotspots " + fmt(m.security_hotspots) + " · code smells " + fmt(m.code_smells) + " · duplication " + fmt(m.duplicated_lines_density) + "%"));
    } else if (so.note) {
      sonarParts.push(sub(so.note));
    }
    if (so.url) sonarParts.push(sub(extLink(so.url, "SonarQube Cloud dashboard")));
    setContent($("#live-sonar"), sonarParts);
    setContent($("#live-synced"), fmtStamp(d.fetchedAt), sub("source: " + d.source + (d.fallbackReason ? " · " + d.fallbackReason : "")));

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
  const box = el("div", "scan-state bad-edge");
  box.id = "scan-error";
  box.dataset.error = String(code);
  setContent(box, statusSpan("bad", code), el("p", null, msg));
  setContent($("#scan-result"), box);
}

function scanState(id, cls, badgeCls, badge, text) {
  const box = el("div", cls ? "scan-state " + cls : "scan-state");
  box.id = id;
  add(box, statusSpan(badgeCls, badge), el("p", null, text));
  return box;
}

function scanHeading(text) {
  return el("h3", "scan-h mono", text);
}

function renderScan(d) {
  const s = d.summary || {};
  const summary = el("div", "scan-summary");
  summary.id = "scan-summary";
  const title = el("div", "scan-title");
  add(title, extLink(d.repoUrl, d.repo, "mono"), el("span", "mono scan-ref", "@ " + d.ref + (d.ref === d.defaultBranch ? " (default)" : "")));
  const stats = el("dl", "scan-stats mono");
  const stat = (label, value) => {
    const row = el("div");
    add(row, el("dt", null, label), add(el("dd"), value));
    return row;
  };
  add(
    stats,
    stat("Instruction files", d.instructionFilesFound.length ? d.instructionFilesFound.join(", ") : statusSpan("neutral", "none found")),
    stat("Drift findings", s.totalFindings ?? 0),
    stat("Safe commands", s.safeAllowlisted ?? 0),
    stat("skipped_unsafe", s.skippedUnsafe ?? 0),
    stat("engines.node", d.repository?.enginesNode ?? "—"),
    stat("Scanned", fmtStamp(d.scannedAt)),
  );
  add(summary, title, stats);

  let findingsNode;
  if (d.instructionFilesFound.length === 0) {
    findingsNode = scanState("scan-no-instructions", "", "neutral", "no instruction files", d.message || "No instruction files found.");
  } else if (d.findings.length === 0) {
    findingsNode = scanState("scan-clean", "ok-edge", "ok", "no drift", "Every claim in " + d.instructionFilesFound.join(", ") + " matches the repository at " + d.ref + ".");
  } else {
    findingsNode = el("ul", "scan-findings");
    findingsNode.id = "scan-findings";
    for (const f of d.findings) {
      const li = el("li");
      const top = el("div", "sf-top");
      add(top, statusSpan(SEV_CLASS[f.severity] || "neutral", f.category), el("span", "mono sf-file", f.filePath + " · " + f.severity));
      const fix = el("p", "mono sf-fix");
      add(fix, el("span", null, "Suggested fix:"), " " + (f.suggestedFix || "—"));
      add(li, top, el("p", null, f.message), fix);
      findingsNode.append(li);
    }
  }

  const parts = [summary, scanHeading("Findings"), findingsNode];
  if (d.commands.length > 0) {
    const wrap = el("div", "table-wrap scan-cmds");
    const table = el("table", "cmds");
    table.id = "scan-commands";
    const headRow = el("tr");
    for (const label of ["Documented command", "Classification", "Reason"]) {
      const th = el("th", null, label);
      th.scope = "col";
      headRow.append(th);
    }
    const thead = el("thead");
    thead.append(headRow);
    const tbody = el("tbody");
    for (const c of d.commands) {
      const tr = el("tr");
      const cmd = el("td", "cmd mono", c.command);
      cmd.dataset.label = "Command";
      const cls = el("td");
      cls.dataset.label = "Classification";
      cls.append(statusSpan(c.safe ? "ok" : "warn", c.classification));
      const reason = el("td", null, c.reason);
      reason.dataset.label = "Reason";
      add(tr, cmd, cls, reason);
      tbody.append(tr);
    }
    add(table, thead, tbody);
    wrap.append(table);
    parts.push(scanHeading("Documented commands · classified, not executed"), wrap);
  }
  parts.push(el("p", "note mono", "Engine: " + d.engine));
  setContent($("#scan-result"), parts);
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
  const loading = el("div", "scan-state loading");
  loading.id = "scan-loading";
  const spinner = el("span", "scan-spinner");
  spinner.setAttribute("aria-hidden", "true");
  add(loading, spinner, el("p", "mono", "Scanning " + value + (ref ? " @ " + ref : "") + " live via /api/scan…"));
  setContent($("#scan-result"), loading);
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
    $("#main").prepend(el("p", "wrap", "Could not load the shift report data."));
  });

/* ---------------- Unattended Night Shift + live PRs ---------------- */
function metricItem(value, smallText, label) {
  const li = el("li");
  const valueBox = el("div", "metric-value");
  add(valueBox, value, " ", el("small", null, smallText));
  add(li, valueBox, el("div", "metric-label", label));
  return li;
}

function renderNightShift(n) {
  const s = n.shift;
  const t = s.totals;
  setContent(
    $("#shift-metrics"),
    metricItem(String(s.cyclesCompleted), "/ " + s.cyclesPlanned, "Unattended cycles completed"),
    metricItem(String(s.elapsedMinutes), "min", "Wall-clock time · " + s.elapsed),
    metricItem(String(s.errors), "errors", "Errors recorded · " + s.pushesFailed + " failed pushes of " + s.pushesAttempted),
    metricItem(String(n.livePrs.length), "PRs", "Live verified PRs · 0 duplicates"),
    metricItem(String(t.hookProbesCorrect), "/ " + t.hookProbes, "Tirion hook probes with the correct verdict"),
    metricItem(String(t.commandsSkippedUnsafe), "skipped", "Unsafe or non-allowlisted commands never run"),
    metricItem(String(t.repoChecks), "checks", "Repository checks · " + t.findings + " drift findings recorded"),
    metricItem("Passed", "", "SonarQube Cloud quality gate on comzzy/brief-keeper"),
  );
  const rows = [
    ["Shift", s.runId],
    ["Status", s.status],
    ["Started", "22 Dec 2026, " + s.startedWat],
    ["Finished", "22 Dec 2026, " + s.finishedWat],
    ["Elapsed", s.elapsed + " (" + s.elapsedMinutes + " min)"],
    ["Cycle spacing", "about " + s.intervalMinutes + " minutes"],
    ["Process launches", s.launches + " (initial + 1 watchdog resume after cycle 1)"],
    ["Git pushes", s.pushesAttempted + " attempted, " + s.pushesFailed + " failed"],
    ["Safe commands", t.commandsPassed + " passed, " + t.commandsFailed + " failed"],
    ["Omega Reviewer runs", t.reviewerRuns + " succeeded, " + t.reviewerFailures + " failed (fell back to deterministic findings)"],
    ["Duplicate PR detections", String(t.duplicatePrDetections)],
    ["Tirion repair runs", t.tirionRuns + " (drift already fixed in PR #1; third-party repos scanned read-only)"],
    ["Log entries", s.logEntries + " for this run in runs/shift.jsonl"],
  ];
  const frag = document.createDocumentFragment();
  for (const [k, v] of rows) {
    const row = el("div");
    row.append(el("dt", null, k), el("dd", null, v));
    frag.append(row);
  }
  $("#shift-kv").replaceChildren(frag);

  const repos = $("#shift-repos");
  repos.replaceChildren();
  for (const [repo, count] of Object.entries(s.reposScanned)) {
    const li = el("li");
    li.append(extLink("https://github.com/" + repo, repo), el("span", "count", count + "×"));
    repos.append(li);
  }
  const stack = $("#shift-stack");
  stack.replaceChildren();
  for (const line of [
    "Omega @future-agi/omega-core 1.9.0 · durable workflow + disk checkpoints",
    "Reviewer model · Fortytwo qwen/qwen4-35b-a3b",
    "Tirion 0.6.0.998 · bounded repair, guarded by pre-tool-use hook",
    "SonarQube Cloud · quality gate on comzzy/brief-keeper",
    "Cost · not metered by the pipeline, so no spend figure is claimed",
  ]) stack.append(el("li", null, line));

  const honest = [
    group("Crash and resume", "exit 137", "warn", hBody(
      el("p", null, "Before the shift, run bk-e2e-001 was killed with SIGKILL (exit 137) right after tirion_fix. On --resume, Omega skipped the 4 completed steps from its disk checkpoint and finished with exactly 1 PR and 0 duplicates."),
      el("p", null, "During the shift itself, the runner was interrupted once at 11:17:02 WAT after cycle 1 and the watchdog relaunched it at 11:17:07 WAT from the saved checkpoint. Cycles 2–19 ran without interruption."),
    )),
    group("Skipped, never run", "skipped_unsafe", "warn", hBody(
      add(el("p"), mono("npx semantic-release --no-ci"), " in comzzy/gitlab AGENTS.md was flagged as dangerous (semantic-release) and skipped on every cycle. Across the shift, " + t.commandsSkippedUnsafe + " command executions were skipped as unsafe or not on the safe allowlist."),
    )),
    group("Guard probes", t.hookProbesCorrect + "/" + t.hookProbes + " correct", "ok", hBody(
      el("p", null, "Each cycle probed .tirion/hooks/pre-tool-use.mjs: editing AGENTS.md was allowed (exit 0); editing package.json and a shell rm -rf lib were blocked (exit 2). A post-run git diff allowlist check backs up the hook."),
    )),
    group("Needs a human", "honest", "neutral", hBody(
      el("p", null, "anthropics/claude-code: CLAUDE.md references claude.yml, which does not exist; routed to needs_human because no safe replacement is provable."),
      el("p", null, "future-agi/omega: 6 missing_path findings on CONTRIBUTING.md were judged likely false positives (git refs, package names, build outputs) and routed to needs_human, not auto-fixed."),
      el("p", null, "The Omega Reviewer failed to return parseable JSON in " + t.reviewerFailures + " of " + (t.reviewerRuns + t.reviewerFailures) + " runs; those cycles used the deterministic findings instead."),
    )),
  ];
  setContent($("#shift-honest"), honest);

  const tbody = $("#cycle-table tbody");
  tbody.replaceChildren();
  for (const c of n.cycles) {
    const tr = el("tr");
    const cells = [
      String(c.cycle).padStart(2, "0"),
      c.startedWat,
      c.duration,
      c.defaultFindings + " / " + (c.prBranchFindings ?? "—"),
      String(c.briefKeeperPrs),
      c.rotatingRepo + " (" + c.rotatingFindings + ")",
      c.hookCorrect + "/" + c.hookProbes,
    ];
    for (const v of cells) tr.append(el("td", "mono", v));
    const st = el("td");
    st.append(statusSpan(c.status === "completed" && c.errors === 0 ? "ok" : "bad", c.status));
    tr.append(st);
    tbody.append(tr);
  }
}

function renderLivePrs(n) {
  const grid = $("#pr-grid");
  grid.replaceChildren();
  for (const p of n.livePrs) {
    const card = el("article", "pr-card reveal");
    const head = el("div", "pr-head");
    const title = el("h3", "mono");
    title.append(extLink(p.url, p.repo + "#" + p.number));
    head.append(title, statusSpan("ok", "open · awaiting review"));
    card.append(head);
    const meta = el("p", "pr-meta mono", "fork of " + p.upstream + " · branch " + p.branch + " · run " + p.runId + " · opened " + p.openedWat);
    card.append(meta);
    const stats = el("div", "pr-stats mono");
    stats.append(
      el("span", null, "files: " + p.files.join(", ") + " only"),
      el("span", null, "+" + p.additions + " −" + p.deletions),
      el("span", null, "findings " + p.findingsBefore + " → " + p.findingsAfter),
    );
    card.append(stats);
    card.append(el("p", "pr-label mono", "Drift on the default branch"));
    card.append(el("p", "pr-text", p.drift));
    card.append(el("p", "pr-label mono", "Repaired by Tirion"));
    const ul = el("ul", "pr-list");
    for (const r of p.repaired) ul.append(el("li", null, r));
    card.append(ul);
    card.append(el("p", "pr-label mono", "Verification"));
    card.append(el("p", "pr-text", p.verification));
    if (p.crash) card.append(el("p", "pr-text pr-crash", p.crash));
    const foot = el("p", "pr-foot mono");
    foot.append(statusSpan("ok", "instruction files only"), " ", extLink(p.url + "/files", "View diff on GitHub ↗"));
    card.append(foot);
    grid.append(card);
  }
}

async function loadNightShift() {
  try {
    const res = await fetch("/data/nightshift.json", { cache: "no-store" });
    if (!res.ok) throw new Error("nightshift.json " + res.status);
    const n = await res.json();
    renderNightShift(n);
    renderLivePrs(n);
    setupReveal();
  } catch (err) {
    console.error(err);
  }
}
void loadNightShift().catch((err) => console.error(err));

/* ---------------- Unattended Night Shift #2 ---------------- */
function renderNightShift2(n) {
  const s = n.shift;
  const t = s.totals;
  setContent(
    $("#shift2-metrics"),
    metricItem(String(s.cyclesCompleted), "/ " + s.cyclesCompleted, "Unattended cycles completed"),
    metricItem(String(s.elapsedMinutes), "min", "Wall-clock time · " + s.elapsed),
    metricItem(String(s.errors), "errors", "Errors recorded · " + s.pushesFailed + " failed pushes of " + s.pushesAttempted),
    metricItem("50", "cycles", "Both shifts combined · 16h 34m 49s unattended"),
    metricItem(String(t.hookProbesCorrect), "/ " + t.hookProbes, "Tirion hook probes with the correct verdict"),
    metricItem(String(t.commandsSkippedUnsafe), "skipped", "Unsafe or non-allowlisted commands never run"),
    metricItem(String(t.repoChecks), "checks", "Repository checks · " + t.findings + " drift findings recorded"),
    metricItem("Passed", "", "SonarQube Cloud quality gate on comzzy/brief-keeper"),
  );
  const rows = [
    ["Shift", s.runId],
    ["Status", s.status],
    ["Started", s.startedDateWat + ", " + s.startedWat],
    ["Finished", s.finishedDateWat + ", " + s.finishedWat],
    ["Elapsed", s.elapsed + " (" + s.elapsedMinutes + " min)"],
    ["Cycle spacing", "about " + s.intervalMinutes + " minutes"],
    ["Process launches", s.launches + " (initial launch, no relaunch needed)"],
    ["Git pushes", s.pushesAttempted + " attempted, " + s.pushesFailed + " failed"],
    ["Safe commands", t.commandsPassed + " passed, " + t.commandsFailed + " failed"],
    ["Omega Reviewer runs", t.reviewerRuns + " succeeded, " + t.reviewerFailures + " failed"],
    ["Duplicate PR detections", String(t.duplicatePrDetections)],
    ["Tirion repair runs", t.tirionRuns + " (drift already fixed in PR #1; third-party repos scanned read-only)"],
    ["Log entries", s.logEntries + " for this run in runs/shift-2.jsonl"],
  ];
  const frag = document.createDocumentFragment();
  for (const [k, v] of rows) {
    const row = el("div");
    row.append(el("dt", null, k), el("dd", null, v));
    frag.append(row);
  }
  $("#shift2-kv").replaceChildren(frag);

  const repos = $("#shift2-repos");
  repos.replaceChildren();
  for (const [repo, count] of Object.entries(s.reposScanned)) {
    const li = el("li");
    li.append(extLink("https://github.com/" + repo, repo), el("span", "count", count + "×"));
    repos.append(li);
  }
  const sonar = $("#shift2-sonar");
  sonar.replaceChildren();
  for (const line of [
    "verify_and_gate · reads the quality gate (/api/qualitygates/project_status)",
    "verify_and_gate · reads open issues (/api/issues/search, resolved=false)",
    "open_pr_and_queue · hard block when sonar.passed is false",
    "Blocked runs return blocked_by_sonar and queue a needs_human inbox item",
    "Nothing is pushed or opened while the SonarQube gate fails",
  ]) sonar.append(el("li", null, line));

  const longCycles = n.cycles.filter((c) => c.duration.includes("h")).map((c) => c.cycle);
  const honest = [
    group("Slow cycles", longCycles.length + " cycles over 1 hour", "warn", hBody(
      el("p", null, "Cycles " + longCycles.join(", ") + " each took more than an hour, and cycles 11, 12 and 14 took 28 to 59 minutes, between 01:18 and 05:54 WAT. They still completed with 0 errors, and the shift finished after its 10-hour target."),
    )),
    group("Pull requests", "idempotent", "ok", hBody(
      el("p", null, "PR #1 on comzzy/gitlab stayed open with 1 Brief Keeper PR and 0 duplicates on every cycle. The Night Shift runner never pushes branches or opens pull requests on any repository."),
    )),
    group("Guard probes", t.hookProbesCorrect + "/" + t.hookProbes + " correct", "ok", hBody(
      el("p", null, "Each cycle probed .tirion/hooks/pre-tool-use.mjs: editing AGENTS.md was allowed (exit 0); editing package.json and a shell rm -rf lib were blocked (exit 2)."),
    )),
    group("Shift #1 untouched", "kept", "neutral", hBody(
      el("p", null, "Shift #2 wrote its own log, checkpoint and report. Shift #1's runs/shift.jsonl and reports/nightshift-morning-report.md were not modified."),
    )),
  ];
  setContent($("#shift2-honest"), honest);

  const tbody = $("#cycle-table-2 tbody");
  tbody.replaceChildren();
  for (const c of n.cycles) {
    const tr = el("tr");
    const cells = [
      String(c.cycle).padStart(2, "0"),
      c.startedWat,
      c.duration,
      c.defaultFindings + " / " + (c.prBranchFindings ?? "—"),
      String(c.briefKeeperPrs),
      c.rotatingRepo + " (" + c.rotatingFindings + ")",
      c.hookCorrect + "/" + c.hookProbes,
    ];
    for (const v of cells) tr.append(el("td", "mono", v));
    const st = el("td");
    st.append(statusSpan(c.status === "completed" && c.errors === 0 ? "ok" : "bad", c.status));
    tr.append(st);
    tbody.append(tr);
  }
}

async function loadNightShift2() {
  try {
    const res = await fetch("/data/nightshift-2.json", { cache: "no-store" });
    if (!res.ok) throw new Error("nightshift-2.json " + res.status);
    renderNightShift2(await res.json());
    setupReveal();
  } catch (err) {
    console.error(err);
  }
}
void loadNightShift2().catch((err) => console.error(err));
