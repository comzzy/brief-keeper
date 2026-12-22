import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseArgs,
  optionsFromFlags,
  appendShiftLog,
  findPendingCrashRunIds,
  exitCodeFor,
  runContinuousShift,
  main,
} from "../src/cli.mjs";

test("parseArgs and optionsFromFlags parse CLI flags cleanly", () => {
  const flags = parseArgs([
    "--repo",
    "comzzy/gitlab",
    "--continuous",
    "--interval-minutes",
    "10",
    "--max-passes",
    "2",
    "--sonar-project-key",
    "comzzy_brief-keeper",
  ]);
  assert.equal(flags.repo, "comzzy/gitlab");
  assert.equal(flags.continuous, true);

  const opts = optionsFromFlags(flags);
  assert.equal(opts.repo, "comzzy/gitlab");
  assert.equal(opts.continuous, true);
  assert.equal(opts.once, false);
  assert.equal(opts.intervalMinutes, 10);
  assert.equal(opts.maxPasses, 2);
  assert.equal(opts.sonarProjectKey, "comzzy_brief-keeper");
  assert.equal(exitCodeFor({ status: "succeeded" }), 0);
  assert.equal(exitCodeFor({ status: "failed" }), 1);
});

test("main handles --help, --once, --resume, and --continuous with auto-resume", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-cli-"));
  try {
    const logs = [];
    const errors = [];
    assert.equal(await main(["--help"], { log: (m) => logs.push(m) }), 0);
    assert.match(logs[0], /Brief Keeper/);

    assert.equal(await main(["--resume"], { errorLog: (m) => errors.push(m) }), 2);

    const onceCode = await main(["--once", "--work-dir", workDir], {
      log: () => {},
      runPass: async () => ({ runId: "r1", status: "succeeded" }),
    });
    assert.equal(onceCode, 0);

    const resumeCode = await main(["--resume", "r1", "--work-dir", workDir], {
      log: () => {},
      resumePass: async (id) => ({ runId: id, status: "succeeded" }),
    });
    assert.equal(resumeCode, 0);

    // Simulate pending crash checkpoint for auto-resume in continuous mode
    const crashDir = path.join(workDir, "state", "crash-checkpoints");
    fs.mkdirSync(crashDir, { recursive: true });
    fs.writeFileSync(path.join(crashDir, "crashed-1.json"), "{}", "utf8");
    assert.deepEqual(findPendingCrashRunIds(workDir), ["crashed-1"]);

    const modes = [];
    const results = await runContinuousShift(
      { repo: "comzzy/gitlab", workDir, intervalMinutes: 0.01, maxPasses: 2 },
      {
        sleep: async () => {},
        resumePass: async (id) => {
          modes.push(`resume:${id}`);
          fs.rmSync(path.join(crashDir, `${id}.json`), { force: true });
          return { runId: id, status: "succeeded" };
        },
        runPass: async () => {
          modes.push("pass");
          return { runId: "r2", status: "succeeded" };
        },
      }
    );
    assert.equal(results.length, 2);
    assert.deepEqual(modes, ["resume:crashed-1", "pass"]);

    const logPath = appendShiftLog(workDir, { event: "test" });
    assert.ok(fs.existsSync(logPath));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
