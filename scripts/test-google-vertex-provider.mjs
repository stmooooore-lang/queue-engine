/**
 * queue-engine/scripts/test-google-vertex-provider.mjs
 *
 * Chain contract for the cloud executor's provider rotation.
 *
 * This suite was written for the google/vertex pair on 2026-10-07. Vertex was
 * removed from the chain by the founder's decision of 2026-11-18 ("Vertex gives
 * the main spend"). FIX-VERTEX-403-AUTH-e put it back on 2026-11-24 as "a
 * reserve"; the founder's brief of 2026-11-24 reversed that again, in one line:
 * a reserve still spends real money once the free tiers run out, so the
 * requirement is zero, not almost-zero. The old version of this suite asserted
 * the re-enable and had to be re-pointed at the decision - it is now the check
 * that would have caught the re-enable itself.
 *
 * Offline by construction: no Turso, no GitHub, no provider call. It verifies:
 *   1. PROVIDER_ORDER is exactly ["nvidia", "openrouter", "google"] - no vertex
 *      (paid), no groq (key blocked 2026-11-08), google LAST, so nothing paid can
 *      follow an exhausted free tier;
 *   2. PROVIDER_CONFIG declares no vertex entry (removed 2026-11-18) and every
 *      chain element has a config, i.e. the order and the configs agree;
 *   3. .github/workflows/executor.yml carries no vertex provider block, no
 *      vertex auth step and no VERTEX_* env - the workflow half of the same
 *      decision, and its settings heredoc is quoted so no comment can be
 *      executed as a shell command (run 39037912727);
 *   4. resolveVertexBaseURL() still resolves a synthetic vertex-style baseURL
 *      with env substitution: the helper is kept for history, covered here, and
 *      unreachable from the chain;
 *   5. secret protection is unchanged: a Google OAuth2 access token (ya29....)
 *      is still redacted out of task output.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Offline in-memory environment BEFORE executor.mjs is imported.
process.env.TURSO_DATABASE_URL = "file::memory:";
process.env.TURSO_AUTH_TOKEN = "offline-mock-token";
process.env.WORKDIR = process.cwd();

const executor = await import("./executor.mjs");
const {
  PROVIDER_ORDER,
  PROVIDER_CONFIG,
  resolveVertexBaseURL,
  redactSecrets,
} = executor;

console.log("===================================================================");
console.log("Running cloud provider-chain contract suite in executor.mjs");
console.log("===================================================================");

// -------------------------------------------------------------------------
// 1. The chain itself: free providers only, nothing paid at the tail
// -------------------------------------------------------------------------
console.log("\n[Test 1] The chain is exactly the free providers...");

const EXPECTED_ORDER = ["nvidia", "openrouter", "google"];
assert.deepEqual(
  PROVIDER_ORDER,
  EXPECTED_ORDER,
  `PROVIDER_ORDER must be exactly ${JSON.stringify(EXPECTED_ORDER)} - "a reserve" is not allowed: the founder's decision 2026-11-18 (restated 2026-11-24) is zero paid providers, and a paid fallback still spends`
);

assert.ok(
  !PROVIDER_ORDER.includes("vertex"),
  "PROVIDER_ORDER must NOT include 'vertex': it is the paid provider, and FIX-VERTEX-403-AUTH-e (2026-11-24) restored it as a reserve against the owner's decision"
);
assert.ok(
  !PROVIDER_ORDER.includes("groq"),
  "PROVIDER_ORDER must NOT include 'groq': the key answers 401 on every call since 2026-11-08"
);
assert.equal(
  PROVIDER_ORDER[PROVIDER_ORDER.length - 1],
  "google",
  "The last element of the chain must be a free provider - a paid provider at the tail is exactly what this contract forbids"
);

// -------------------------------------------------------------------------
// 2. Configs agree with the order
// -------------------------------------------------------------------------
console.log("\n[Test 2] PROVIDER_CONFIG agrees with the chain...");

assert.ok(
  PROVIDER_CONFIG.vertex === undefined,
  "PROVIDER_CONFIG must NOT define 'vertex' (removed 2026-11-18); a config resurrected without the chain would re-arm the paid route by a second edit"
);
assert.ok(PROVIDER_CONFIG.google, "PROVIDER_CONFIG.google must be defined");
assert.equal(PROVIDER_CONFIG.google.apiKeyEnv, "GOOGLE_API_KEY", "Google apiKeyEnv must be GOOGLE_API_KEY");
assert.equal(
  PROVIDER_CONFIG.google.baseURL,
  "https://generativelanguage.googleapis.com/v1beta/openai/",
  "Google baseURL must point at the v1beta/openai endpoint"
);
assert.ok(
  Array.isArray(PROVIDER_CONFIG.google.models) && PROVIDER_CONFIG.google.models.length > 0,
  "Google must declare at least one model"
);
for (const provider of PROVIDER_ORDER) {
  assert.ok(PROVIDER_CONFIG[provider], `PROVIDER_CONFIG must define '${provider}' (chain element without a config is a NO_ADAPTER at runtime)`);
}

// -------------------------------------------------------------------------
// 3. The workflow half of the same decision
// -------------------------------------------------------------------------
console.log("\n[Test 3] executor.yml carries no vertex...");

// This suite is run from scripts/ and from the repo root alike, so the workflow
// is located from this file's own path, not from the cwd.
const workflowPath = new URL("../.github/workflows/executor.yml", import.meta.url);
const resolvedWorkflowPath = fileURLToPath(workflowPath);
assert.ok(fs.existsSync(resolvedWorkflowPath), `executor.yml must exist for the workflow half of this check (looked at ${resolvedWorkflowPath})`);
const workflow = fs.readFileSync(resolvedWorkflowPath, "utf8");

assert.ok(!/^\s*vertex:/m.test(workflow), "executor.yml must not declare a 'vertex:' provider block");
assert.ok(!workflow.includes("vertex-auth"), "executor.yml must not have the 'vertex-auth' step");
assert.ok(!workflow.includes("VERTEX_ACCESS_TOKEN"), "executor.yml must not pass a VERTEX_ACCESS_TOKEN env");
assert.ok(!workflow.includes("VERTEX_PROJECT_ID"), "executor.yml must not pass a VERTEX_PROJECT_ID env");
assert.ok(!workflow.includes("VERTEX_LOCATION"), "executor.yml must not pass a VERTEX_LOCATION env");
assert.ok(
  workflow.includes("<< 'SETTINGS'"),
  "The settings heredoc must be quoted: an unquoted one executed a backticked comment word as a shell command (run 39037912727)"
);
for (const provider of EXPECTED_ORDER) {
  assert.ok(workflow.includes(provider), `executor.yml must still configure '${provider}'`);
}

// -------------------------------------------------------------------------
// 4. The helper that outlived the provider
// -------------------------------------------------------------------------
console.log("\n[Test 4] resolveVertexBaseURL still resolves a synthetic config...");

const syntheticCfg = {
  baseURL: "https://aiplatform.googleapis.com/v1/projects/${VERTEX_PROJECT_ID}/locations/${VERTEX_LOCATION:-global}/endpoints/openapi",
};
const savedEnv = { ...process.env };
delete process.env.VERTEX_LOCATION;
delete process.env.VERTEX_PROJECT_ID;
assert.equal(
  resolveVertexBaseURL(syntheticCfg),
  "https://aiplatform.googleapis.com/v1/projects//locations/global/endpoints/openapi",
  "With no env set, location defaults to 'global' and the project stays empty"
);
process.env.VERTEX_LOCATION = "us-central1";
process.env.VERTEX_PROJECT_ID = "my-gcp-prod";
assert.equal(
  resolveVertexBaseURL(syntheticCfg),
  "https://aiplatform.googleapis.com/v1/projects/my-gcp-prod/locations/us-central1/endpoints/openapi",
  "resolveVertexBaseURL must substitute both env vars"
);
assert.equal(
  resolveVertexBaseURL({ baseURL: "https://example.test/v1" }),
  "https://example.test/v1",
  "A config without ${...} must pass through untouched"
);
process.env = savedEnv;

// -------------------------------------------------------------------------
// 5. Secret protection is unchanged by the removal
// -------------------------------------------------------------------------
console.log("\n[Test 5] an OAuth2 token is still redacted out of task output...");

const fakeOAuthToken = `ya29.${"a1B2c3D4e5".repeat(4)}`;
const redacted = redactSecrets(`the run printed ${fakeOAuthToken} into the log`);
assert.ok(
  redacted.includes("[REDACTED: vertex token]"),
  `Vertex OAuth2 token must still be redacted: redactSecrets returned ${JSON.stringify(redacted)}`
);
assert.ok(!redacted.includes(fakeOAuthToken), "the token itself must not survive redaction");

console.log("\n===================================================================");
console.log("Chain contract suite: all assertions passed");
console.log("===================================================================");