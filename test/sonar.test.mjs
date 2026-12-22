import test from "node:test";
import assert from "node:assert/strict";
import { checkSonarQualityGate } from "../src/sonar.mjs";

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
