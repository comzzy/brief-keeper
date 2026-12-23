# Brief Keeper

**Overnight autonomous agent that keeps coding-agent instruction files (`AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`) verified, truthful, and crash-safe.**

Built for the **WeMakeDevs Night Shift** hackathon using **Tirion**, **Omega** (`@future-agi/omega-core`), and **SonarQube Cloud**, running on **Fortytwo Network** (`qwen/qwen4-35b-a3b`).

---

## Links & Proof

- **Demo video (YouTube):** https://youtu.be/iO3lLKPbans
- **Live site (Morning Report + live scan):** https://brief-keeper.vercel.app
- **SonarQube Cloud dashboard:** https://sonarcloud.io/project/overview?id=comzzy_brief-keeper (quality gate passing)
- **SonarQube → Tirion remediation loop (Dec 22, 2026):** SonarQube Cloud reported 12 open code smells (8× `javascript:S8786` super-linear regexes, 4× `Web:S6845` `tabindex` on `<pre>`). Tirion (`tirion --mode build --format result-json`) fixed all 8 regex smells with behavior-preserving edits; its `role="region"` approach left the 4 `tabindex` smells, which were then removed by hand. Result verified on SonarQube Cloud: 0 bugs, 0 vulnerabilities, 0 hotspots, 0 code smells, 0.0% duplication, quality gate `OK`. All 33 tests pass.
- **Pull requests opened by Brief Keeper (3 live, all open, instruction files only, waiting for human review):**
  - https://github.com/comzzy/gitlab/pull/1 — `comzzy/gitlab` (fork of `semantic-release/gitlab`): repaired the Node.js version (`20.8.1+` → `>= 26.13`), the `src/` path (→ `lib/`) and the nonexistent `npm run format:check` script; `npx semantic-release --no-ci` skipped as `skipped_unsafe`. Crash-resume proof run.
  - https://github.com/comzzy/axios/pull/1 — `comzzy/axios` (fork of `axios/axios`): repaired `npm run lint:check` → `npm run lint` and `npm run test:unit` → `npm run test:vitest:unit`; `npm publish` skipped as `skipped_unsafe`.
  - https://github.com/comzzy/marked/pull/1 — `comzzy/marked` (fork of `markedjs/marked`): repaired `Node.js Version: 16+` → `>= 20` and `npm run test:units` → `npm run test:unit`; `npm publish` skipped as `skipped_unsafe`. The `source/` path was routed to `needs_human` by the Reviewer and is left for a person.
- **Unattended 6h 29m Night Shift (`bk-shift-20261222`):** 19/19 cycles, 0 errors — [reports/nightshift-morning-report.md](reports/nightshift-morning-report.md)
- **Unattended 10h 05m Night Shift #2 (`bk-shift-20261223`):** 31/31 cycles, 0 errors, 31/31 git pushes, one process launch — [reports/nightshift-morning-report-2.md](reports/nightshift-morning-report-2.md)
- **Both shifts combined:** 6h 29m 41s (19 cycles) + 10h 05m 08s (31 cycles) = **16h 34m 49s unattended across 50 cycles**, with 0 errors recorded in either shift.
- **Crash proof:** see *Pull-the-Plug Crash & Resume Test* below and *Crash & Resume Audit* in [reports/morning-report.md](reports/morning-report.md)
- **Unattended shift log:** [runs/shift.jsonl](runs/shift.jsonl) (one JSON line per event, pushed to `main` every cycle)
- **Shift #2 log:** [runs/shift-2.jsonl](runs/shift-2.jsonl) and checkpoint [runs/nightshift-state-2.json](runs/nightshift-state-2.json) (Shift #1 files are kept unchanged)

---

## The Problem

Teams rely on `AGENTS.md` and `CLAUDE.md` so coding agents know how to build, test, lint, and navigate a repository. When npm scripts get renamed, directories move, or Node.js versions change, those instruction files quietly rot — and every subsequent agent run wastes tokens or invents broken commands.

Existing linters only flag drift without running the documented commands, fixing the file, gating changes through SonarQube, or surviving an overnight crash without duplicating PRs.

## How Brief Keeper Works (6-Step Omega Durable Workflow)

```
[start]
  │
  ▼
1. scout_check (Deterministic Checker + Sandbox Runner)
   ├─ Parses AGENTS.md / CLAUDE.md / CONTRIBUTING.md for commands, npm scripts, paths, Node version, package manager
   ├─ Compares claims against package.json, lockfiles, .nvmrc, and real filesystem tree
   ├─ Runs allowlisted safe commands in a sandbox and records exact exit codes
   └─ Honestly flags non-allowlisted / dangerous commands (e.g. npx semantic-release) as skipped_unsafe
  │
  ▼
2. review_findings (Omega Reviewer Agent on Fortytwo qwen/qwen4-35b-a3b)
   └─ Triages deterministic evidence into actionable_fix, needs_human, and skipped_unsafe
  │
  ▼
3. tirion_fix (Bounded Tirion Repair on Isolated Branch)
   ├─ Branches cleanly from origin/<defaultBranch>
   ├─ Invokes tirion --mode build --format result-json to repair ONLY instruction files
   ├─ Enforced by .tirion/hooks/pre-tool-use.mjs (exit 2 on non-instruction edits) + post-run git diff allowlist assertion
   └─ Commits the verified AGENTS.md diff on brief-keeper/fix-<hash>
  │
  ▼
4. verify_and_gate (Re-execution + SonarQube Quality Gate)
   ├─ Reruns documented commands on the fix branch to prove exit codes improved
   ├─ Queries SonarQube Cloud /api/qualitygates/project_status (honestly records not_configured when unset — never fakes a pass)
   └─ Queries SonarQube Cloud /api/issues/search?componentKeys=<key>&resolved=false&ps=20 so Omega reads the open issues behind the gate status
  │
  ▼
5. open_pr_and_queue (Idempotent PR + Human Approval Inbox)
   ├─ Checks state/idempotency-journal.json (SHA-256 key of repo + branch + findingHash)
   ├─ If already opened, replays the saved PR URL — zero duplicate PRs after crash/resume
   ├─ Otherwise opens ONE PR via gh pr create and queues it in state/approval-inbox.json (never auto-merges)
   └─ Hard SonarQube gate: if verify_and_gate recorded sonar.passed === false, nothing is pushed or opened; the step returns { blocked: true, status: "blocked_by_sonar", reason } and queues a needs_human item in state/approval-inbox.json
  │
  ▼
6. morning_report (Candid Markdown & HTML Morning Report)
   └─ Writes reports/morning-report.md and reports/morning-report.html with Before/After Exit Codes,
      What Went Wrong / Skipped / Needs Human Review, and Crash & Resume Audit
```

## Live Verification Target

- **Target fork:** [`comzzy/gitlab`](https://github.com/comzzy/gitlab) (forked from `semantic-release/gitlab`)
  - `semantic-release/gitlab` already had organic Node.js version drift (`AGENTS.md` claimed `20.8.1+` while `package.json` declares `engines.node: ">=26.13"`).
  - We added one documented commit on `comzzy/gitlab`'s `master` branch introducing realistic drift (`npm run format:check` instead of `npm run lint`, `src/` instead of `lib/`, and an unsafe release command `npx semantic-release --no-ci`) so Brief Keeper could be tested end-to-end on both repairable drift and honest `skipped_unsafe` / `needs_human` reporting.
- **Verified PR opened by Brief Keeper:** [`comzzy/gitlab#1`](https://github.com/comzzy/gitlab/pull/1)
  - Modified **only** `AGENTS.md` (verified by allowlist guard).
  - Before: `npm run format:check` failed (exit 1); After: `npm run lint` passed (exit 0).
  - `npx semantic-release --no-ci` honestly skipped as `skipped_unsafe`.
  - Pull-the-plug crash test (`--simulate-crash-after tirion_fix`, exit `137`) resumed cleanly via `--resume bk-e2e-001`, skipping all 4 completed steps and opening exactly **1 PR**.

- **Additional verification forks (added after the shift, 22 Dec 2026):**
  - [`comzzy/axios`](https://github.com/comzzy/axios) (fork of `axios/axios`): one documented commit on `v1.x` changed `npm run lint` → `npm run lint:check` and `npm run test:vitest:unit` → `npm run test:unit` (neither script exists) and added `- Release: \`npm publish\` (maintainers only)`. Brief Keeper run `bk-multi-axios-001` opened [`comzzy/axios#1`](https://github.com/comzzy/axios/pull/1), which restores both real script names and changes only `AGENTS.md` (+2 −2). Findings 7 → 3; the remaining 3 are `dist/` build-output and prose tokens the Reviewer routed to `needs_human`.
  - [`comzzy/marked`](https://github.com/comzzy/marked) (fork of `markedjs/marked`): one documented commit on `master` added `Node.js Version: 16+` (package.json declares `>= 20`), changed `npm run test:unit` → `npm run test:units` and `src/` → `source/`, and added an `npm publish` line. Brief Keeper run `bk-multi-marked-001` opened [`comzzy/marked#1`](https://github.com/comzzy/marked/pull/1), which fixes the Node version and the script name and changes only `AGENTS.md` (+2 −2). Findings 22 → 15. The Reviewer routed `source/` to `needs_human`, so it is still unfixed in that PR; most of the other remaining findings are generated build outputs (`lib/`) or prose tokens.
  - Both runs used the same pipeline as `comzzy/gitlab`: scout check, Omega Reviewer, Tirion repair guarded by the pre-tool-use hook and the post-run `git diff` allowlist, verification, and idempotent PR creation. Neither fork has a SonarQube Cloud project, so their reports record the gate as `not_configured` rather than claiming a pass.

## Quick Start

### Prerequisites
- Node.js `>=22.18.0`
- Tirion CLI installed (`tirion --version`) and configured with Fortytwo (`FORTYTWO_API_KEY`)
- GitHub CLI (`gh`) authenticated
- Optional: `SONAR_PROJECT_KEY` and `SONAR_TOKEN` for SonarQube Cloud quality gate checks

### Install & Test
```bash
npm install
npm test
npm run test:coverage
```

### Run One Pass
```bash
node src/cli.mjs --repo comzzy/gitlab --once
```

### Pull-the-Plug Crash & Resume Test
```bash
# 1. Start a run that crashes with exit code 137 right after tirion_fix checkpoints
node src/cli.mjs --repo comzzy/gitlab --once --run-id demo-001 --simulate-crash-after tirion_fix

# 2. Resume from disk — completed steps are skipped and no duplicate PR is created
node src/cli.mjs --repo comzzy/gitlab --resume demo-001
```

### Run Continuous 6+ Hour Night Shift
```bash
node src/cli.mjs --repo comzzy/gitlab --continuous --interval-minutes 15
```
Continuous mode automatically resumes any interrupted checkpoint in `state/crash-checkpoints/`, appends structured JSONL logs to `runs/shift.jsonl`, and refreshes `reports/morning-report.md` and `reports/morning-report.html` on every pass.

## Repository Structure

- `src/checker.mjs` — Deterministic `AGENTS.md` parser, repo comparator, and safe command runner
- `src/tirion-guard.mjs` & `.tirion/hooks/pre-tool-use.mjs` — `PreToolUse` hook restricting edits to instruction files
- `src/sonar.mjs` — SonarQube Cloud quality gate client and open-issues lookup (`fetchOpenSonarIssues`)
- `src/idempotency.mjs` — Atomic JSON `IdempotencyJournal` and `ApprovalInbox`
- `src/report.mjs` — Candid Markdown & HTML Morning Report renderer
- `src/workflow.mjs` — 6-step `@future-agi/omega-core` durable workflow with checkpointing and resume
- `src/cli.mjs` — Single-pass, continuous shift, and crash-resume CLI
- `test/*.test.mjs` — Node built-in test suite generating `coverage/lcov.info`
- `sonar-project.properties` & `.github/workflows/ci.yml` — CI + SonarQube Cloud scan configuration
- `docs/tirion-build-log.md` — Build trace documenting Tirion's role as primary coding tool

## AI Tools Used (Transparency)

- **Tirion (`0.6.0.998`) on Fortytwo (`qwen/qwen4-35b-a3b`)**: Primary coding tool — authored all core modules (`src/*.mjs`, `.tirion/hooks/pre-tool-use.mjs`) and performs the bounded overnight `AGENTS.md` repairs at runtime.
- **Omega (`@future-agi/omega-core` `1.9.0`)**: Durable multi-agent workflow orchestration, checkpointing, and crash-safe resume.
- **Grok Bot**: Research, project scaffolding, test/CI setup, and end-to-end verification assistance.

## Feedback on Tirion & Omega

### Tirion (`0.6.0.998`, Fortytwo `qwen/qwen4-35b-a3b`)

**What worked well**
- `.tirion/hooks/pre-tool-use.mjs` made "edit instruction files only" a hard rule instead of a polite request. The hook checks each tool call and exits `2` to block anything outside `AGENTS.md`, `CLAUDE.md` and `CONTRIBUTING.md`. On the real run, PR #1 touched only `AGENTS.md`.
- `--mode build --format result-json` made it easy to call Tirion from a script and record its exit code as evidence.
- Two unattended build batches wrote the core modules, and both exited `0`.

**What would help for long unattended runs**
- We still added a second check after each Tirion run: a `git diff` against the allowlist that reverts anything out of scope. A built-in summary listing which tool calls the hook blocked would let us trust the hook on its own and skip that extra check.
- Following the Tirion team's tip that `--format jsonl` exposes `denied_by: "hook"`, we added `extractHookDenials` in `src/tirion-guard.mjs` to list hook-blocked tool calls from that stream for the audit trail, while keeping the post-run `git diff` allowlist guard as a second layer; surfacing hook denials directly in `--format result-json` would still be handy.
- A native dry-run mode that runs the hooks and reports what *would* be edited, without writing files, would make it much easier to test hook boundaries before a night shift.
- Clearer, documented exit codes for "hook blocked a tool", "model stopped early" and "provider error" would make overnight logs easier to triage automatically.

### Omega (`@future-agi/omega-core` `1.9.0`)

**What worked well**
- Disk-backed checkpoints survived a real crash. We killed the process with `SIGKILL` (exit `137`) right after `tirion_fix`, and on `--resume` Omega skipped the 4 steps that had already finished (`start`, `scout_check`, `review_findings`, `tirion_fix`).
- The Reviewer agent sorted findings sensibly: 2 `actionable_fix` items, 1 `needs_human` (the moved `src/` path, which it refused to guess), and 1 `skipped_unsafe` (the release command).

**What would help**
- Built-in idempotency keys for outside side effects such as opening a PR. We wrote our own journal (`state/idempotency-journal.json`) to guarantee zero duplicate PRs after a resume. The crash run itself didn't need a replay, because the PR step ran after the crash point.
- First-class telemetry for long shifts: a JSONL export of step start/end, durations and resume events. We built the unattended shift runner and `runs/shift.jsonl` ourselves.

## License

MIT
