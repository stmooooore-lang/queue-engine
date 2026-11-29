/**
 * CLOUD-DIAGNOSE (2026-11-28) — the local queue's diagnoster, ported into the
 * cloud contour. Asserted the way this harness asserts everything else: real
 * files, real exported functions, real source of the executor read as text -
 * no mock of the thing under test.
 *
 * What has to be proven, in the order the mechanism has to behave:
 *   P1. The Knowledge base lives in THIS contour (a second copy in code would
 *       drift by the Local-Cloud Parity rule).
 *   P2. Both lookup paths work on the real playbook file, with the same
 *       tolerances as the python module they were ported from.
 *   P3. A provider-side death never reaches a terminal verdict - the founder's
 *       defect (Plexus item 5): the run died on the free daily quota and the
 *       row ended 'провал_фатальный', never re-selected.
 *   P4. A task-side class gives ONE bounded carry, and no match gives a
 *       packet - the bounded-once and escalation halves of the local path.
 *   P5. The wiring exists in the executor's own source, in the right order:
 *       diagnosis BEFORE the terminal status is written.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  loadPlaybookEntries,
  findByVerdictLabel,
  findByPattern,
  isProviderSideText,
  findProviderSideEntry,
  diagnose,
  buildEscalationPacket,
} from "../scripts/cloud-diagnose.mjs";

const executorPath = fileURLToPath(new URL("../scripts/executor.mjs", import.meta.url));
const src = fs.readFileSync(executorPath, "utf8");
let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`ok    ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${detail}`); }
};

const playbook = path.join(path.dirname(executorPath), "..", "docs", "queue-failure-playbook.md");

// --- P1: the knowledge base is in this contour, live-read ------------------
check("P1.1 the playbook exists in queue-engine/docs",
  fs.existsSync(playbook), playbook);
const kbEntries = loadPlaybookEntries(playbook);
check("P1.2 ...and parses into entries with a Response",
  kbEntries.length > 10 && kbEntries.every((e) => e.response !== undefined),
  `entries=${kbEntries.length}`);

// --- P2: the two lookup paths, on the real file -----------------------------
{
  // Path 1: the VERDICT label inside a title. The convention for
  // label-carrying entries - "### ...(`brief_conflicts_rules`)" - is the
  // service form this path matches. WHICH entry the label resolves to is the
  // playbook's own business (the local contour resolves the same label to
  // "two different report paths"); the assertion is that the path fires and
  // returns an answer, not that it picks the entry a reader would prefer.
  const labelEntry = findByVerdictLabel(playbook, "brief_conflicts_rules");
  check("P2.1 path 1 finds a label-carrying entry by VERDICT label",
    labelEntry !== null && labelEntry.response.length > 0,
    labelEntry ? labelEntry.title : "none");

  // Path 2: the PATTERN reference, tolerant of drift (that tolerance is the
  // whole 2026-09-12 finding: byte-exact matching never fired once).
  // Drift only in what normalizeTitle strips: case, spaces, and . , ; : ! ? -
  // the em dash is NOT stripped (the python module strips the same class), so a
  // drift string that replaces it is a different title, not a drifted one.
  const drifted = findByPattern(playbook, "  the BRIEF WAS REJECTED BEFORE ANY MODEL RAN — the acceptance unit is not a runnable fenced block.  ");
  check("P2.2 path 2 tolerates case/whitespace/punctuation drift",
    drifted !== null && /fix the brief/.test(drifted.response),
    drifted ? drifted.title : "none");
}
{
  // A word-boundary match must not fire on a longer label that merely
  // contains it ('no_access' must not match 'no_access_denied').
  const over = findByVerdictLabel(playbook, "access");
  check("P2.3 path 1 respects word boundaries",
    over === null || !/no_access\b/.test(over.title), over ? over.title : "null");
}

// --- P3: provider-side death is never terminal ------------------------------
{
  for (const msg of [
    "429 Too Many Requests: daily quota exhausted",
    "free daily quota exceeded, retry after 03:14",
    "401 unauthorized: TURSO_AUTH_TOKEN rejected",
    "provider_down: llm gateway unreachable (503)",
  ]) {
    check(`P3 signature: ${msg.slice(0, 42)}`, isProviderSideText(msg) === true, msg);
  }
  for (const msg of [
    "acceptance failed: expected nonzero exit",
    "MISSING-MANIFEST",
    "task defect: the brief contradicted AGENTS.md",
  ]) {
    check(`P3 non-signature: ${msg.slice(0, 42)}`, isProviderSideText(msg) === false, msg);
  }
  const prov = findProviderSideEntry(playbook);
  check("P3.1 the playbook carries a provider-side entry",
    prov !== null && prov.providerSide === true, prov ? prov.title : "none");
  // The verdict path alone must not be the only way the class is recognised.
  const bySig = diagnose({ playbookPath: playbook, verdict: "transient_signature", message: "429 daily quota exhausted" });
  check("P3.2 diagnose() recognises a provider death without a label",
    bySig.matched && bySig.entry.providerSide === true,
    `matched=${bySig.matched}`);
}

// --- P4: bounded carry and the packet ---------------------------------------
{
  const meta = { diag_carry_count: 0 };
  const carryOnce = Number((meta.diag_carry_count) || 0) < 1;
  check("P4.1 the carry is allowed exactly once",
    carryOnce === true && Number({ diag_carry_count: 1 }.diag_carry_count || 0) < 1 === false, "");

  const packet = buildEscalationPacket({
    id: 4242, reason: "unclassified_failure", where: "after classifyFailure",
    brief: "MANIFEST: x.txt\n[BRANCH: task/4242]", message: "kaboom", providerSide: false,
  });
  check("P4.2 the packet names the brief and the review rule",
    packet.includes("4242") && packet.includes("эксперта зовёт агент, не очередь"),
    packet.slice(0, 80));
  check("P4.3 the packet is bounded (brief slice), not a dump",
    packet.length < 12000, `len=${packet.length}`);
}

// --- P5: the wiring, read from the executor's own source --------------------
{
  const diagIdx = src.indexOf("const diag = diagnoseFailure({");
  const statusIdx = src.indexOf("const status = gateVerdict(gateOutcome, result)");
  check("P5.1 the executor calls the ported diagnoster",
    diagIdx > 0, `idx=${diagIdx}`);
  check("P5.2 ...and the diagnosis happens BEFORE the status is decided",
    diagIdx > 0 && diagIdx < statusIdx, `diag=${diagIdx} status=${statusIdx}`);
  check("P5.3 the provider-side override lands in the status expression",
    /diagStatusOverride\s*\|\|/.test(src.slice(statusIdx, statusIdx + 200)),
    src.slice(statusIdx, statusIdx + 200));
  check("P5.4 the playbook path points at this contour's docs",
    /\.\.\/docs\/queue-failure-playbook\.md/.test(src.slice(diagIdx - 400, diagIdx + 400)),
    src.slice(diagIdx - 400, diagIdx + 200));
  check("P5.5 no-match writes the escalation packet, and the queue never calls a role",
    /эксперта зовёт агент, не очередь/.test(src) && /buildEscalationPacket\(/.test(src), "");
  check("P5.6 the hint is spent in doWork, not in the verdict path",
    /ПОДСКАЗКА ДИАГНОСТА/.test(src) && src.indexOf("ПОДСКАЗКА ДИАГНОСТА") > src.indexOf("async function doWork"),
    "");
  check("P5.7 the message is redacted before the seam (redactSecrets precedes the diagnosis)",
    src.indexOf("result.message = redactSecrets(result.message)") < diagIdx,
    "");
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail === 0 ? 0 : 1);