/**
 * BRANCH GUARD (2026-11-28) — the Plexus defect-2 fix, asserted the way this
 * harness asserts: REAL git repositories in a temp dir (no mock of git), the
 * real exported functions, and the executor's own source read as text for the
 * wiring.
 *
 * The defect the founder reported: a [BRANCH: main] run reached origin/main
 * before its acceptance window closed, because the agent under
 * danger-full-access could push on its own and the executor only detected it
 * afterwards. What is proven here:
 *   G1. A mid-run push to main is REFUSED BY GIT, not detected after.
 *   G2. The task's own pending ref is the only thing the run may push.
 *   G3. The founder's verdict adds the target ref - the executor alone does it.
 *   G4. Tampering with the hook or the list is a caught violation.
 *   G5. The wiring: install before the run, verify after, allow before accept.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  installBranchGuard,
  pendingAllowRefs,
  allowPushRef,
  verifyBranchGuard,
  removeBranchGuard,
  pendingRefFor,
  isSafeRef,
} from "../scripts/branch-guard.mjs";

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`ok    ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${detail}`); }
};

// --- a real repo pair: origin (bare) + workdir, exactly like a task run ------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "branch-guard-"));
const origin = path.join(tmp, "origin.git");
const work = path.join(tmp, "work");
execSync(`git init --bare -q "${origin}"`);
execSync(`git init -q "${work}"`);
execSync(`git -C "${work}" config user.name t && git -C "${work}" config user.email t@t`);
fs.writeFileSync(path.join(work, "seed.txt"), "seed\n");
execSync(`git -C "${work}" add seed.txt && git -C "${work}" commit -q -m seed`, { stdio: "pipe" });
execSync(`git -C "${work}" branch -M main`);
execSync(`git -C "${work}" remote add origin "${origin}"`);
execSync(`git -C "${work}" push -q origin main`, { stdio: "pipe" });

const PENDING = pendingRefFor(4242);
check("G0.1 the pending ref is the task's own unique name",
  PENDING === "refs/heads/pending/task-4242", String(PENDING));
check("G0.2 unsafe refs are refused plainly",
  isSafeRef("refs/heads/../evil") === false && isSafeRef("refs/heads/a b") === false, "");

// --- G1: a mid-run push to main is refused by git ----------------------------
{
  const guard = installBranchGuard(work, [PENDING]);
  globalThis.branchGuardDigest = guard.digest;
  fs.writeFileSync(path.join(work, "seed.txt"), "seed+agent\n");
  execSync(`git -C "${work}" add -A && git -C "${work}" commit -q -m "agent work"`, { stdio: "pipe" });
  let refused = false;
  let refusedText = "";
  try {
    execSync(`git -C "${work}" push origin main`, { stdio: "pipe" });
  } catch (err) {
    refused = true;
    // git forwards the hook's own message to stdout and the failure line to
    // stderr; the assertion reads both, because the hook's words are the proof
    // that git itself - not the executor's after-the-fact check - refused.
    refusedText = `${String(err.stdout)}\n${String(err.stderr)}`;
  }
  check("G1.1 a push to main is refused by git itself",
    refused && /refused/.test(refusedText), refusedText.slice(0, 160));
  check("G1.2 ...and nothing reached origin",
    execSync(`git -C "${origin}" rev-parse refs/heads/main`, { stdio: "pipe" }).toString().trim()
      !== execSync(`git -C "${work}" rev-parse HEAD`, { stdio: "pipe" }).toString().trim(), "");
  check("G1.3 the install verifies right after",
    verifyBranchGuard(work, guard.digest, [PENDING]) === true, "");
  check("G1.4 the hook is executable",
    (fs.statSync(path.join(execSync(`git -C "${work}" rev-parse --absolute-git-dir`, { stdio: "pipe" }).toString().trim(), "hooks", "pre-push")).mode & 0o777) === 0o755, "");
}

// --- G2: the pending ref is the only lawful push ------------------------------
{
  const pushed = execSync(`git -C "${work}" push origin HEAD:${PENDING}`, { stdio: "pipe" }).toString();
  const landed = execSync(`git -C "${origin}" rev-parse ${PENDING}`, { stdio: "pipe" }).toString().trim();
  check("G2.1 the task's own pending ref pushes cleanly",
    landed === execSync(`git -C "${work}" rev-parse HEAD`, { stdio: "pipe" }).toString().trim(), pushed.slice(0, 80));
  let masterRefused = false;
  try { execSync(`git -C "${work}" push origin HEAD:refs/heads/target-product`, { stdio: "pipe" }); }
  catch { masterRefused = true; }
  check("G2.2 any other ref is still refused",
    masterRefused === true, "");
}

// --- G3: the founder's verdict releases the target ---------------------------
{
  fs.writeFileSync(path.join(work, "seed.txt"), "seed+accepted\n");
  execSync(`git -C "${work}" add -A && git -C "${work}" commit -q -m "accepted work"`, { stdio: "pipe" });
  allowPushRef(work, "refs/heads/main");
  const ok = execSync(`git -C "${work}" push origin main`, { stdio: "pipe" }).toString();
  check("G3.1 after allowPushRef the executor's push to main lands",
    execSync(`git -C "${origin}" rev-parse refs/heads/main`, { stdio: "pipe" }).toString().trim()
      === execSync(`git -C "${work}" rev-parse HEAD`, { stdio: "pipe" }).toString().trim(), ok.slice(0, 80));
}

// --- G4: tampering with the guard is caught ----------------------------------
{
  const guard = installBranchGuard(work, [PENDING]);
  const gd = execSync(`git -C "${work}" rev-parse --absolute-git-dir`, { stdio: "pipe" }).toString().trim();
  // (a) the hook's bytes change
  fs.appendFileSync(path.join(gd, "hooks", "pre-push"), "\n# tampered\n");
  check("G4.1 editing the hook is a caught violation",
    verifyBranchGuard(work, guard.digest, [PENDING]) === false, "");
  // (b) the allow list gains a ref the executor never allowed
  installBranchGuard(work, [PENDING]);
  fs.appendFileSync(path.join(gd, "queue-branch-guard.allow"), "refs/heads/main\n");
  check("G4.2 adding a ref to the list behind the executor's back is caught",
    verifyBranchGuard(work, guard.digest, [PENDING]) === false, "");
  // (c) the hook disappears
  installBranchGuard(work, [PENDING]);
  fs.unlinkSync(path.join(gd, "hooks", "pre-push"));
  check("G4.3 removing the hook is caught",
    verifyBranchGuard(work, guard.digest, [PENDING]) === false, "");
}

// --- G5: the wiring, read from the executor's own source --------------------
{
  const executorPath = fileURLToPath(new URL("../scripts/executor.mjs", import.meta.url));
  const src = fs.readFileSync(executorPath, "utf8");
  check("G5.1 the executor imports the branch guard",
    /from "\.\/branch-guard\.mjs"/.test(src), "");
  check("G5.2 the guard is installed before the work runs",
    src.indexOf("installBranchGuard") < src.indexOf("await doWork(")
      && src.indexOf("installBranchGuard") > 0, "");
  check("G5.3 the guard is verified after the run (the violation path)",
    /verifyBranchGuard\(/.test(src) && /BRANCH-GUARD-TAMPERED/.test(src), "");
  // The allow list is extended in exactly one place: the acceptance push. Any
  // second site would be a way for the run to open the gate itself.
  const allowSites = [...src.matchAll(/allowPushRef\(/g)].map((m) => m.index);
  const acceptIdx = src.indexOf("async function pushAcceptedArtifacts");
  check("G5.4 the target ref is allowed only on the acceptance push",
    allowSites.length === 1 && allowSites[0] > acceptIdx, `sites=${allowSites.length} accept=${acceptIdx}`);
  // The two defects this file's own author shipped in the first wiring pass,
  // both of which text-greps happily passed and a live run would not have:
  check("G5.5 the uninstall failure travels the existing result pipeline, not an invented helper",
    !/recordOutcome\(/.test(src) && /: branchGuardFailure/.test(src)
      && /category: "infrastructure"/.test(src.slice(src.indexOf(": branchGuardFailure"), src.indexOf(": branchGuardFailure") + 220)), "");
  check("G5.6 the post-run verify reads no variable outside its own scope",
    src.indexOf("verifyBranchGuard(WORKDIR, branchGuard.digest") > src.indexOf("function stageTaskArtifacts")
      && !/guardPendingRef\]?\.filter/.test(src), "");
}

// --- G6: defect #1 (Plexus, 2026-12-02) --------------------------------------
// Five runs between 13:27 and 14:02 lost their artifacts: their pending ref was
// already occupied on origin (a retried pass, or a November preservation), so
// the named push was non-fast-forward, the executor's own B3 fallback pushed
// `pending/task-<id>-<sha>` - and the executor's OWN pre-push hook refused it,
// because the allow list held only the plain ref. The morning's four good runs
// had a free ref and never reached the fallback, which is why it looked like a
// "regression between 12:00 and 13:27" rather than a hole in the construction.
{
  const TASK = 192;
  const refs = pendingAllowRefs(TASK);
  check("G6.0 the executor installs the plain ref AND its fallback namespace",
    refs.length === 2 && refs[0] === pendingRefFor(TASK) && refs[1].endsWith("-*"), refs.join(", "));
  // G4.3 above deleted the hook to prove the tamper check; re-install here,
  // exactly as the executor's own site does now.
  const g6Guard = installBranchGuard(work, refs);

  // Simulate the occupied ref: an old commit already sitting on origin's
  // pending/task-192 (exactly Plexus's d912713 from 14 November).
  execSync(`git -C "${work}" checkout -q -b occupy`, { stdio: "pipe" });
  fs.writeFileSync(path.join(work, "occupy.txt"), "old\n");
  execSync(`git -C "${work}" add -A && git -C "${work}" commit -q -m occupy`, { stdio: "pipe" });
  execSync(`git -C "${work}" push origin HEAD:refs/heads/pending/task-192`, { stdio: "pipe" });
  execSync(`git -C "${work}" checkout -q main`, { stdio: "pipe" });

  fs.writeFileSync(path.join(work, "seed.txt"), "the new artifact\n");
  execSync(`git -C "${work}" add -A && git -C "${work}" commit -q -m "the real work"`, { stdio: "pipe" });

  let namedFailed = false;
  let namedMsg = "";
  try {
    execSync(`git -C "${work}" push origin HEAD:refs/heads/pending/task-192`, { stdio: "pipe" });
  } catch (err) {
    namedFailed = true;
    namedMsg = `${String(err.stdout)}\n${String(err.stderr)}`;
  }
  check("G6.1 the named push is refused while the ref is occupied (the trigger)",
    namedFailed, namedMsg.slice(0, 120));

  const sha = execSync(`git -C "${work}" rev-parse --short HEAD`, { stdio: "pipe" }).toString().trim();
  const fallback = `refs/heads/pending/task-192-${sha}`;
  let fallbackLanded = "";
  let fallbackRefused = "";
  try {
    fallbackLanded = execSync(`git -C "${work}" push origin HEAD:${fallback}`, { stdio: "pipe" }).toString();
  } catch (err) {
    fallbackRefused = `${String(err.stdout)}\n${String(err.stderr)}`;
  }
  check("G6.2 THE FIX: the executor's own fallback ref now pushes (was refused before)",
    !fallbackRefused, fallbackRefused.slice(0, 200));
  check("G6.3 ...and the artifact really landed on origin",
    execSync(`git -C "${origin}" rev-parse ${fallback}`, { stdio: "pipe" }).toString().trim()
      === execSync(`git -C "${work}" rev-parse HEAD`, { stdio: "pipe" }).toString().trim(), "");

  // The gate itself must NOT be loosened by the fix.
  let mainStill = false;
  let mainSeen = "";
  try { execSync(`git -C "${work}" push origin HEAD:refs/heads/main`, { stdio: "pipe" }); mainSeen = "PUSH SUCCEEDED - the gate is loosened"; }
  catch (err) {
    mainSeen = `${String(err.stdout)}\n${String(err.stderr)}`.slice(0, 300);
    mainStill = /refused/.test(`${String(err.stdout)}\n${String(err.stderr)}`);
  }
  check("G6.4 main is still refused by git itself (the gate is not loosened)",
    mainStill === true, mainSeen);
  let cursorStill = false;
  try { execSync(`git -C "${work}" push origin HEAD:refs/heads/cursor-build`, { stdio: "pipe" }); }
  catch (err) { cursorStill = /refused/.test(`${String(err.stdout)}\n${String(err.stderr)}`); }
  check("G6.5 cursor-build is still refused too", cursorStill === true, "");
  check("G6.6 an unrelated pending task's ref is still refused",
    (() => { try { execSync(`git -C "${work}" push origin HEAD:refs/heads/pending/task-9999-abc`, { stdio: "pipe" }); return false; } catch { return true; } })(), "");
  check("G6.7 the install still verifies against the refs it installed",
    verifyBranchGuard(work, g6Guard.digest, refs) === true, "");
}

// --- G7: the executor's OWN verify call must match its own install ------------
// The defect #1 follow-up the expert found: installBranchGuard gained a second
// allow entry (the fallback namespace), but the post-run verify call in the
// executor still handed over only the FIRST ref. verifyBranchGuard compares the
// list's length, so a clean install read as BRANCH-GUARD-TAMPERED - and the
// penalty for that is a parked task in the overdue window, never waiting for the
// founder. The function was right; the call site was not. These checks read the
// executor's own source, because a copying of the call into the test would test
// the copy (which is how the previous SQL fix appeared not to take).
{
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "executor.mjs"), "utf8");
  const callIdx = src.indexOf("verifyBranchGuard(WORKDIR");
  check("G7.1 the executor's verify call exists", callIdx > 0, "");
  const call = src.slice(callIdx, callIdx + 260);
  check("G7.2 ...and it hands over the installed set, not just the first ref",
    /guardRefs|pendingRefs/.test(call), call.slice(0, 200));
  // the fallback lives on the line that computes guardRefs, before the call
  check("G7.3 ...with a fallback for a guard installed by an older shape",
    /const guardRefs = branchGuard\s*\n?\s*\?/.test(src)
      && /\(branchGuard\.pendingRef \?/.test(src), "");

  // The install return must carry the whole set, or G7.2 has nothing to read.
  const refs = pendingAllowRefs(193);
  const g = installBranchGuard(work, refs);
  check("G7.4 the install returns the whole set it wrote",
    Array.isArray(g.pendingRefs) && g.pendingRefs.length === refs.length
      && g.pendingRefs[0] === pendingRefFor(193), JSON.stringify(g.pendingRefs));
  check("G7.5 a clean two-entry install verifies TRUE against the whole set",
    verifyBranchGuard(work, g.digest, g.pendingRefs) === true, "");
  check("G7.6 ...and a one-entry handover is the bug, not the install: it must FAIL",
    verifyBranchGuard(work, g.digest, [g.pendingRef]) === false, "");
  // A genuinely tampered install must still be caught after the fix.
  const gd = execSync(`git -C "${work}" rev-parse --absolute-git-dir`, { stdio: "pipe" }).toString().trim();
  fs.appendFileSync(path.join(gd, "queue-branch-guard.allow"), "refs/heads/main\n");
  check("G7.7 real tampering is still caught (the fix did not blind the gate)",
    verifyBranchGuard(work, g.digest, g.pendingRefs) === false, "");
}

removeBranchGuard(work);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail === 0 ? 0 : 1);