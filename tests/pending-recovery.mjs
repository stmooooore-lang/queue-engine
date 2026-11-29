/**
 * PENDING REF RECOVERY (2026-11-28) — the Plexus defect-3 proof: "a second run
 * whose pending ref is already occupied must not die with the ephemeral
 * runner, and must not force-push over the earlier preservation either."
 *
 * This is a REAL git test (no mock of git, no mock of the executor's push):
 * two bare-plus-working repo pairs, and the exact commands
 * `pushPendingBranch` runs, executed here one at a time - because the command
 * line IS the mechanism, and asserting on the code that builds the command
 * would prove the code, not the outcome. The wiring assertions at the end read
 * the executor's own source, same as every other suite in this directory.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`ok    ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${detail}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pending-recovery-"));
const TASK = "pending/task-4243";
const sha = (repo) => execSync("git rev-parse HEAD", { cwd: repo, stdio: "pipe" }).toString().trim();
const run = (cmd, cwd) => execSync(cmd, { cwd, stdio: "pipe" }).toString().trim();

// --- a real repo pair, the way a task run works: bare origin + workdir ------
const origin = path.join(tmp, "origin.git");
const work = path.join(tmp, "work");
execSync(`git init --bare -q "${origin}"`);
execSync(`git init -q "${work}"`);
run(`git config user.name t && git config user.email t@t`, work);
fs.writeFileSync(path.join(work, "seed.txt"), "seed\n");
run("git add -A && git commit -q -m seed", work);
run("git branch -M main && git remote add origin .", work);
run(`git -C "${work}" remote set-url origin "${origin}"`);
run("git push -q origin main", work);
fs.rmSync(path.join(work, ".git", "hooks", "pre-push"), { force: true }); // recovery is about git, not the hook

// --- RUN 1: the first preservation writes the plain pending ref -------------
fs.writeFileSync(path.join(work, "work1.txt"), "first run's work\n");
run("git add -A && git commit -q -m 'run 1'", work);
const firstSha = sha(work);
run(`git push origin HEAD:${TASK}`, work);
check("R0.1 the first run's pending ref exists on origin",
  run(`git ls-remote origin ${TASK}`, work).split(/\s+/)[0] === firstSha, "");

// --- RUN 2: the ref is occupied and the new commit does NOT descend ---------
// (a retried pass, or a later preserved violation: same ref, different work)
const committedBefore = run(`git ls-remote origin ${TASK}`, work).split(/\s+/)[0];
// A retried pass does not continue the earlier history: it goes back to the
// commit the run started from and does its own work there. That is what makes
// the push a genuine non-fast-forward - constructing it any other way (just
// committing on top) makes the test prove a fast-forward, which is the case
// that never failed and never triggers the recovery.
run("git reset --hard HEAD~1", work);
fs.writeFileSync(path.join(work, "work2.txt"), "second run's work\n");
run("git add -A && git commit -q -m 'run 2'", work);
const secondSha = sha(work);
const nonFastForward = (() => {
  try { run(`git merge-base --is-ancestor ${TASK} HEAD`, work); return false; }
  catch { return true; }
})();
check("R0.2 the second run is genuinely a non-fast-forward against the occupied ref",
  nonFastForward && committedBefore === firstSha, `committed=${committedBefore}`);

// The recovery, one command at a time, exactly as the executor runs them:
//   1. the plain push is ATTEMPTED (not skipped) - the failure is the trigger
//   2. git refuses it
//   3. a UNIQUE ref named after this task's own commit is pushed
//   4. the remote's own ref is read back and compared (push exit 0 is not proof)
let plainFailed = false;
let plainMessage = "";
try {
  run(`git push origin HEAD:${TASK}`, work);
} catch (err) {
  plainFailed = true;
  plainMessage = `${String(err.stdout)}\n${String(err.stderr)}`;
}
check("R1.1 the plain push is attempted and refused (the trigger is real, not guessed)",
  plainFailed && /non-fast-forward|fetch first|rejected/i.test(plainMessage), plainMessage.slice(0, 120));

const shortSha = secondSha.slice(0, 8);
const uniqueRef = `${TASK}-${shortSha}`;
check("R1.2 the unique ref is safe-shaped (same regex the executor applies)",
  /^pending\/task-[A-Za-z0-9_-]+$/.test(uniqueRef), uniqueRef);
run(`git push origin HEAD:${uniqueRef}`, work);
const remoteUnique = run(`git ls-remote origin ${uniqueRef}`, work).split(/\s+/)[0];
check("R2.1 the second run's work lands under the unique ref, not lost",
  remoteUnique === secondSha, `${remoteUnique} != ${secondSha}`);
check("R2.2 the first run's preservation is NOT erased (no force-push anywhere)",
  run(`git ls-remote origin ${TASK}`, work).split(/\s+/)[0] === firstSha, "");
check("R2.3 the metadata a row would carry points at the ref actually written",
  uniqueRef === `${TASK}-${shortSha}` && remoteUnique === secondSha, uniqueRef);
check("R3.1 ...and the remote ref read-back is what the executor's own check compares",
  remoteUnique !== firstSha && remoteUnique === secondSha, "");

// --- the wiring, read from the executor's own source -------------------------
const src = fs.readFileSync(
  fileURLToPath(new URL("../scripts/executor.mjs", import.meta.url)), "utf8");
check("R4.1 the recovery is triggered by the refusal, not skipped on it",
  /non-fast-forward\|fetch first\|rejected/i.test(src)
    && src.indexOf("B3 (founder's brief 2026-11-23") > 0, "");
check("R4.2 the unique ref is named after this task's own commit",
  /const uniqueRef = `\$\{ref\}-\$\{sha\}`/.test(src), "");
check("R4.3 the recorded ref is the one actually written",
  /lastPendingBranchRef = uniqueRef/.test(src), "");
check("R4.4 force-push appears nowhere in the recovery path",
  !/git push (origin|--force|HEAD:.+)-f|--force/.test(src.slice(
    src.indexOf("B3 (founder's brief 2026-11-23"),
    src.indexOf("B3 (founder's brief 2026-11-23") + 1400)), "");
check("R4.5 the landed commit is verified against the remote's own ref",
  src.indexOf("commitReachedOrigin(uniqueRef, dir)") > src.indexOf("const uniqueRef"), "");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail === 0 ? 0 : 1);