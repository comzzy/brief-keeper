/** GET /api/health: liveness probe for the Brief Keeper API. */
import { GITHUB_HEADERS, sendJson } from "./_lib/http.mjs";

export default async function handler(req, res) {
  let githubReachable = false;
  try {
    const response = await fetch("https://api.github.com/rate_limit", {
      headers: GITHUB_HEADERS,
      signal: AbortSignal.timeout(6000),
    });
    githubReachable = response.status < 500;
  } catch {
    githubReachable = false;
  }
  sendJson(res, 200, {
    ok: true,
    service: "brief-keeper-api",
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    githubReachable,
  });
}
