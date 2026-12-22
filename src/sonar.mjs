/**
 * SonarQube quality-gate lookup.
 *
 * Queries the SonarQube/SonarCloud quality-gate API for a project and maps the
 * result onto a small verdict object used by the overnight pipeline.
 * Node.js 22+ ESM. Zero external dependencies.
 */

const DEFAULT_BASE_URL = "https://sonarcloud.io";

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strips trailing slashes with a linear scan (no regex backtracking). */
function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
}

function buildQualityGateUrl(baseUrl, projectKey, branch) {
  const base =
    typeof baseUrl === "string" && baseUrl.trim() !== ""
      ? stripTrailingSlashes(baseUrl.trim())
      : DEFAULT_BASE_URL;
  const url = new URL(`${base}/api/qualitygates/project_status`);
  url.searchParams.set("projectKey", projectKey);
  if (branch !== null) {
    url.searchParams.set("branch", branch);
  }
  return url.toString();
}

function fetchErrorResult(projectKey, branch, reason) {
  return { status: "fetch_error", passed: false, projectKey, branch, conditions: [], reason };
}

function errorResult(projectKey, branch, reason, conditions = []) {
  return { status: "error", passed: false, projectKey, branch, conditions, reason };
}

/**
 * Checks the SonarQube quality gate for a project.
 *
 * @param {object} options Connection options.
 * @param {string} [options.projectKey] Sonar project key; when absent the gate
 *   is reported as not configured.
 * @param {string} [options.branch] Branch to check.
 * @param {string} [options.token] Optional bearer token for authenticated APIs.
 * @param {string} [options.baseUrl] API base URL (default https://sonarcloud.io).
 * @param {function} [options.fetchImpl] Fetch implementation (default global fetch).
 * @returns {Promise<object>} Verdict with status, passed flag, conditions and reason.
 */
export async function checkSonarQualityGate({
  projectKey,
  branch,
  token,
  baseUrl = DEFAULT_BASE_URL,
  fetchImpl = fetch,
} = {}) {
  const normalizedBranch =
    typeof branch === "string" && branch.trim() !== "" ? branch.trim() : null;
  if (typeof projectKey !== "string" || projectKey.trim() === "") {
    return {
      status: "not_configured",
      passed: null,
      projectKey: null,
      branch: normalizedBranch,
      conditions: [],
      reason: "SONAR_PROJECT_KEY is not configured for this repository",
    };
  }

  const key = projectKey.trim();
  const url = buildQualityGateUrl(baseUrl, key, normalizedBranch);
  const headers = { accept: "application/json" };
  if (typeof token === "string" && token.trim() !== "") {
    headers.authorization = `Bearer ${token.trim()}`;
  }
  if (typeof fetchImpl !== "function") {
    return fetchErrorResult(key, normalizedBranch, "No fetch implementation is available");
  }

  let response;
  try {
    response = await fetchImpl(url, { headers });
  } catch (error) {
    return fetchErrorResult(
      key,
      normalizedBranch,
      `Quality gate request failed: ${errorMessage(error)}`,
    );
  }
  if (!isRecord(response) || typeof response.ok !== "boolean") {
    return fetchErrorResult(
      key,
      normalizedBranch,
      "Quality gate request returned no valid response",
    );
  }
  if (!response.ok) {
    return errorResult(key, normalizedBranch, `SonarQube API returned HTTP ${response.status}`);
  }

  let body;
  try {
    body = await response.json();
  } catch (error) {
    return errorResult(
      key,
      normalizedBranch,
      `Could not parse SonarQube response: ${errorMessage(error)}`,
    );
  }

  const statusObj = isRecord(body?.projectStatus) ? body.projectStatus : isRecord(body?.qualityGate) ? body.qualityGate : null;
  const projectStatus =
    typeof statusObj?.status === "string"
      ? statusObj.status
      : typeof statusObj?.projectStatus === "string"
        ? statusObj.projectStatus
        : undefined;
  const conditions = Array.isArray(statusObj?.conditions) ? statusObj.conditions : [];

  if (projectStatus === "OK") {
    return {
      status: "ok",
      passed: true,
      projectKey: key,
      branch: normalizedBranch,
      conditions,
      reason: "Quality gate passed",
    };
  }
  if (projectStatus === "WARN") {
    return {
      status: "warn",
      passed: true,
      projectKey: key,
      branch: normalizedBranch,
      conditions,
      reason: "Quality gate passed with warnings",
    };
  }
  const reason =
    typeof projectStatus === "string" && projectStatus !== ""
      ? `Quality gate status is ${projectStatus}`
      : "Quality gate response did not include a project status";
  return errorResult(key, normalizedBranch, reason, conditions);
}
