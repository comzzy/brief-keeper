import test from "node:test";
import assert from "node:assert/strict";
import { checkSonarQualityGate, fetchOpenSonarIssues } from "../src/sonar.mjs";

test("checkSonarQualityGate honestly reports not_configured when projectKey is missing", async () => {
  const res = await checkSonarQualityGate({});
  assert.equal(res.status, "not_configured");
  assert.equal(res.passed, null);
  assert.match(res.reason, /SONAR_PROJECT_KEY/);
});

test("checkSonarQualityGate parses OK, ERROR, and WARN responses", async () => {
  const okFetch = async (url, init) => {
    assert.match(url, /projectKey=comzzy_brief-keeper/);
    assert.match(url, /branch=main/);
    assert.equal(init.headers.authorization, "Bearer tok123");
    return {
      ok: true,
      status: 200,
      json: async () => ({ projectStatus: { status: "OK", conditions: [] } }),
    };
  };
  const okRes = await checkSonarQualityGate({
    projectKey: "comzzy_brief-keeper",
    branch: "main",
    token: "tok123",
    fetchImpl: okFetch,
  });
  assert.equal(okRes.status, "ok");
  assert.equal(okRes.passed, true);

  const errRes = await checkSonarQualityGate({
    projectKey: "comzzy_brief-keeper",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        projectStatus: {
          status: "ERROR",
          conditions: [{ metricKey: "new_coverage", status: "ERROR", actualValue: "40.0" }],
        },
      }),
    }),
  });
  assert.equal(errRes.status, "error");
  assert.equal(errRes.passed, false);
  assert.equal(errRes.conditions.length, 1);

  const warnRes = await checkSonarQualityGate({
    projectKey: "comzzy_brief-keeper",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ projectStatus: { status: "WARN", conditions: [] } }),
    }),
  });
  assert.equal(warnRes.status, "warn");
  assert.equal(warnRes.passed, true);
});

test("checkSonarQualityGate handles HTTP errors, network failures, and malformed JSON", async () => {
  const httpErr = await checkSonarQualityGate({
    projectKey: "k",
    fetchImpl: async () => ({ ok: false, status: 503, statusText: "Unavailable" }),
  });
  assert.equal(httpErr.status, "error");
  assert.equal(httpErr.passed, false);

  const netErr = await checkSonarQualityGate({
    projectKey: "k",
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(netErr.status, "fetch_error");
  assert.match(netErr.reason, /ECONNREFUSED/);

  const badJson = await checkSonarQualityGate({
    projectKey: "k",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ unexpected: true }) }),
  });
  assert.equal(badJson.status, "error");
  assert.equal(badJson.passed, false);

  const parseErr = await checkSonarQualityGate({
    projectKey: "k",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error("bad json"); } }),
  });
  assert.equal(parseErr.status, "error");

  const invalidResp = await checkSonarQualityGate({
    projectKey: "k",
    fetchImpl: async () => null,
  });
  assert.equal(invalidResp.status, "fetch_error");

  const noFetch = await checkSonarQualityGate({ projectKey: "k", fetchImpl: null });
  assert.equal(noFetch.status, "fetch_error");
});

test("fetchOpenSonarIssues queries unresolved issues and summarizes them", async () => {
  const calls = [];
  const res = await fetchOpenSonarIssues({
    projectKey: " comzzy_brief-keeper ",
    token: "tok123",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          total: 2,
          issues: [
            {
              key: "AX1",
              rule: "javascript:S8786",
              severity: "MAJOR",
              type: "CODE_SMELL",
              component: "comzzy_brief-keeper:src/sonar.mjs",
              line: 20,
              message: "Simplify this regular expression",
              status: "OPEN",
            },
            "not-an-issue",
            { key: "AX2", rule: "Web:S6845", severity: "MINOR", message: "Remove tabindex" },
          ],
        }),
      };
    },
  });
  assert.equal(calls.length, 1);
  const requested = new URL(calls[0].url);
  assert.equal(requested.origin + requested.pathname, "https://sonarcloud.io/api/issues/search");
  assert.equal(requested.searchParams.get("componentKeys"), "comzzy_brief-keeper");
  assert.equal(requested.searchParams.get("resolved"), "false");
  assert.equal(requested.searchParams.get("ps"), "20");
  assert.equal(calls[0].init.headers.authorization, "Bearer tok123");
  assert.equal(res.status, "ok");
  assert.equal(res.total, 2);
  assert.equal(res.issues.length, 2);
  assert.deepEqual(res.issues[0], {
    key: "AX1",
    rule: "javascript:S8786",
    severity: "MAJOR",
    type: "CODE_SMELL",
    component: "comzzy_brief-keeper:src/sonar.mjs",
    line: 20,
    message: "Simplify this regular expression",
    status: "OPEN",
  });
  assert.equal(res.issues[1].line, null);
  assert.equal(res.issues[1].component, null);
});

test("fetchOpenSonarIssues reports zero open issues and honours a custom base URL", async () => {
  const res = await fetchOpenSonarIssues({
    projectKey: "k",
    baseUrl: "https://sonar.example.com///",
    fetchImpl: async (url) => {
      assert.ok(url.startsWith("https://sonar.example.com/api/issues/search?"));
      return { ok: true, status: 200, json: async () => ({ issues: [] }) };
    },
  });
  assert.equal(res.status, "ok");
  assert.equal(res.total, 0);
  assert.deepEqual(res.issues, []);
  assert.equal(res.reason, "SonarQube reports no open issues");
});

test("fetchOpenSonarIssues reports not_configured and failures honestly", async () => {
  const missing = await fetchOpenSonarIssues({});
  assert.equal(missing.status, "not_configured");
  assert.equal(missing.total, null);

  const noFetch = await fetchOpenSonarIssues({ projectKey: "k", fetchImpl: null });
  assert.equal(noFetch.status, "fetch_error");

  const netErr = await fetchOpenSonarIssues({
    projectKey: "k",
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(netErr.status, "fetch_error");
  assert.ok(netErr.reason.includes("ECONNREFUSED"));

  const invalid = await fetchOpenSonarIssues({ projectKey: "k", fetchImpl: async () => null });
  assert.equal(invalid.status, "fetch_error");

  const httpErr = await fetchOpenSonarIssues({
    projectKey: "k",
    fetchImpl: async () => ({ ok: false, status: 401 }),
  });
  assert.equal(httpErr.status, "error");
  assert.equal(httpErr.reason, "SonarQube API returned HTTP 401");

  const parseErr = await fetchOpenSonarIssues({
    projectKey: "k",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("bad json");
      },
    }),
  });
  assert.equal(parseErr.status, "error");

  const malformed = await fetchOpenSonarIssues({
    projectKey: "k",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ total: 3 }) }),
  });
  assert.equal(malformed.status, "error");
  assert.deepEqual(malformed.issues, []);
});
