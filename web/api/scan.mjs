/**
 * /api/scan: live AGENTS.md drift scan of any public GitHub repository.
 *   POST /api/scan  { "repo": "owner/repo", "ref"?: "branch" }
 *   GET  /api/scan?repo=owner/repo&ref=branch
 */
import { ApiError, readJsonBody, sendError, sendJson } from "./_lib/http.mjs";
import { scanRepository } from "./_lib/scan.mjs";

export default async function handler(req, res) {
  try {
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
      res.statusCode = 204;
      res.setHeader("Allow", "GET, POST, OPTIONS");
      res.end();
      return;
    }
    let repo;
    let ref;
    if (method === "POST") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        throw new ApiError(400, "invalid_json", "Request body must be valid JSON, e.g. {\"repo\":\"owner/repo\"}.");
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        throw new ApiError(400, "invalid_body", "Request body must be a JSON object, e.g. {\"repo\":\"owner/repo\"}.");
      }
      repo = body.repo;
      ref = body.ref;
    } else if (method === "GET") {
      const url = new URL(req.url ?? "/", "http://localhost");
      repo = url.searchParams.get("repo") ?? undefined;
      ref = url.searchParams.get("ref") ?? undefined;
    } else {
      res.setHeader("Allow", "GET, POST, OPTIONS");
      throw new ApiError(405, "method_not_allowed", "Use GET or POST.");
    }
    if (repo === undefined || repo === null || repo === "") {
      throw new ApiError(400, "missing_repo", "Provide repo in the form \"owner/repo\".");
    }
    if (typeof repo === "string") repo = repo.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/, "").replace(/\/$/, "");
    const result = await scanRepository(repo, ref === "" ? undefined : ref);
    sendJson(res, 200, result);
  } catch (error) {
    sendError(res, error);
  }
}
