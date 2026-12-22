import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("src/checker.mjs re-exports the single checker implementation in web/api/_lib (no duplicated code)", async () => {
  const source = fs.readFileSync(path.join(root, "src/checker.mjs"), "utf8");
  assert.match(source, /export \* from "\.\.\/web\/api\/_lib\/checker\.mjs";/);
  const cli = await import("../src/checker.mjs");
  const api = await import("../web/api/_lib/checker.mjs");
  for (const name of ["parseInstructionClaims", "compareClaimsWithRepo", "isCommandSafe", "runDeterministicCheck"]) {
    assert.equal(typeof api[name], "function", name);
    assert.equal(cli[name], api[name], name + " must be the same implementation");
  }
});

test("web API scan route uses the shared checker copy", () => {
  const scan = fs.readFileSync(path.join(root, "web/api/_lib/scan.mjs"), "utf8");
  assert.match(scan, /from "\.\/checker\.mjs"/);
  for (const fn of ["parseInstructionClaims", "compareClaimsWithRepo", "isCommandSafe"]) {
    assert.ok(scan.includes(fn), fn + " must be used by the live scan");
  }
});
