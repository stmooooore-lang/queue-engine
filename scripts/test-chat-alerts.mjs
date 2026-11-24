/**
 * Test suite for Turso chat_alerts integration in queue-engine executor.mjs.
 *
 * Verifies:
 * 1. initChatAlertsTable creates chat_alerts table with required schema:
 *    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, type TEXT NOT NULL,
 *    task TEXT NOT NULL, from_provider TEXT, to_provider TEXT, error TEXT, details TEXT.
 * 2. writeChatAlert correctly inserts alert records for types: escalation, failure, fallback.
 * 3. writeChatAlert correctly formats alert JSON object with fields:
 *    ts, type, task, from, to, error, details.
 * 4. writeChatAlert redacts sensitive tokens (GCP service account, sk-... keys, master keys)
 *    before writing to database.
 * 5. loadTursoCredentials correctly reads credentials from env or keys.txt.
 * 6. (2026-11-24, founder's brief defect 3) every alert ALSO messages Telegram -
 *    one bot, one recipient, one format - and a caller may opt out (telegram:false)
 *    when it sends its own richer message, so one event is one message.
 */

import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import {
  writeChatAlert,
  initChatAlertsTable,
  loadTursoCredentials,
} from "./executor.mjs";

console.log("Starting chat_alerts verification suite...");

// 2026-11-24 (founder's brief, defect 3): writeChatAlert now also messages Telegram
// for every alert. This suite runs offline - and in CI it runs with a REAL token in
// the environment - so the token is neutralised here. The bridge itself is exercised
// below with a stubbed fetch: never the real bot, never the real founder chat.
process.env.TELEGRAM_BOT_TOKEN = "";

// In-memory isolated libSQL test client
const testClient = createClient({ url: "file::memory:" });

// ---------------------------------------------------------------------
// 1. Table schema initialization verification
// ---------------------------------------------------------------------
console.log("Test 1: Verify chat_alerts table creation and schema...");
await initChatAlertsTable(testClient);

const tableInfo = await testClient.execute("PRAGMA table_info(chat_alerts)");
const columns = new Map(tableInfo.rows.map(r => [r.name, r.type]));

assert.ok(columns.has("id"), "Table must have 'id' column");
assert.ok(columns.has("ts"), "Table must have 'ts' column");
assert.ok(columns.has("type"), "Table must have 'type' column");
assert.ok(columns.has("task"), "Table must have 'task' column");
assert.ok(columns.has("from_provider"), "Table must have 'from_provider' column");
assert.ok(columns.has("to_provider"), "Table must have 'to_provider' column");
assert.ok(columns.has("error"), "Table must have 'error' column");
assert.ok(columns.has("details"), "Table must have 'details' column");

console.log("  ✓ Table schema verified with all 8 expected columns.");

// ---------------------------------------------------------------------
// 2. Alert insertion: escalation, failure, fallback
// ---------------------------------------------------------------------
console.log("Test 2: Verify writeChatAlert for escalation, failure, and fallback...");

// Escalation alert
const escRes = await writeChatAlert({
  ts: "2026-09-18T10:00:00.000Z",
  type: "escalation",
  task: "TASK-ESCALATE-1",
  from: "nvidia",
  to: "google",
  error: "Loop detected on nvidia",
  details: "Repeated context re-read across multiple reasoning turns",
}, testClient);

assert.equal(escRes.success, true, "Escalation alert write must succeed");
assert.equal(escRes.alert.type, "escalation");
assert.equal(escRes.alert.task, "TASK-ESCALATE-1");
assert.equal(escRes.alert.from, "nvidia");
assert.equal(escRes.alert.to, "google");

// Fallback alert
const fbRes = await writeChatAlert({
  ts: "2026-09-18T10:05:00.000Z",
  type: "fallback",
  task: "TASK-FALLBACK-1",
  from: "google",
  to: "vertex",
  error: "429: RESOURCE_EXHAUSTED: quota exceeded",
  details: "Switched from Google to Vertex fallback pair due to quota limit",
}, testClient);

assert.equal(fbRes.success, true, "Fallback alert write must succeed");
assert.equal(fbRes.alert.type, "fallback");
assert.equal(fbRes.alert.task, "TASK-FALLBACK-1");
assert.equal(fbRes.alert.from, "google");
assert.equal(fbRes.alert.to, "vertex");

// Failure alert
const failRes = await writeChatAlert({
  ts: "2026-09-18T10:10:00.000Z",
  type: "failure",
  task: "TASK-FAIL-1",
  from: "mistral",
  to: null,
  error: "Exit code 1: command not found",
  details: "Task failed after exhausting retries",
}, testClient);

assert.equal(failRes.success, true, "Failure alert write must succeed");
assert.equal(failRes.alert.type, "failure");
assert.equal(failRes.alert.task, "TASK-FAIL-1");
assert.equal(failRes.alert.from, "mistral");
assert.equal(failRes.alert.to, null);

// Verify rows in DB
const rowsRes = await testClient.execute("SELECT * FROM chat_alerts ORDER BY id ASC");
assert.equal(rowsRes.rows.length, 3, "There should be exactly 3 alert rows");

const [row1, row2, row3] = rowsRes.rows;
assert.equal(row1.type, "escalation");
assert.equal(row1.task, "TASK-ESCALATE-1");
assert.equal(row1.from_provider, "nvidia");
assert.equal(row1.to_provider, "google");

assert.equal(row2.type, "fallback");
assert.equal(row2.task, "TASK-FALLBACK-1");
assert.equal(row2.from_provider, "google");
assert.equal(row2.to_provider, "vertex");

assert.equal(row3.type, "failure");
assert.equal(row3.task, "TASK-FAIL-1");
assert.equal(row3.from_provider, "mistral");
assert.equal(row3.to_provider, null);

console.log("  ✓ Alert insertion for escalation, failure, and fallback verified in DB.");

// ---------------------------------------------------------------------
// 3. Secret redaction verification
// ---------------------------------------------------------------------
console.log("Test 3: Verify secret redaction in chat_alerts...");

await writeChatAlert({
  type: "failure",
  task: "TASK-SECRET-TEST",
  from: "groq",
  to: null,
  error: "Failed with key sk-12345678901234567890abcdef",
  details: 'Error trace with {"type": "service_account", "private_key": "-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC...\n-----END PRIVATE KEY-----\n"} leaked',
}, testClient);

const secretRow = (await testClient.execute("SELECT * FROM chat_alerts WHERE task = 'TASK-SECRET-TEST'")).rows[0];
assert.ok(!secretRow.error.includes("sk-12345678901234567890abcdef"), "Error field must be redacted");
assert.ok(secretRow.error.includes("[REDACTED: sk-... key]"), "Error field must contain redaction marker");
assert.ok(!secretRow.details.includes("BEGIN PRIVATE KEY"), "Details field must not contain raw private key");
assert.ok(secretRow.details.includes("[REDACTED: GCP service-account JSON key]"), "Details field must contain GCP redaction marker");

console.log("  ✓ Secret redaction verified.");

// ---------------------------------------------------------------------
// 4. loadTursoCredentials verification
// ---------------------------------------------------------------------
console.log("Test 4: Verify loadTursoCredentials...");
const creds = loadTursoCredentials();
assert.ok(creds.url, "URL must be populated (either from env, keys.txt, or memory)");
console.log("  ✓ loadTursoCredentials returned URL:", creds.url.startsWith("libsql://") ? "libsql URL (remote)" : creds.url);

// ---------------------------------------------------------------------
// 5. Telegram escalation bridge (2026-11-24, founder's brief defect 3)
// ---------------------------------------------------------------------
console.log("Test 5: Verify every alert reaches Telegram, and opt-out works...");

const realFetch = globalThis.fetch;
let sent = null;
globalThis.fetch = async (url, init) => {
  sent = { url: String(url), body: JSON.parse(init.body) };
  return { ok: true, json: async () => ({ ok: true }) };
};

// token present -> the alert must leave the machine
process.env.TELEGRAM_BOT_TOKEN = "stub-token-not-a-real-secret";
await writeChatAlert({
  ts: "2026-11-24T00:00:00.000Z",
  type: "failure",
  task: "TASK-TG-TEST",
  from: "groq",
  to: null,
  error: "provider chain exhausted after every fallback",
  details: `Task TASK-TG-TEST died on the harness side.\nSecond cause line.\nThird cause line.`,
}, testClient);

assert.ok(sent, "an alert must be sent to Telegram, not only written to Turso");
assert.ok(sent.url.includes("api.telegram.org/botstub-token-not-a-real-secret/sendMessage"),
  `telegram send must go to the api, got ${sent.url}`);
assert.equal(sent.body.chat_id, "1568126", "default recipient is the founder chat (same one queue.sh notifies)");
assert.ok(sent.body.text.includes("failure"), "the message must name the alert type");
assert.ok(sent.body.text.includes("TASK-TG-TEST"), "the message must name the task");
assert.ok(sent.body.text.includes("provider chain exhausted"), "the message must carry the cause's first line");
assert.ok(sent.body.text.includes("Third cause line"), "details are summarised, not silently dropped");
assert.ok(sent.body.text.length < 4000, `a telegram message stays under the 4096 cap, got ${sent.body.text.length}`);

// explicit recipient is honoured (the workflow's TELEGRAM_ADMIN_CHAT_ID path)
sent = null;
await writeChatAlert({
  type: "rate_limit_pause",
  task: "TASK-TG-2",
  chatId: "5550001",
  error: "all providers are at capacity",
}, testClient);
assert.ok(sent && sent.body.chat_id === "5550001", `an explicit chatId must win, got ${sent?.body?.chat_id}`);

// opt-out: a caller that sends its own richer message must not double-notify
sent = null;
await writeChatAlert({
  type: "auto_lower",
  task: "TASK-TG-3",
  error: "Escalation #2 recorded",
  telegram: false,
}, testClient);
assert.ok(sent === null, "telegram:false must suppress the generic escalation exactly");

// no token -> silent no-op, never a crash (the local-free invariant too)
process.env.TELEGRAM_BOT_TOKEN = "";
sent = null;
await writeChatAlert({ type: "failure", task: "TASK-TG-4", error: "no token configured" }, testClient);
assert.ok(sent === null, "without a token the bridge is a no-op");

globalThis.fetch = realFetch;
console.log("  ✓ Every alert reaches Telegram with the task, the cause and the 4096 cap; telegram:false opts out.");

console.log("\nALL TESTS PASSED: chat_alerts table and writeChatAlert functionality verified successfully.");
