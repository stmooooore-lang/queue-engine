// CLOUD-DIAGNOSE (2026-11-28) — the local queue's diagnoster, ported one-to-one.
//
// Source of the mechanism: the local contour's queue-diagnose.py
// (_load_playbook_entries, get_pattern_response) and the VERDICT-label lookup
// block in queue.sh's block_task() (the bounded-once retry-with-hint path).
// This is a port, not a re-invention: the same two independent lookup paths,
// the same tolerance rules, the same bounded-once carry. What differs is only
// the language and the carry medium (Turso metadata instead of a marker file).
//
// TWO INDEPENDENT PATHS (never one combined matcher):
//   1. VERDICT label: a short label from a closed list (e.g. brief_conflicts_rules,
//      no_access), matched against a playbook entry's TITLE. Word-boundary match,
//      then the exact service form ('label') as fallback - mirrors the shell
//      grep in queue.sh.
//   2. PATTERN: a free-text reference to the entry title, normalized
//      (lowercase, collapsed whitespace, stripped trailing punctuation) and
//      compared exact-after-normalization, then substring both ways for
//      entries longer than 15 chars. Mirrors get_pattern_response().
//
// LIVE READ: the playbook is read from disk on every call, never embedded.
// A failure to read is a real, unremarkable state (no classes learned yet),
// not an error - the same contract the python module documents.

import fs from "node:fs";

/** (name, symptom, response) per entry — parsed exactly like the python module. */
export function loadPlaybookEntries(playbookPath) {
  let text;
  try {
    text = fs.readFileSync(playbookPath, "utf8");
  } catch {
    return [];
  }
  // Line-based split, not a lookahead regex: an entry runs from its '### '
  // line to the next '### ' line or to EOF. (A lookahead of the form
  // '(?=\n### |\s*$)' ends the entry at the first blank line - the live
  // failure this replaces: the Symptom parsed and the Response vanished.)
  const lines = text.split(/\r?\n/);
  const out = [];
  let cur = null;
  const fieldText = (bodyLines, field) => {
    const start = bodyLines.findIndex((l) => new RegExp(`^\\*\\*${field}\\*\\*:\\s*`).test(l));
    if (start < 0) return "";
    const collected = [];
    for (let i = start + 1; i < bodyLines.length; i++) {
      if (/^\*\*[A-Za-z]/.test(bodyLines[i])) break; // next field line ends this one
      collected.push(bodyLines[i]);
    }
    return (bodyLines[start] + " " + collected.join(" ")).split(/\s+/).filter(Boolean).join(" ").trim();
  };
  for (const line of lines) {
    if (line.startsWith("### ")) {
      if (cur) out.push(cur);
      cur = { title: line.slice(4).trim(), body: [] };
    } else if (cur) {
      cur.body.push(line);
    }
  }
  if (cur) out.push(cur);
  const collapse = (s) => (s ? s.split(/\s+/).filter(Boolean).join(" ") : "");
  return out.map((e) => ({
    title: e.title,
    symptom: collapse(fieldText(e.body, "Symptom").replace(/^\*\*Symptom\*\*:\s*/, "")).slice(0, 400),
    response: collapse(fieldText(e.body, "Response").replace(/^\*\*Response\*\*:\s*/, "")).slice(0, 600),
    // New field, read only by this port: a provider-side class must never be
    // terminal for the task (quota / auth / outage are not the task's defect).
    providerSide: /^(yes|true|да)$/i.test(fieldText(e.body, "Provider side").replace(/^\*\*Provider side\*\*:\s*/, "").trim()),
  }));
}

/** Lowercase, collapse whitespace, strip trailing punctuation. */
export function normalizeTitle(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/[\s.,;:!?]+/g, " ")
    .trim();
}

/** Path 1: the VERDICT label, word-boundary, with the service-form fallback. */
export function findByVerdictLabel(playbookPath, label) {
  const norm = String(label || "").trim().toLowerCase();
  if (!norm) return null;
  const entries = loadPlaybookEntries(playbookPath);
  const word = new RegExp(`\\b${norm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  for (const e of entries) if (word.test(e.title) && e.response) return e;
  for (const e of entries) if (e.title.includes(`('${norm}')`) && e.response) return e;
  return null;
}

/** Path 2: the PATTERN reference, exact after normalization, then substring. */
export function findByPattern(playbookPath, patternName) {
  const target = normalizeTitle(patternName);
  if (!target) return null;
  const entries = loadPlaybookEntries(playbookPath);
  for (const e of entries) if (e.response && normalizeTitle(e.title) === target) return e;
  for (const e of entries) {
    const n = normalizeTitle(e.title);
    if (e.response && target.length > 15 && n.length > 15 && (target.includes(n) || n.includes(target))) return e;
  }
  return null;
}

/**
 * The single entry point the executor calls on a failure.
 *
 * verdict   - the reason classifyFailure() produced (e.g. 'brief_conflicts_rules',
 *             'provider_down', 'unclassified_failure'); it is tried as path 1.
 * pattern   - a free-text reference the model produced (path 2).
 * message   - the raw result message; searched as a loose text reference too.
 *
 * Returns { matched, source, entry } — source is 'verdict' | 'pattern' | 'none'.
 * No match is a normal outcome, not an error: the caller escalates.
 */
export function diagnose({ playbookPath, verdict = "", pattern = "", message = "" }) {
  // Provider death is decided by the SIGNATURE, never by the playbook: the KB
  // entry only supplies the wording, and no absence of an entry makes a
  // provider death terminal for the task (Plexus defect 5, 2026-11-27).
  const providerSide = isProviderSideText(message);
  if (!playbookPath) return { matched: false, source: "none", entry: null, providerSide };
  let entry = null;
  try {
    entry = findByVerdictLabel(playbookPath, verdict);
    if (entry) return { matched: true, source: "verdict", entry, providerSide };
    entry = findByPattern(playbookPath, pattern);
    if (entry) return { matched: true, source: "pattern", entry, providerSide };
    // A loose text reference: the model's own words naming the class.
    entry = findByPattern(playbookPath, message);
    if (entry) return { matched: true, source: "pattern", entry, providerSide };
    // Provider death with no label matched: the class is still recognised, and
    // its answer comes from the KB's provider-side entry if one exists.
    if (providerSide) {
      const prov = findProviderSideEntry(playbookPath);
      if (prov) return { matched: true, source: "signature", entry: prov, providerSide: true };
    }
  } catch {
    // A broken playbook file must not kill the run; it only loses the hint -
    // the provider-side signature still holds, because it does not read the KB.
    return { matched: false, source: "none", entry: null, providerSide };
  }
  return { matched: false, source: "none", entry: null, providerSide };
}

/**
 * The founder's requirement 2026-11-29, mirrored from the local diagnoser:
 * if there is NO suitable class for the expert's instruction, the diagnoser
 * CREATES the class and writes the instruction into it, in its own flow. The
 * instruction is never invented here: it comes from the expert role's answer
 * for THIS task (`<brief-stem>.expert.md` next to the brief, or
 * `docs/decisions.d/<id>-expert.md`). No expert answer -> escalation to the
 * founder, exactly as before. The entry's TITLE is the label, so the next run
 * of that class finds it by exact match (normalizeTitle's exact match is the
 * first lookup path in both contours).
 *
 * Returns { created, label, entryPath } — created=false when there is nothing
 * to write (no expert answer) or the write failed; a failed write never fails
 * the run, it only loses the lesson.
 */
export function teachNewClass({ briefPath, label, response, symptom = "", likely = "", playbookPath }) {
  let instruction = String(response || "");
  if (!briefPath) return { created: false, label, entryPath: null, reason: "no brief path" };
  const instructionFromExpert = (() => {
    if (instruction) return instruction;
    const base = briefPath.replace(/\.[^./]+$/, "");
    const id = base.split("/").pop();
    const candidates = [base + ".expert.md", null];
    for (const dir of ["docs/decisions.d", "docs/decisions.d/" + id]) candidates.push(dir + "/" + id + "-expert.md");
    for (const cand of candidates) {
      if (!cand) continue;
      try {
        const text = fs.readFileSync(cand, "utf8");
        const m = text.match(/^\s*(?:\*\*)?(?:Instruction|Response)(?:\*\*)?\s*:\s*(.+)$/im);
        if (m && m[1].trim()) return m[1].trim();
      } catch { /* next candidate */ }
    }
    return "";
  })();
  if (!instructionFromExpert) return { created: false, label, entryPath: null, reason: "no expert instruction" };
  const safeLabel = String(label || "").trim();
  if (!safeLabel) return { created: false, label, entryPath: null, reason: "no label" };
  const date = new Date().toISOString().slice(0, 10);
  const entry = [
    `### ${safeLabel}`, "",
    `**Symptom**: ${symptom || safeLabel}`, "",
    `**Likely cause**: ${likely || "taught by the expert's answer for this task"}`, "",
    `**Response**: ${instructionFromExpert}`, "",
    `**First seen**: ${date}`, "",
  ].join("\n");
  try {
    fs.appendFileSync(playbookPath, "\n" + entry + "\n");
  } catch (e) {
    return { created: false, label: safeLabel, entryPath: playbookPath, reason: String(e && e.message || e) };
  }
  return { created: true, label: safeLabel, entryPath: playbookPath };
}

/**
 * The founder's requirement 2026-11-29 (VERDICTS auto-learn): a class the
 * diagnoser creates must be selectable BY ITS VERDICT LABEL as well, not only
 * by PATTERN — the flow reads the verdict first, so a taught class the verdict
 * list cannot name is invisible to the very path that created it. Append-only
 * file, and a run that cannot write it degrades to PATTERN-only instead of
 * failing (same degradation rule as the playbook write).
 */
export function learnVerdictLabel(verdictsPath, label) {
  const l = String(label || "").trim();
  if (!l) return false;
  try {
    let have = "";
    try { have = fs.readFileSync(verdictsPath, "utf8"); } catch { /* first lesson */ }
    if (!have.split("\n").includes(l)) fs.appendFileSync(verdictsPath, l + "\n");
    return true;
  } catch { return false; }
}

/**
 * Is this text a provider-side death? The signature decides, not the playbook:
 * quota / auth / outage are the provider's state, never the task's defect
 * (founder's defect report 2026-11-27, Plexus item 5). Deliberately a class on
 * its own - `classifyFailure()`'s reason is a CATEGORY, not this label, so the
 * seam needs the signature to recognise the class it must not bury.
 */
export function isProviderSideText(message) {
  const m = String(message || "");
  return /(429|rate[_ ]?limit|daily[_ ]?quota|quota|unauthori[sz]ed|401\b|outage|provider[_ ]?down|service unavailable|503\b|econnreset|etimedout| insufficient_quota)/i.test(m);
}

/** The playbook entry that describes the provider-side class, if the KB has one. */
export function findProviderSideEntry(playbookPath) {
  for (const e of loadPlaybookEntries(playbookPath)) if (e.providerSide) return e;
  return null;
}

/**
 * The escalation packet's shape — the same file the local contour writes
 * (docs/decisions.d/<ID>-escalation-packet.md) so a packet is readable by the
 * same eye in both contours. The expert's "Случай 2" reads exactly this.
 */
export function buildEscalationPacket({ id, reason, where, brief, message, providerSide }) {
  return [
    `# Escalation packet: ${id}`,
    "",
    `Причина: ${reason || "-"}`,
    `Где встало: ${where || "-"}`,
    providerSide ? "Класс провайдера (квота/авторизация/отказ) — это НЕ терминальный провал задачи." : "",
    "",
    "## Brief",
    "",
    String(brief || "(нет текста брифа)").slice(0, 4000),
    "",
    "## Сообщение исполнителя",
    "",
    String(message || "(пусто)").slice(0, 2000),
    "",
    "REVIEW: пакет эскалации записан - эксперта зовёт агент, не очередь.",
    "",
  ]
    .filter((l) => l !== "")
    .join("\n");
}