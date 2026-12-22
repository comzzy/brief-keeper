import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeFindingKey, IdempotencyJournal, ApprovalInbox } from "../src/idempotency.mjs";

test("makeFindingKey is deterministic and validates inputs", () => {
  const k1 = makeFindingKey("comzzy/gitlab", "fix-1", "abc");
  const k2 = makeFindingKey("comzzy/gitlab", "fix-1", "abc");
  const k3 = makeFindingKey("comzzy/gitlab", "fix-2", "abc");
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  assert.equal(k1.length, 64);
  assert.throws(() => makeFindingKey("", "b", "c"), TypeError);
});

test("IdempotencyJournal persists and replays entries atomically across instances", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-idem-"));
  const filePath = path.join(dir, "journal.json");
  try {
    const j1 = new IdempotencyJournal(filePath);
    assert.equal(j1.has("k1"), false);
    assert.equal(j1.get("k1"), undefined);

    j1.record("k1", { prUrl: "https://github.com/comzzy/gitlab/pull/1" });
    assert.equal(j1.has("k1"), true);
    assert.equal(j1.get("k1").prUrl, "https://github.com/comzzy/gitlab/pull/1");

    const j2 = new IdempotencyJournal(filePath);
    assert.equal(j2.has("k1"), true);
    assert.equal(j2.list().length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ApprovalInbox enqueues, reads, and updates approval status atomically", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-inbox-"));
  const filePath = path.join(dir, "approvals.json");
  try {
    const inbox = new ApprovalInbox(filePath);
    assert.deepEqual(inbox.list(), []);

    const item = inbox.enqueue({
      repo: "comzzy/gitlab",
      prUrl: "https://github.com/comzzy/gitlab/pull/1",
      status: "awaiting_human_review",
    });
    assert.ok(item.id);
    assert.equal(inbox.get(item.id).status, "awaiting_human_review");

    const updated = inbox.updateStatus(item.id, "approved", "Looks great");
    assert.equal(updated.status, "approved");
    assert.equal(updated.note, "Looks great");
    assert.equal(inbox.list().length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
