/**
 * Crash-safe, idempotent persistence for findings and approval items.
 *
 * Both stores are JSON files written atomically (temporary file + rename), so
 * a crashed run can never leave a half-written journal or inbox behind.
 * Node.js 22+ ESM. Zero external dependencies.
 */

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const STORE_VERSION = 1;

function assertNonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads a JSON store file, returning null when it does not exist yet. */
function readJsonStore(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw new Error(`Failed to read store at ${filePath}: ${error.message}`);
  }
}

/** Writes a JSON store atomically via a temporary file and rename. */
function writeJsonStoreAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(temporaryPath, { force: true });
    } catch {
      // Best-effort cleanup of the temporary file.
    }
    throw new Error(`Failed to write store at ${filePath}: ${error.message}`);
  }
}

/**
 * Deterministic idempotency key for one finding in one repository and branch.
 *
 * @param {string} repo Repository identifier (e.g. "owner/name").
 * @param {string} branch Branch name.
 * @param {string} findingHash Hash identifying the finding itself.
 * @returns {string} SHA-256 hex digest.
 */
export function makeFindingKey(repo, branch, findingHash) {
  assertNonEmptyString(repo, "repo");
  assertNonEmptyString(branch, "branch");
  assertNonEmptyString(findingHash, "findingHash");
  return createHash("sha256").update(`${repo}\n${branch}\n${findingHash}`).digest("hex");
}

/** JSON-file journal that marks findings as already processed. */
export class IdempotencyJournal {
  #filePath;

  constructor(filePath) {
    assertNonEmptyString(filePath, "filePath");
    this.#filePath = filePath;
  }

  #load() {
    const store = readJsonStore(this.#filePath);
    if (store === null) {
      return { version: STORE_VERSION, entries: {} };
    }
    if (!isRecord(store) || !isRecord(store.entries)) {
      throw new Error(`Idempotency journal at ${this.#filePath} is corrupted`);
    }
    return store;
  }

  /** Returns the recorded value for a key, or undefined. */
  get(key) {
    assertNonEmptyString(key, "key");
    const { entries } = this.#load();
    return Object.hasOwn(entries, key) ? entries[key] : undefined;
  }

  /** True when a key has already been recorded. */
  has(key) {
    assertNonEmptyString(key, "key");
    const { entries } = this.#load();
    return Object.hasOwn(entries, key);
  }

  /** Records a key with an arbitrary JSON-serializable value. */
  record(key, value) {
    assertNonEmptyString(key, "key");
    const store = this.#load();
    store.entries[key] = value === undefined ? null : value;
    writeJsonStoreAtomic(this.#filePath, store);
  }

  /** Lists all recorded entries sorted by key. */
  list() {
    const { entries } = this.#load();
    return Object.entries(entries)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, value]) => ({ key, value }));
  }
}

/** JSON-file inbox of items awaiting approval before an action proceeds. */
export class ApprovalInbox {
  #filePath;

  constructor(filePath) {
    assertNonEmptyString(filePath, "filePath");
    this.#filePath = filePath;
  }

  #load() {
    const store = readJsonStore(this.#filePath);
    if (store === null) {
      return { version: STORE_VERSION, items: [] };
    }
    if (!isRecord(store) || !Array.isArray(store.items)) {
      throw new Error(`Approval inbox at ${this.#filePath} is corrupted`);
    }
    return store;
  }

  #find(items, id) {
    return items.find((item) => isRecord(item) && item.id === id);
  }

  /** Adds an item to the inbox and returns the stored entry. */
  enqueue(item) {
    if (!isRecord(item)) {
      throw new TypeError("item must be an object");
    }
    const store = this.#load();
    const now = new Date().toISOString();
    const entry = {
      ...item,
      id: typeof item.id === "string" && item.id.trim() !== "" ? item.id : randomUUID(),
      status:
        typeof item.status === "string" && item.status !== "" ? item.status : "pending",
      createdAt: now,
      updatedAt: now,
    };
    store.items.push(entry);
    writeJsonStoreAtomic(this.#filePath, store);
    return { ...entry };
  }

  /** Lists all inbox items (copies). */
  list() {
    return this.#load().items.map((item) => ({ ...item }));
  }

  /** Returns one inbox item by id, or undefined. */
  get(id) {
    assertNonEmptyString(id, "id");
    const match = this.#find(this.#load().items, id);
    return match === undefined ? undefined : { ...match };
  }

  /** Updates an item's status (and optional note); returns the updated item. */
  updateStatus(id, status, note) {
    assertNonEmptyString(id, "id");
    assertNonEmptyString(status, "status");
    if (note !== undefined && typeof note !== "string") {
      throw new TypeError("note must be a string when provided");
    }
    const store = this.#load();
    const item = this.#find(store.items, id);
    if (item === undefined) {
      throw new Error(`Approval item not found: ${id}`);
    }
    item.status = status;
    if (note !== undefined) {
      item.note = note;
    }
    item.updatedAt = new Date().toISOString();
    writeJsonStoreAtomic(this.#filePath, store);
    return { ...item };
  }
}
