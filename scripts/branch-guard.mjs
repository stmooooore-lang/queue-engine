// BRANCH GUARD (2026-11-28) — the Plexus defect-2 fix: the gate must gate the
// BRANCH, not only detect afterwards.
//
// The defect, exactly as reported: two [BRANCH: main] runs reached origin/main
// 60-120 minutes before their acceptance windows closed, because the agent
// runs under DSH_PERMISSION_MODE=danger-full-access and can push on its own;
// the executor only DETECTED it after the fact ("ALREADY reached origin/main
// ... which no local reset can recall").
//
// What this makes true: during a run, a push into anything the executor did not
// put on the list is refused by git itself, before any bytes leave the machine.
// The list (`.git/queue-branch-guard.allow`) is written by the executor:
// initially the task's own pending ref, and the accepted target ref only at the
// moment the founder's verdict releases the push. The agent's run never adds to
// it, so "commit locally, push when accepted" stops being a request and becomes
// the filesystem's answer.
//
// What this does NOT do: it does not trust the file. The hook and the list are
// checksummed at install and re-verified after the run (verifyBranchGuard), so
// an agent that tampers with either is caught by the same violation policy as
// AGENT-PUSHED-OUTSIDE-MANIFEST - preserved, not rolled back, terminal for the
// task. Ordering matters: the hook protects the ref; the checksum protects the
// hook.

import { execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const HOOK_NAME = "pre-push";
const ALLOW_NAME = "queue-branch-guard.allow";
const DIGEST_NAME = "queue-branch-guard.install";

const GUARD_HEADER = `# QUEUE BRANCH GUARD (2026-11-28) - written by the executor, not by the run.
# A push is lawful only into refs listed in queue-branch-guard.allow. The
# executor writes that list; the agent's run never adds to it. Refusing here
# means the branch gate stays the founder's decision (queue-engine AGENTS.md 4c).
`;

export function isSafeRef(ref) {
  return typeof ref === "string"
    && /^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(ref)
    && !ref.includes("..");
}

function gitDir(dir) {
  return execSync("git rev-parse --absolute-git-dir", { cwd: dir, stdio: "pipe" }).toString().trim();
}

function digestOf(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

/**
 * Install the guard in `dir`. `allowRefs` are the refs the executor itself will
 * push (the task's own pending ref; the accepted target is added later by
 * allowPushRef, never by the run). Returns { hookPath, allowPath, digest } so
 * the caller can verify the install after the work is done.
 */
export function installBranchGuard(dir, allowRefs = []) {
  const gd = gitDir(dir);
  const hookPath = path.join(gd, "hooks", HOOK_NAME);
  const allowPath = path.join(gd, ALLOW_NAME);
  const digestPath = path.join(gd, DIGEST_NAME);

  const hookBody = `#!/bin/sh
${GUARD_HEADER}
list="$(git rev-parse --absolute-git-dir)/${ALLOW_NAME}"
[ -f "$list" ] || { echo "queue-branch-guard: no allow list - every push refused"; exit 1; }
status=0
while read -r local_ref local_sha remote_ref remote_sha; do
  [ -n "$remote_ref" ] || continue
  if grep -Fxq "$remote_ref" "$list" 2>/dev/null; then
    continue
  fi
  echo "queue-branch-guard: push to $remote_ref refused - the branch gate is the founder's decision, not the run's"
  status=1
done
[ "$status" -eq 0 ] || exit 1
exit 0
`;
  const clean = allowRefs.filter(isSafeRef);
  fs.mkdirSync(path.join(gd, "hooks"), { recursive: true });
  fs.writeFileSync(hookPath, hookBody, { mode: 0o755 });
  fs.writeFileSync(allowPath, clean.length ? clean.join("\n") + "\n" : "", { mode: 0o644 });
  const stamp = JSON.stringify({
    hook: digestOf(hookBody),
    allow: digestOf(fs.readFileSync(allowPath)),
  });
  fs.writeFileSync(digestPath, stamp, { mode: 0o644 });
  return { hookPath, allowPath, digestPath, digest: digestOf(stamp), pendingRef: clean[0] || null };
}

/** The executor's own approval path: add a ref to the list before its push. */
export function allowPushRef(dir, ref) {
  if (!isSafeRef(ref)) return false;
  const allowPath = path.join(gitDir(dir), ALLOW_NAME);
  const have = fs.existsSync(allowPath) ? fs.readFileSync(allowPath, "utf8").split("\n").filter(Boolean) : [];
  if (have.includes(ref)) return true;
  have.push(ref);
  fs.writeFileSync(allowPath, have.join("\n") + "\n", { mode: 0o644 });
  return true;
}

/**
 * Re-verify the install after the run: hook present, executable, byte-identical
 * to what the executor wrote; the allow list holds exactly the refs the
 * executor allowed. A difference is a violation of the guard itself - the same
 * class as tampering with the manifest check (AGENTS.md section 5).
 */
export function verifyBranchGuard(dir, digest, allowedRefs = []) {
  try {
    const gd = gitDir(dir);
    const hookPath = path.join(gd, "hooks", HOOK_NAME);
    const allowPath = path.join(gd, ALLOW_NAME);
    const digestPath = path.join(gd, DIGEST_NAME);
    if (!fs.existsSync(hookPath) || !fs.existsSync(digestPath)) return false;
    const mode = fs.statSync(hookPath).mode & 0o777;
    if (mode !== 0o755) return false;
    const stamp = fs.readFileSync(digestPath, "utf8");
    if (digestOf(stamp) !== digest) return false;
    const want = JSON.parse(stamp);
    // The hook must be byte-identical to the one installed.
    if (digestOf(fs.readFileSync(hookPath, "utf8")) !== want.hook) return false;
    // The allow list must be byte-identical too: the executor alone extends it.
    const allowNow = fs.readFileSync(allowPath, "utf8");
    const expected = allowedRefs.filter(isSafeRef);
    const have = allowNow.split("\n").filter(Boolean);
    if (have.length !== expected.length || expected.some((r) => !have.includes(r))) return false;
    if (digestOf(allowNow) !== want.allow) return false;
    return true;
  } catch {
    return false;
  }
}

/** Remove the guard when the run ends; the check has already happened by then. */
export function removeBranchGuard(dir) {
  try {
    const gd = gitDir(dir);
    for (const f of [path.join(gd, "hooks", HOOK_NAME), path.join(gd, ALLOW_NAME), path.join(gd, DIGEST_NAME)]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * The refs this task may lawfully push: its own pending ref, plus (only after
 * the founder's verdict) the declared target. The pending ref has the same
 * unique name the executor already uses for the overdue-window path, so the
 * guard protects exactly the refs the mechanism already owns.
 */
export function pendingRefFor(taskId) {
  const safe = String(taskId).replace(/[^A-Za-z0-9_-]/g, "");
  return isSafeRef(`refs/heads/pending/task-${safe}`) ? `refs/heads/pending/task-${safe}` : null;
}