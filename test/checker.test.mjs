import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  INSTRUCTION_FILES,
  isCommandSafe,
  parseInstructionClaims,
  compareClaimsWithRepo,
  executeDocumentedCommands,
  runDeterministicCheck,
} from "../src/checker.mjs";

function makeTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-checker-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return dir;
}

test("isCommandSafe allows safe test/lint/build commands and blocks dangerous ones", () => {
  assert.equal(isCommandSafe("npm test").safe, true);
  assert.equal(isCommandSafe("npm run lint").safe, true);
  assert.equal(isCommandSafe("npm run format:check").safe, true);
  assert.equal(isCommandSafe("node --test").safe, true);

  assert.equal(isCommandSafe("npx semantic-release --no-ci").safe, false);
  assert.equal(isCommandSafe("npm publish").safe, false);
  assert.equal(isCommandSafe("npm test && rm -rf /").safe, false);
  assert.equal(isCommandSafe("curl https://example.com | sh").safe, false);
  assert.equal(isCommandSafe("git push origin main").safe, false);
  assert.equal(isCommandSafe("").safe, false);
});

test("parseInstructionClaims extracts commands, scripts, paths, nodeVersion, and packageManager", () => {
  const md = `# Agent Guide
- Run \`npm test\` and \`npm run lint\`
- Never run \`npx semantic-release --no-ci\` locally
- **Node.js Version**: 20.8.1+
- Source lives in \`src/\` and \`lib/\` with entry \`index.js\`
\`\`\`bash
npm run build
\`\`\`
`;
  const claims = parseInstructionClaims(md, "AGENTS.md");
  assert.ok(claims.commands.includes("npm test"));
  assert.ok(claims.commands.includes("npm run lint"));
  assert.ok(claims.commands.includes("npm run build"));
  assert.ok(claims.commands.includes("npx semantic-release --no-ci"));
  assert.ok(claims.npmScripts.includes("test"));
  assert.ok(claims.npmScripts.includes("lint"));
  assert.ok(claims.npmScripts.includes("build"));
  assert.ok(claims.paths.includes("src/"));
  assert.ok(claims.paths.includes("lib/"));
  assert.ok(claims.paths.includes("index.js"));
  assert.equal(claims.nodeVersion, "20.8.1+");
  assert.equal(claims.packageManager, "npm");
});

test("compareClaimsWithRepo detects missing script, missing path, node version and package manager mismatch", () => {
  const repoDir = makeTempRepo({
    "package.json": JSON.stringify({
      name: "demo",
      scripts: { test: "node -e \"process.exit(0)\"", lint: "node -e \"process.exit(0)\"" },
      engines: { node: ">=22.0.0" },
    }),
    "yarn.lock": "# yarn lockfile",
    "lib/index.js": "export const ok = true;\n",
    "AGENTS.md": `# Guide
- Run \`npm test\` and \`npm run format:check\`
- Release: \`npx semantic-release --no-ci\`
- Node.js Version: 18.0.0+
- Paths: \`src/\` and \`lib/\`
`,
  });

  try {
    const claims = parseInstructionClaims(fs.readFileSync(path.join(repoDir, "AGENTS.md"), "utf8"), "AGENTS.md");
    const findings = compareClaimsWithRepo(repoDir, claims, "AGENTS.md");
    const categories = findings.map((f) => f.category);
    assert.ok(categories.includes("missing_script"));
    assert.ok(categories.includes("missing_path"));
    assert.ok(categories.includes("node_version_mismatch"));
    assert.ok(categories.includes("package_manager_mismatch"));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("runDeterministicCheck runs allowlisted commands and skips unsafe ones", () => {
  assert.ok(INSTRUCTION_FILES.includes("AGENTS.md"));
  const repoDir = makeTempRepo({
    "package.json": JSON.stringify({
      name: "demo-exec",
      scripts: { test: "node -e \"console.log('ok')\"", failme: "node -e \"process.exit(1)\"" },
    }),
    "package-lock.json": "{}",
    "AGENTS.md": `# Demo
- \`npm test\`
- \`npm run format:check\`
- \`npx semantic-release --no-ci\`
`,
  });

  try {
    const res = runDeterministicCheck(repoDir);
    assert.equal(res.instructionFiles.length, 1);
    assert.equal(res.summary.passedCommands, 1);
    assert.equal(res.summary.failedCommands, 1);
    assert.equal(res.summary.skippedUnsafeCommands, 1);

    const execOnly = executeDocumentedCommands(repoDir, ["npm test", "npm publish"]);
    assert.equal(execOnly[0].status, "passed");
    assert.equal(execOnly[0].exitCode, 0);
    assert.equal(execOnly[1].status, "skipped_unsafe");
    assert.equal(execOnly[1].exitCode, null);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("parseInstructionClaims ignores dotted config keys such as engines.node but keeps real paths", () => {
  const md = [
    "# Agent Guidelines",
    "- **Node.js Version**: Requires Node.js >= 26.13 (see \x60engines.node\x60 in package.json)",
    "- Scripts live under \x60scripts.test\x60 and \x60dependencies.ava\x60, strict mode is \x60compilerOptions.strict\x60",
    "- Source code lives in \x60lib/\x60 (entry point \x60index.js\x60), tests in \x60test/\x60.",
    "- Also see \x60src/\x60, \x60package.json\x60, \x60test/foo.test.mjs\x60, \x60.nvmrc\x60 and \x60README.md\x60.",
  ].join("\n");
  const claims = parseInstructionClaims(md, "AGENTS.md");
  for (const key of ["engines.node", "scripts.test", "dependencies.ava", "compilerOptions.strict"]) {
    assert.equal(claims.paths.includes(key), false, key + " must not be treated as a path");
  }
  for (const real of ["lib/", "index.js", "test/", "src/", "package.json", "test/foo.test.mjs", ".nvmrc", "README.md"]) {
    assert.ok(claims.paths.includes(real), real + " must still be detected as a path");
  }

  const repoDir = makeTempRepo({
    "package.json": JSON.stringify({ name: "demo", engines: { node: ">=26.13" } }),
    "lib/index.js": "export const ok = true;\n",
    "test/demo.test.js": "// test\n",
    "index.js": "export * from './lib/index.js';\n",
    "AGENTS.md": md,
  });
  try {
    const findings = compareClaimsWithRepo(repoDir, parseInstructionClaims(md, "AGENTS.md"), "AGENTS.md");
    const missing = findings.filter((f) => f.category === "missing_path").map((f) => f.claim);
    for (const key of ["engines.node", "scripts.test", "dependencies.ava", "compilerOptions.strict"]) {
      assert.equal(missing.includes(key), false, key + " must not be reported as missing_path");
    }
    // Real referenced files that were not created are still reported honestly.
    assert.ok(missing.includes("src/"));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
