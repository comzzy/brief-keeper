#!/usr/bin/env node
/**
 * Brief Keeper CLI.
 *
 * Supports single pass (--once), continuous unattended Night Shift (--continuous),
 * crash-and-resume (--resume <runId> or auto-resume in continuous mode), and
 * deterministic pull-the-plug testing (--simulate-crash-after <stepId>).
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resumeBriefKeeperRun, runBriefKeeperPass } from "./workflow.mjs";

export const USAGE = `Brief Keeper — overnight instruction-drift repair

Usage:
  brief-keeper --once [options]                      run one full pass
  brief-keeper --continuous [options]                run continuous unattended night shift
  brief-keeper --resume <runId> [options]            resume a crashed run

Options:
  --repo <owner/name>            target repository (default: comzzy/gitlab)
  --work-dir <dir>               state directory (default: current directory)
  --run-id <id>                  run identity (default: generated)
  --once                         run one pass and exit (default when --continuous omitted)
  --continuous                   run continuously at --interval-minutes
  --interval-minutes <N>         minutes between continuous passes (default: 15)
  --max-passes <N>               optional cap on continuous passes (0 = unlimited)
  --sonar-project-key <key>      SonarQube project for the quality gate
  --simulate-crash-after <id>    exit 137 after the named step completes
  --model <name>                 model behind the fortytwo provider
  --base-url <url>               provider base URL
  --resume <runId>               resume the persisted checkpoint of a run
  -h, --help                     show this help

The model API key is read from FORTYTWO_API_KEY; the SonarQube token from
SONAR_TOKEN. Pull requests are always queued for human review, never merged.`;

/** Parses --flag value / --flag / -h style argv into a flags record. */
export function parseArgs(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        index += 1;
      }
    }
  }
  return flags;
}

/** Builds the workflow options record from parsed CLI flags. */
export function optionsFromFlags(flags) {
  const stringFlag = (key) => (typeof flags[key] === "string" ? flags[key] : undefined);
  const intervalRaw = stringFlag("interval-minutes");
  const maxPassesRaw = stringFlag("max-passes");
  const intervalMinutes = intervalRaw ? Math.max(0.01, Number(intervalRaw)) : 15;
  const maxPasses = maxPassesRaw ? Math.max(0, Number.parseInt(maxPassesRaw, 10)) : 0;

  return {
    repo: stringFlag("repo") ?? "comzzy/gitlab",
    workDir: stringFlag("work-dir") ?? process.cwd(),
    runId: stringFlag("run-id"),
    sonarProjectKey: stringFlag("sonar-project-key") ?? process.env.SONAR_PROJECT_KEY,
    simulateCrashAfter: stringFlag("simulate-crash-after"),
    model: stringFlag("model"),
    baseUrl: stringFlag("base-url"),
    continuous: flags.continuous === true,
    once: flags.once === true || flags.continuous !== true,
    intervalMinutes: Number.isFinite(intervalMinutes) ? intervalMinutes : 15,
    maxPasses: Number.isFinite(maxPasses) ? maxPasses : 0,
  };
}

/** Appends one structured JSONL event to workDir/runs/shift.jsonl. */
export function appendShiftLog(workDir, entry) {
  const runsDir = path.join(workDir, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const logPath = path.join(runsDir, "shift.jsonl");
  const record = { timestamp: new Date().toISOString(), ...entry };
  fs.appendFileSync(logPath, JSON.stringify(record) + "\n", "utf8");
  return logPath;
}

/** Lists any pending crash checkpoint run IDs waiting for auto-resume. */
export function findPendingCrashRunIds(workDir) {
  const crashDir = path.join(workDir, "state", "crash-checkpoints");
  if (!fs.existsSync(crashDir)) {
    return [];
  }
  return fs
    .readdirSync(crashDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -5))
    .sort();
}

/** Prints the run summary and returns the process exit code. */
export function exitCodeFor(result) {
  return result?.status === "succeeded" ? 0 : 1;
}

/** Runs one continuous Night Shift loop with auto-resume and JSONL shift logging. */
export async function runContinuousShift(options, deps = {}) {
  const runPass = deps.runPass ?? runBriefKeeperPass;
  const resumePass = deps.resumePass ?? resumeBriefKeeperRun;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  let passNumber = 0;
  const results = [];
  let stopRequested = false;

  const onSignal = () => {
    stopRequested = true;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    while (!stopRequested) {
      passNumber += 1;
      const pendingIds = findPendingCrashRunIds(options.workDir);
      let result;
      let mode;
      if (pendingIds.length > 0) {
        const resumeId = pendingIds[0];
        mode = "auto_resume";
        appendShiftLog(options.workDir, { passNumber, mode, runId: resumeId, event: "start" });
        result = await resumePass(resumeId, options);
      } else {
        mode = "scheduled_pass";
        appendShiftLog(options.workDir, { passNumber, mode, repo: options.repo, event: "start" });
        result = await runPass(options);
      }
      results.push(result);
      appendShiftLog(options.workDir, {
        passNumber,
        mode,
        runId: result?.runId ?? null,
        status: result?.status ?? "unknown",
        event: "finish",
      });

      if (options.maxPasses > 0 && passNumber >= options.maxPasses) {
        break;
      }
      if (!stopRequested) {
        await sleep(Math.round(options.intervalMinutes * 60_000));
      }
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  return results;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const flags = parseArgs(argv);
  const log = deps.log ?? console.log;
  const errorLog = deps.errorLog ?? console.error;
  const runPass = deps.runPass ?? runBriefKeeperPass;
  const resumePass = deps.resumePass ?? resumeBriefKeeperRun;

  if (flags.help === true) {
    log(USAGE);
    return 0;
  }

  const options = optionsFromFlags(flags);

  if (flags.resume !== undefined) {
    const runId = typeof flags.resume === "string" ? flags.resume : undefined;
    if (runId === undefined || runId.trim() === "") {
      errorLog("brief-keeper: --resume requires a run id");
      return 2;
    }
    appendShiftLog(options.workDir, { mode: "manual_resume", runId, event: "start" });
    const result = await resumePass(runId, options);
    appendShiftLog(options.workDir, {
      mode: "manual_resume",
      runId: result?.runId ?? runId,
      status: result?.status ?? "unknown",
      event: "finish",
    });
    log(JSON.stringify(result, null, 2));
    return exitCodeFor(result);
  }

  if (options.continuous) {
    const results = await runContinuousShift(options, { runPass, resumePass, sleep: deps.sleep });
    const last = results.at(-1);
    log(JSON.stringify({ mode: "continuous", passes: results.length, last }, null, 2));
    return last ? exitCodeFor(last) : 0;
  }

  appendShiftLog(options.workDir, { mode: "once", repo: options.repo, event: "start" });
  const result = await runPass(options);
  appendShiftLog(options.workDir, {
    mode: "once",
    runId: result?.runId ?? null,
    status: result?.status ?? "unknown",
    event: "finish",
  });
  log(JSON.stringify(result, null, 2));
  return exitCodeFor(result);
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
      console.error(`[brief-keeper] run failed: ${detail}`);
      process.exitCode = 1;
    });
}
