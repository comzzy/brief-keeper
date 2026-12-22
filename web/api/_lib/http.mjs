/** Small HTTP helpers shared by the Brief Keeper serverless API routes. */

export const GITHUB_HEADERS = Object.freeze({
  "User-Agent": "brief-keeper",
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
});

export const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const REF_PATTERN = /^[A-Za-z0-9_./-]{1,200}$/;

/** Sends a JSON response with no-store caching. */
export function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

/** Reads and parses a JSON request body (Vercel pre-parses req.body when possible). */
export async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string") {
      return req.body.trim() === "" ? {} : JSON.parse(req.body);
    }
    if (Buffer.isBuffer(req.body)) {
      const text = req.body.toString("utf8");
      return text.trim() === "" ? {} : JSON.parse(text);
    }
    return req.body;
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text.trim() === "" ? {} : JSON.parse(text);
}

/** Error carrying an HTTP status and a stable machine-readable code. */
export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/**
 * Fetches a GitHub URL and classifies the outcome.
 * Returns { status, ok, json, text, rateLimited, headers }.
 */
export async function githubFetch(url, { raw = false, timeoutMs = 10_000 } = {}) {
  const headers = { ...GITHUB_HEADERS };
  if (raw) {
    headers.Accept = "application/vnd.github.raw";
  }
  let response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
  } catch (error) {
    throw new ApiError(502, "github_unreachable", "Could not reach the GitHub API: " + (error?.name === "TimeoutError" ? "request timed out" : "network error"));
  }
  const text = await response.text();
  const remaining = response.headers.get("x-ratelimit-remaining");
  const rateLimited =
    (response.status === 403 || response.status === 429) &&
    (remaining === "0" || /rate limit/i.test(text));
  let json = null;
  if (!raw) {
    try {
      json = text === "" ? null : JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, ok: response.ok, json, text, rateLimited, headers: response.headers };
}

/** Converts a rate-limited GitHub response into a clean 429 ApiError. */
export function rateLimitError(result) {
  const reset = Number(result.headers.get("x-ratelimit-reset"));
  const resetAt = Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : null;
  return new ApiError(
    429,
    "github_rate_limited",
    "GitHub's public API rate limit for this server was reached. Please try again" + (resetAt ? " after " + resetAt : " later") + ".",
    { resetAt },
  );
}

/** Sends an ApiError (or an unexpected error as a generic 500 without a stack trace). */
export function sendError(res, error) {
  if (error instanceof ApiError) {
    sendJson(res, error.status, { ok: false, error: error.code, message: error.message, ...error.extra });
    return;
  }
  console.error("brief-keeper api error:", error?.message ?? error);
  sendJson(res, 500, { ok: false, error: "internal_error", message: "Unexpected server error while handling the request." });
}
