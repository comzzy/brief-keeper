import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("web API checker copy is byte-identical to src/checker.mjs (no duplication drift)", () => {
  const source = fs.readFileSync(path.join(root, "src/checker.mjs"), "utf8");
  const copy = fs.readFileSync(path.join(root, "web/api/_lib/checker.mjs"), "utf8");
  assert.equal(copy, source);
});

test("web API scan route uses the shared checker copy", () => {
  const scan = fs.readFileSync(path.join(root, "web/api/_lib/scan.mjs"), "utf8");
  assert.match(scan, /from "\.\/checker\.mjs"/);
  for (const fn of ["parseInstructionClaims", "compareClaimsWithRepo", "isCommandSafe"]) {
    assert.ok(scan.includes(fn), fn + " must be used by the live scan");
  }
});
