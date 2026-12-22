#!/usr/bin/env node
/**
 * Idempotent watchdog for the Brief Keeper unattended Night Shift.
 *
 *   node scripts/ensure-shift.mjs
 *
 * - status "completed" in runs/nightshift-state.json: prints a summary, exits 0.
 * - runner alive (pid in state/nightshift-runtime/brief-keeper-shift.pid, or any nightshift-runner
 *   process): prints elapsed time, cycles completed and the latest timestamp.
 * - runner dead before completion: relaunches it detached, resuming
 *   from runs/nightshift-state.json (same run id, same start time, next cycle).
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE_PATH = path.join(ROOT, "runs", "nightshift-state.json");
const LOG_JSONL = path.join(ROOT, "runs", "shift.jsonl");
const RUNTIME_DIR = path.join(ROOT, "state", "nightshift-runtime");
const PID_PATH = process.env.BK_SHIFT_PID_FILE ?? path.join(RUNTIME_DIR, "brief-keeper-shift.pid");
const OUT_LOG = process.env.BK_SHIFT_OUT_LOG ?? path.join(RUNTIME_DIR, "brief-keeper-shift.log");
const RUNNER = path.join(ROOT, "scripts", "nightshift-runner.mjs");

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const cmdline = fs.readFileSync("/proc/" + pid + "/cmdline", "utf8");
    return cmdline.includes("nightshift-runner.mjs");
  } catch {
    return true;
  }
}

function findRunnerPids() {
  const pids = new Set();
  try {
    const fromFile = Number.parseInt(fs.readFileSync(PID_PATH, "utf8").trim(), 10);
    if (processAlive(fromFile)) pids.add(fromFile);
  } catch {
    // no pid file
  }
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number.parseInt(name, 10);
    if (pid === process.pid || !processAlive(pid)) continue;
    try {
      const args = fs.readFileSync("/proc/" + name + "/cmdline", "utf8").split("\0");
      if (args.some((a) => a.endsWith("scripts/nightshift-runner.mjs"))) pids.add(pid);
    } catch {
      // process vanished or not readable
    }
  }
  return [...pids];
}

function lastLogEntry() {
  try {
    const lines = fs.readFileSync(LOG_JSONL, "utf8").split(/\r?\n/).filter((l) => l.trim() !== "");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        return { entry: JSON.parse(lines[i]), lineCount: lines.length };
      } catch {
        // skip malformed line
      }
    }
    return { entry: null, lineCount: lines.length };
  } catch {
    return { entry: null, lineCount: 0 };
  }
}

function wat(iso) {
  if (!iso) return "n/a";
  return new Date(Date.parse(iso) + 3600_000).toISOString().replace("T", " ").slice(0, 19) + " WAT";
}

function elapsedText(startedAt) {
  const ms = Date.now() - Date.parse(startedAt);
  const total = Math.max(0, Math.floor(ms / 60_000));
  return Math.floor(total / 60) + "h " + String(total % 60).padStart(2, "0") + "m";
}

function printStatus(prefix, state) {
  const last = lastLogEntry();
  console.log(prefix);
  console.log("  run id: " + state.runId + " | status: " + state.status);
  console.log("  started: " + wat(state.startedAt) + " | target end: " + wat(state.targetEndAt) + " | elapsed: " + elapsedText(state.startedAt));
  console.log("  cycles completed: " + state.cyclesCompleted + (state.currentCycle ? " (cycle " + state.currentCycle + " in progress)" : "") + " | next cycle: " + wat(state.nextCycleAt));
  console.log("  last cycle finished: " + wat(state.lastCycleAt) + (state.lastCycleSummary ? " | " + JSON.stringify(state.lastCycleSummary) : ""));
  console.log("  runs/shift.jsonl lines: " + last.lineCount + " | latest entry: " + (last.entry ? last.entry.timestamp + " (" + wat(last.entry.timestamp) + ") " + last.entry.event + (last.entry.cycle ? " cycle " + last.entry.cycle : "") : "none"));
}

function main() {
  const state = readJson(STATE_PATH);
  if (state === null) {
    console.log("runs/nightshift-state.json is missing or unreadable; nothing to resume. Start the runner with: node scripts/nightshift-runner.mjs");
    return 1;
  }
  if (state.status === "completed") {
    printStatus("Night Shift completed.", state);
    console.log("  finished: " + wat(state.finishedAt) + " | report: reports/nightshift-morning-report.md");
    return 0;
  }
  const pids = findRunnerPids();
  if (pids.length > 0) {
    printStatus("Night Shift runner is alive (pid " + pids.join(", ") + ").", state);
    return 0;
  }
  printStatus("Night Shift runner is NOT running and the shift is not completed; relaunching detached.", state);
  fs.mkdirSync(path.dirname(OUT_LOG), { recursive: true, mode: 0o700 });
  const out = fs.openSync(OUT_LOG, "a", 0o600);
  const env = { ...process.env };
  delete env.GH_TOKEN;
  const child = spawn(process.execPath, [RUNNER], { cwd: ROOT, detached: true, stdio: ["ignore", out, out], env });
  child.unref();
  fs.mkdirSync(path.dirname(PID_PATH), { recursive: true, mode: 0o700 });
  fs.writeFileSync(PID_PATH, String(child.pid) + "\n", { encoding: "utf8", mode: 0o600 });
  console.log("  relaunched pid " + child.pid + "; output: " + OUT_LOG);
  return 0;
}

process.exitCode = main();
