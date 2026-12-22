/**
 * GET /api/live-status: live GitHub state for the Morning Report page.
 * Reads PR #1 on comzzy/gitlab, the latest commit on comzzy/brief-keeper main,
 * and runs/shift.jsonl on comzzy/brief-keeper main. Optional SonarQube Cloud
 * quality gate when SONAR_PROJECT_KEY is configured. Falls back honestly when
 * GitHub rate-limits the server.
 */
import { githubFetch, sendJson, sendError } from "./_lib/http.mjs";

const TARGET_REPO = "comzzy/gitlab";
const PROJECT_REPO = "comzzy/brief-keeper";

async function readPullRequest() {
  const result = await githubFetch("https://api.github.com/repos/" + TARGET_REPO + "/pulls/1");
  if (result.rateLimited) return { rateLimited: true };
  if (!result.ok || !result.json) return { error: "GitHub returned HTTP " + result.status + " for PR #1" };
  const pr = result.json;
  return {
    data: {
      repo: TARGET_REPO,
      number: pr.number,
      state: pr.state,
      title: pr.title,
      html_url: pr.html_url,
      merged: pr.merged === true,
      draft: pr.draft === true,
      changed_files: pr.changed_files ?? null,
      additions: pr.additions ?? null,
      deletions: pr.deletions ?? null,
      headBranch: pr.head?.ref ?? null,
      baseBranch: pr.base?.ref ?? null,
      created_at: pr.created_at,
      updated_at: pr.updated_at,
    },
  };
}

async function readLatestCommit() {
  const result = await githubFetch("https://api.github.com/repos/" + PROJECT_REPO + "/commits/main");
  if (result.rateLimited) return { rateLimited: true };
  if (!result.ok || !result.json) return { error: "GitHub returned HTTP " + result.status + " for the latest commit" };
  const c = result.json;
  return {
    data: {
      repo: PROJECT_REPO,
      branch: "main",
      sha: c.sha,
      shortSha: typeof c.sha === "string" ? c.sha.slice(0, 7) : null,
      message: typeof c.commit?.message === "string" ? c.commit.message.split("\n")[0] : null,
      date: c.commit?.committer?.date ?? c.commit?.author?.date ?? null,
      html_url: c.html_url,
    },
  };
}

async function readShiftLog() {
  const url = "https://raw.githubusercontent.com/" + PROJECT_REPO + "/main/runs/shift.jsonl";
  const result = await githubFetch(url, { raw: true });
  if (result.rateLimited) return { rateLimited: true };
  if (result.status === 404) {
    return {
      data: {
        path: "runs/shift.jsonl",
        present: false,
        lineCount: 0,
        lastTimestamp: null,
        note: "runs/shift.jsonl is not committed on comzzy/brief-keeper main (runs/ is git-ignored), so there is no published shift log to count yet.",
      },
    };
  }
  if (!result.ok) return { error: "GitHub returned HTTP " + result.status + " for runs/shift.jsonl" };
  const lines = result.text.split(/\r?\n/).filter((line) => line.trim() !== "");
  let lastTimestamp = null;
  for (let i = lines.length - 1; i >= 0 && lastTimestamp === null; i -= 1) {
    try {
      lastTimestamp = JSON.parse(lines[i]).timestamp ?? null;
    } catch {
      // Skip malformed lines when looking for the last timestamp.
    }
  }
  return { data: { path: "runs/shift.jsonl", present: true, lineCount: lines.length, lastTimestamp, note: null } };
}


const SHIFT_REPORT_PATH = "web/public/data/shift-report.json";
const MORNING_REPORT_PATH = "reports/morning-report.md";

async function readShiftReport() {
  const result = await githubFetch("https://raw.githubusercontent.com/" + PROJECT_REPO + "/main/" + SHIFT_REPORT_PATH, { raw: true });
  if (result.rateLimited) return { rateLimited: true };
  if (!result.ok) return { error: "GitHub returned HTTP " + result.status + " for " + SHIFT_REPORT_PATH };
  try {
    const report = JSON.parse(result.text);
    return { data: { path: SHIFT_REPORT_PATH, url: "https://github.com/" + PROJECT_REPO + "/blob/main/" + SHIFT_REPORT_PATH, bytes: result.text.length, report } };
  } catch {
    return { error: SHIFT_REPORT_PATH + " on main is not valid JSON" };
  }
}

async function readMorningReport() {
  const result = await githubFetch("https://raw.githubusercontent.com/" + PROJECT_REPO + "/main/" + MORNING_REPORT_PATH, { raw: true });
  if (result.rateLimited) return { rateLimited: true };
  if (!result.ok) return { error: "GitHub returned HTTP " + result.status + " for " + MORNING_REPORT_PATH };
  const generated = /^Generated:\s*(\S+)/m.exec(result.text);
  return {
    data: {
      path: MORNING_REPORT_PATH,
      url: "https://github.com/" + PROJECT_REPO + "/blob/main/" + MORNING_REPORT_PATH,
      rawUrl: "https://raw.githubusercontent.com/" + PROJECT_REPO + "/main/" + MORNING_REPORT_PATH,
      generatedAt: generated ? generated[1] : null,
      bytes: result.text.length,
      lines: result.text.split(/\r?\n/).length,
      markdown: result.text,
    },
  };
}

async function readSonar() {
  const projectKey = process.env.SONAR_PROJECT_KEY;
  if (!projectKey) {
    return { status: "not_configured", note: "SONAR_PROJECT_KEY is not set on the server, so the live quality gate is not queried." };
  }
  const params = new URLSearchParams({ projectKey });
  if (process.env.SONAR_ORGANIZATION) params.set("organization", process.env.SONAR_ORGANIZATION);
  try {
    const headers = { "User-Agent": "brief-keeper" };
    if (process.env.SONAR_TOKEN) {
      headers.Authorization = "Basic " + Buffer.from(process.env.SONAR_TOKEN + ":").toString("base64");
    }
    const response = await fetch("https://sonarcloud.io/api/qualitygates/project_status?" + params.toString(), {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      return { status: "unavailable", projectKey, note: "SonarQube Cloud returned HTTP " + response.status + "." };
    }
    const body = await response.json();
    const projectStatus = body?.projectStatus ?? {};
    const result = {
      status: projectStatus.status ?? "unknown",
      projectKey,
      url: "https://sonarcloud.io/project/overview?id=" + encodeURIComponent(projectKey),
      conditions: Array.isArray(projectStatus.conditions)
        ? projectStatus.conditions.map((c) => ({ metric: c.metricKey, status: c.status, comparator: c.comparator, errorThreshold: c.errorThreshold, actualValue: c.actualValue }))
        : [],
      metrics: null,
    };
    try {
      const metricsParams = new URLSearchParams({
        component: projectKey,
        metricKeys: "alert_status,bugs,vulnerabilities,security_hotspots,code_smells,coverage,duplicated_lines_density,ncloc,reliability_rating,security_rating,sqale_rating",
      });
      const metricsResponse = await fetch("https://sonarcloud.io/api/measures/component?" + metricsParams.toString(), {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (metricsResponse.ok) {
        const metricsBody = await metricsResponse.json();
        const measures = metricsBody?.component?.measures;
        if (Array.isArray(measures)) {
          result.metrics = Object.fromEntries(measures.map((m) => [m.metric, m.value ?? m.periods?.[0]?.value ?? null]));
        }
      }
    } catch {
      // Metrics are supplementary; the quality gate status is still returned.
    }
    return result;
  } catch {
    return { status: "unavailable", projectKey, note: "Could not reach SonarQube Cloud." };
  }
}

export default async function handler(req, res) {
  try {
    const [pr, commit, shift, sonar, shiftReport, morningReport] = await Promise.all([
      readPullRequest().catch((e) => ({ error: e.message })),
      readLatestCommit().catch((e) => ({ error: e.message })),
      readShiftLog().catch((e) => ({ error: e.message })),
      readSonar(),
      readShiftReport().catch((e) => ({ error: e.message })),
      readMorningReport().catch((e) => ({ error: e.message })),
    ]);
    const parts = [pr, commit, shift, shiftReport, morningReport];
    const rateLimited = parts.some((p) => p.rateLimited);
    const problems = parts.filter((p) => p.error).map((p) => p.error);
    const degraded = rateLimited || problems.length > 0;
    sendJson(res, 200, {
      ok: true,
      fetchedAt: new Date().toISOString(),
      source: degraded ? "github-api-fallback" : "live-github-api",
      fallback: degraded,
      fallbackReason: rateLimited
        ? "GitHub's public API rate limit was reached; some live fields are unavailable."
        : problems.length > 0
          ? problems.join("; ")
          : null,
      pullRequest: pr.data ?? null,
      latestCommit: commit.data ?? null,
      shiftLog: shift.data ?? null,
      shiftReport: shiftReport.data ?? null,
      morningReport: morningReport.data ?? null,
      sonar,
    });
  } catch (error) {
    sendError(res, error);
  }
}
