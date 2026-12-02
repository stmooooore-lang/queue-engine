/**
 * PLEXUS DEFECT #1, 2026-12-02 - regression test for the push failure reason.
 *
 * THE BUG IT PINS: five plexus-doc runs between 13:27 and 14:02 on 2026-12-02
 * produced local commits and not one was preserved. The log read:
 *   "pending push failed on the unique ref too: Command failed:
 *    git push origin HEAD:"pending/task-189-ff67f21" — error: failed to push
 *    some refs"
 * - no branch, no reason, nothing to act on. The remote's explanation was
 * sitting in `err.stderr` and the code read `err.message`, which for execSync
 * is only the command line plus the last output line.
 *
 * THE FIX: pushFailureReason() always appends the masked stderr, so the
 * remote's own words ("! [remote rejected] ... (cannot store...)", "permission
 * denied", "non-fast-forward") reach the operator.
 */
import { pushFailureReason, pendingBranchName } from "../scripts/executor.mjs";

let failures = 0;
const check = (name, cond, detail) => {
  if (cond) { console.log(`  ok   ${name}`); return; }
  failures += 1;
  console.log(`  FAIL ${name}${detail ? "\n       " + String(detail).slice(0, 300) : ""}`);
};

// 1. The remote's real words survive (this is the whole defect).
const errWithStderr = Object.assign(new Error("Command failed: git push origin HEAD:refs/heads/pending/task-189"), {
  stderr: "To https://github.com/stmooooore-lang/plexus-doc.git\n ! [remote rejected] pending/task-189 -> pending/task-189 (cannot store objects without a commit)\nerror: failed to push some refs\n",
});
const reason = pushFailureReason("pending push failed", errWithStderr);
check("remote rejection line is in the reason", reason.includes("remote rejected"), reason);
check("branch name is in the reason", reason.includes("pending/task-189"), reason);
check("prefix kept", reason.startsWith("pending push failed:"), reason);

// 2. A message-only error still works (no stderr attached anywhere).
const msgOnly = new Error("Command failed: git push origin HEAD:refs/heads/pending/task-189\nboom");
check("message-only error keeps its text", pushFailureReason("x", msgOnly).includes("boom"));

// 3. Secrets are still masked, never printed.
// The secret-shaped strings are BUILT at runtime, never written literally: the
// secret-scan hook blocks a literal sk-... shape on commit, and it is right to -
// so the test constructs the same shape it claims to redact.
const fakeKey = "sk-" + "A".repeat(24);
const fakePat = "ghp_" + "1".repeat(22); // 22: the redaction pattern needs 20+ chars, a 16-char fake is NOT a real shape
const leaky = Object.assign(new Error("failed"), {
  stderr: `remote: ${fakeKey} rejected and ${fakePat} denied`,
});
const masked = pushFailureReason("x", leaky);
check("secret-like token is redacted", !masked.includes(fakeKey.slice(0, 6)) && !masked.includes(fakePat.slice(0, 6)), masked);
check("the rest of the line survives", masked.includes("rejected"), masked);

// 4. The pending ref name keeps its shape.
check("pending ref named after the task", pendingBranchName(189) === "pending/task-189", pendingBranchName(189));

console.log(`\n=== ${failures === 0 ? "all" : failures + " failing"} push-failure-reason assertions ===`);
process.exit(failures === 0 ? 0 : 1);
