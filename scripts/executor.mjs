/**
 * Task executor for the cloud queue.
 *
 * Lives in a file, not inlined into the workflow. It was inlined under
 * `run: node -e "` and the YAML stopped parsing at the first colon inside the
 * JavaScript - three runs failed before a job was ever created, which is why
 * the failures carried no logs and no steps. A script in a file cannot break
 * the workflow that calls it.
 *
 * Reads one pending task from Turso, runs it, writes the result back and tells
 * the owner in Telegram. Secrets come from the environment; none are printed.
 *
 * 2026-09-12: model-calling layer changed from cline + a local litellm proxy
 * to dsh, calling real providers (Groq/NVIDIA/Mistral/Gemini) directly - no
 * proxy in front of it. Everything else (Turso claim/write, Telegram notify,
 * WORKDIR confinement, output sanitization) is unchanged from the previous
 * cline-based version. See docs/DECISIONS.md in the founder's own
 * "Continue MODELS integration" project for the real provider-config schema
 * and the real bugs found/fixed while building this (litellm routing
 * prefixes on model ids; dsh validates every registered provider's
 * credential at boot, not just the one selected - hence DSH_PROXY_DUMMY_KEY
 * below, defensive, harmless since no plexus-proxy entry exists here).
 */

import { createClient } from "@libsql/client";
import { spawn, execSync } from "node:child_process";
import { writeFile, readFile, unlink, mkdir, readdir, stat, appendFile } from "node:fs/promises";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// CLOUD-MAINT-c-d, 2026-10-09: the sibling-task parser - the [SIB i/n
// parent:P] marker format, parseSiblingMarker/extractParentAndSiblingInfo,
// and the order-guard factory - now lives in this one shared module,
// imported by BOTH scripts/executor.mjs (here) and scripts/dispatcher.mjs.
// Before it, dispatcher.mjs carried a hand-synced second copy of
// parseSiblingMarker/siblingOrderOk, and CLOUD-MAINT-c-c had to apply the
// same fail-closed fix twice, once per copy.
import {
  parseSiblingMarker,
  buildSiblingMarker,
  extractParentAndSiblingInfo,
  makeSiblingOrderOk,
} from "./sibling-parser.mjs";
import { diagnose as diagnoseFailure, isProviderSideText, findProviderSideEntry, buildEscalationPacket, teachNewClass } from "./cloud-diagnose.mjs";
import { installBranchGuard, verifyBranchGuard, allowPushRef, removeBranchGuard, pendingRefFor, pendingAllowRefs } from "./branch-guard.mjs";

// Preserve original console and stream write methods for clean internal logging
const originalConsoleLog = console.log.bind(console);
const originalConsoleError = console.error.bind(console);
const originalConsoleWarn = console.warn.bind(console);
const originalConsoleInfo = console.info.bind(console);

let hookInstalled = false;
let inHook = false;

/**
 * Sanitizes arguments passed to console and stream output.
 */
function sanitizeLogArg(arg) {
  if (typeof arg === "string") {
    return redactSecrets(arg);
  }
  if (arg instanceof Error) {
    const err = new Error(redactSecrets(arg.message));
    err.name = arg.name;
    for (const key of Object.keys(arg)) {
      if (key !== "message" && key !== "stack" && key !== "name") {
        try {
          err[key] = typeof arg[key] === "string" ? redactSecrets(arg[key]) : arg[key];
        } catch {}
      }
    }
    if (arg.stack) err.stack = redactSecrets(arg.stack);
    return err;
  }
  if (typeof arg === "object" && arg !== null) {
    try {
      const json = JSON.stringify(arg);
      if (json) {
        return JSON.parse(redactSecrets(json));
      }
    } catch {
      return arg;
    }
  }
  return arg;
}

/**
 * The one logging helper for lines that are not already inside a
 * `[timestamp] ...` console.log call. It did not exist until 2026-11-11: the
 * pending-preservation path called `log(...)` (undefined), which threw
 * ReferenceError INSIDE the metadata try block, was swallowed by that block's
 * own catch, and then reported "PENDING-BRANCH-UNRECORDED: metadata not saved
 * ... log is not defined" - a false alarm on a write that had already
 * succeeded. A helper that does not exist is a bug, not a style choice, and
 * the catch that hides it makes it invisible, which is the worst combination.
 */
function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

// The branch we are standing on, or "" - never throws. Used only for messages
// that must name a target branch even in the shapes (detached HEAD) where
// `git branch --show-current` answers nothing.
function currentBranchNameSafe(dir) {
  try { return execSync("git branch --show-current", { cwd: dir, stdio: "pipe" }).toString().trim(); }
  catch { return ""; }
}

/**
 * Installs logging hooks on console and standard output/error streams
 * to ensure sensitive credentials are never leaked to logs or terminals.
 */
function installSecretRedactionHook() {
  if (hookInstalled) return;
  hookInstalled = true;

  console.log = function (...args) {
    if (inHook) {
      originalConsoleLog(...args);
      return;
    }
    inHook = true;
    try {
      originalConsoleLog(...args.map(sanitizeLogArg));
    } finally {
      inHook = false;
    }
  };

  console.error = function (...args) {
    if (inHook) {
      originalConsoleError(...args);
      return;
    }
    inHook = true;
    try {
      originalConsoleError(...args.map(sanitizeLogArg));
    } finally {
      inHook = false;
    }
  };

  console.warn = function (...args) {
    if (inHook) {
      originalConsoleWarn(...args);
      return;
    }
    inHook = true;
    try {
      originalConsoleWarn(...args.map(sanitizeLogArg));
    } finally {
      inHook = false;
    }
  };

  console.info = function (...args) {
    if (inHook) {
      originalConsoleInfo(...args);
      return;
    }
    inHook = true;
    try {
      originalConsoleInfo(...args.map(sanitizeLogArg));
    } finally {
      inHook = false;
    }
  };

  const hookStream = (stream) => {
    if (!stream || typeof stream.write !== "function") return;
    const origWrite = stream.write.bind(stream);
    stream.write = function (chunk, encoding, callback) {
      if (inHook) {
        return origWrite(chunk, encoding, callback);
      }
      inHook = true;
      try {
        if (typeof chunk === "string") {
          return origWrite(redactSecrets(chunk), encoding, callback);
        } else if (Buffer.isBuffer(chunk)) {
          const enc = typeof encoding === "string" ? encoding : "utf8";
          const str = chunk.toString(enc);
          const redacted = redactSecrets(str);
          if (redacted !== str) {
            const cb = typeof encoding === "function" ? encoding : callback;
            return origWrite(Buffer.from(redacted, enc), cb);
          }
        }
        return origWrite(chunk, encoding, callback);
      } finally {
        inHook = false;
      }
    };
  };

  hookStream(process.stdout);
  hookStream(process.stderr);
}

// Automatically install secret redaction hook on module load
installSecretRedactionHook();

/**
 * Gathers active sensitive credentials from environment variables and loaded configs
 * for dynamic literal value redaction.
 */
function getLiveSecrets() {
  const secrets = [];
  const sensitiveKeyRe = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE)/i;
  const skipValues = new Set([
    "true", "false", "none", "null", "undefined", "memory", "default",
    "localhost", "danger-full-access", "unused", "file::memory:", "standard",
  ]);

  if (typeof process !== "undefined" && process.env) {
    for (const [key, val] of Object.entries(process.env)) {
      if (!val || typeof val !== "string") continue;
      const trimmed = val.trim();
      if (trimmed.length < 8) continue;
      if (skipValues.has(trimmed.toLowerCase())) continue;

      if (
        sensitiveKeyRe.test(key) ||
        key.startsWith("TURSO_") ||
        key.startsWith("TELEGRAM_") ||
        key.startsWith("REPO_") ||
        key.startsWith("DISPATCH_") ||
        key.startsWith("GH_") ||
        key.startsWith("GITHUB_")
      ) {
        secrets.push({ name: key, value: trimmed });
      }
    }
  }

  try {
    if (typeof tursoCreds !== "undefined" && tursoCreds?.authToken) {
      const trimmed = String(tursoCreds.authToken).trim();
      if (trimmed.length >= 8 && !skipValues.has(trimmed.toLowerCase())) {
        secrets.push({ name: "TURSO_AUTH_TOKEN", value: trimmed });
      }
    }
  } catch {}

  secrets.sort((a, b) => b.value.length - a.value.length);
  return secrets;
}

/**
 * Loads Turso database credentials from environment variables or keys.txt.
 * Falls back to in-memory database if no credentials are configured.
 * 2026-10-11: hardcoded absolute path убран — этот файл пушится в
 * публичный репо, и путь владельца в нём не место. Fallback для
 * локального dev работает через HOME.
 */
function loadTursoCredentials() {
  let url = process.env.TURSO_DATABASE_URL;
  let authToken = process.env.TURSO_AUTH_TOKEN;
  if (url && (authToken || url.startsWith("file:"))) {
    return { url, authToken };
  }

  const candidateDirs = [
    process.cwd(),
    path.dirname(fileURLToPath(import.meta.url)),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."),
    path.resolve(process.env.HOME || "", "my work", "Continue MODELS integration"),
  ];

  for (const dir of candidateDirs) {
    const keyPath = path.join(dir, "keys.txt");
    if (existsSync(keyPath)) {
      try {
        const content = readFileSync(keyPath, "utf-8");
        for (const line of content.split("\n")) {
          const trimmed = line.trim();
          if (!url && trimmed.startsWith("TURSO_DATABASE_URL=")) {
            url = trimmed.slice("TURSO_DATABASE_URL=".length).trim();
          }
          if (!authToken && trimmed.startsWith("TURSO_AUTH_TOKEN=")) {
            authToken = trimmed.slice("TURSO_AUTH_TOKEN=".length).trim();
          }
        }
        if (url && authToken) break;
      } catch {}
    }
  }

  return {
    url: url || "file::memory:",
    authToken: authToken || undefined,
  };
}

const tursoCreds = loadTursoCredentials();
const client = createClient({
  url: tursoCreds.url,
  authToken: tursoCreds.authToken,
});

// CLOUD-MAINT-c-d: sibling-order guard from the shared parser module, bound
// to this executor's own client - the same single implementation
// dispatcher.mjs binds to its own. The local copy of
// parseSiblingMarker/siblingOrderOk that used to live further down this file
// is gone. Semantics unchanged (GHQ2-c / CLOUD-MAINT-c-c): a subtask at
// index i>1 waits for sibling i-1 of the same parent to be 'готова'; a
// missing predecessor or a DB error fails closed.
const siblingOrderOk = makeSiblingOrderOk(client);

const WORKDIR = process.env.WORKDIR || (existsSync("plexus-doc") ? "plexus-doc" : ".");
const CHECKPOINT_DIR = process.env.CHECKPOINT_DIR || path.join(WORKDIR, "checkpoints");

/**
 * Detects whether a job is explicitly marked as long compute.
 * Inspects job metadata, flags, type, lane, text prefixes, or inline directives.
 *
 * @param {object} [task] - Task object from database
 * @param {string} [text] - Task text/prompt
 * @returns {boolean}
 */
function isLongComputeJob(task, text) {
  const content = (text || task?.text || '').trim();

  // 1. Text prefixes
  if (
    content.startsWith('LONG_RUN_COMMAND:') ||
    content.startsWith('LONG_COMPUTE:') ||
    content.startsWith('RUN_COMMAND_LONG:') ||
    content.startsWith('RESUME_COMMAND:') ||
    content.startsWith('RESUME:')
  ) {
    return true;
  }

  // 2. RUN_COMMAND prefix with inline tag, e.g. RUN_COMMAND: [long_compute], [longrun], or [resume]
  if (/^RUN_COMMAND:\s*\[(long[_-]?compute|longrun|compute|resume)\]/i.test(content)) {
    return true;
  }

  // 3. Leading bracket tag, e.g. [long_compute], [longrun], or [resume]
  if (/^\[(long[_-]?compute|longrun|resume)\]/i.test(content)) {
    return true;
  }

  // 4. Text flags / directives, e.g. "long_compute: true", "job_type: long_compute", "resume: true"
  if (/(?:^|\n)\s*(?:long[_-]?compute|is_long_compute|resume|is_resume)\s*[:=]\s*(?:true|1|yes)\b/i.test(content)) {
    return true;
  }
  if (/(?:^|\n)\s*(?:job[_-]?type|type|lane)\s*[:=]\s*(?:long[_-]?compute|longrun|compute)\b/i.test(content)) {
    return true;
  }
  // 2026-10-07: job_cap и computation_duration — синонимы. Любой из
  // них переводит задачу в long-compute-путь. Раньше job_cap читался
  // только как потолок в extractJobCap, и задача без явного
  // LONG_COMPUTE: маркера оставалась на 5-минутном таймауте.
  // Поймано тестом test-timeout-and-compute-path.mjs:124.
  // Directives for computation duration or job cap
  if (/(?:^|\n)\s*(?:computation[_-]?duration|compute[_-]?duration|job[_-]?cap(?:[_-]?ms)?)\s*[:=]/i.test(content)) {
    return true;
  }

  // 5. Database columns / metadata on task object
  if (task) {
    // task status partial / checkpoint or resume flag
    if (task.status === 'partial' || task.status === 'checkpoint' || task.is_resume === true || task.resume === true) {
      return true;
    }
    // lane
    if (typeof task.lane === 'string' && /^(longrun|long[_-]?compute|compute)$/i.test(task.lane)) {
      return true;
    }
    // type or job_type
    if (typeof task.type === 'string' && /^(longrun|long[_-]?compute|compute)$/i.test(task.type)) {
      return true;
    }
    if (typeof task.job_type === 'string' && /^(longrun|long[_-]?compute|compute)$/i.test(task.job_type)) {
      return true;
    }
    // boolean / flag properties
    if (task.is_long_compute === true || task.is_long_compute === 1 || task.is_long_compute === 'true') {
      return true;
    }
    if (task.long_compute === true || task.long_compute === 1 || task.long_compute === 'true') {
      return true;
    }
    // 2026-10-07: job_cap — синоним computation_duration (решение владельца,
    // полный комментарий у текстовых директив выше): свойство job_cap /
    // job_cap_ms на объекте задачи тоже переводит её в long-compute-путь,
    // как и meta.job_cap в metadata-ветке ниже (тест :132).
    if (task.computation_duration || task.compute_duration || task.job_cap || task.job_cap_ms) {
      return true;
    }
    // metadata column (JSON or object)
    if (task.metadata) {
      try {
        const meta = typeof task.metadata === 'string' ? JSON.parse(task.metadata) : task.metadata;
        if (
          meta.long_compute === true ||
          meta.is_long_compute === true ||
          meta.resume === true ||
          meta.is_resume === true ||
          meta.compute_path === true ||
          meta.computation_duration ||
          meta.compute_duration ||
          meta.job_cap ||
          meta.job_cap_ms ||
          /^(longrun|long[_-]?compute|compute)$/i.test(meta.type || '') ||
          /^(longrun|long[_-]?compute|compute)$/i.test(meta.job_type || '') ||
          /^(longrun|long[_-]?compute|compute)$/i.test(meta.lane || '') ||
          meta.exempt_timeout === true
        ) {
          return true;
        }
      } catch {}
    }
  }

  // 6. Environment variable override
  if (
    process.env.LONG_COMPUTE === 'true' ||
    process.env.JOB_TYPE === 'longrun' ||
    process.env.TASK_LANE === 'longrun' ||
    process.env.RESUME === 'true' ||
    process.env.TASK_RESUME === 'true'
  ) {
    return true;
  }

  return false;
}

/**
 * Detects whether a job is marked for resume or is continuing from a partial state.
 *
 * @param {object} [task] - Task object from database
 * @param {string} [text] - Task text/prompt
 * @returns {boolean}
 */
function isResumeJob(task, text) {
  const content = (text || task?.text || '').trim();

  // 1. Text prefixes for resume
  if (
    content.startsWith('RESUME_COMMAND:') ||
    content.startsWith('RESUME:')
  ) {
    return true;
  }

  // 2. RUN_COMMAND prefix with [resume] tag
  if (/^RUN_COMMAND:\s*\[resume\]/i.test(content)) {
    return true;
  }

  // 3. Leading bracket tag [resume]
  if (/^\[resume\]/i.test(content)) {
    return true;
  }

  // 4. Text flags / directives
  if (/(?:^|\n)\s*(?:resume|is_resume)\s*[:=]\s*(?:true|1|yes)\b/i.test(content)) {
    return true;
  }
  if (/(?:^|\n)\s*resume[_-]?from\s*[:=]/i.test(content)) {
    return true;
  }

  // 5. Task database columns / metadata
  if (task) {
    if (task.status === 'partial' || task.status === 'checkpoint') {
      return true;
    }
    if (task.is_resume === true || task.is_resume === 1 || task.is_resume === 'true') {
      return true;
    }
    if (task.resume === true || task.resume === 1 || task.resume === 'true') {
      return true;
    }
    if (task.resume_from || task.resumeFrom) {
      return true;
    }
    if (task.metadata) {
      try {
        const meta = typeof task.metadata === 'string' ? JSON.parse(task.metadata) : task.metadata;
        if (meta.resume === true || meta.is_resume === true || meta.resume_from || meta.resumeFrom) {
          return true;
        }
      } catch {}
    }
  }

  // 6. Environment variable overrides
  if (process.env.RESUME === 'true' || process.env.TASK_RESUME === 'true' || process.env.IS_RESUME === 'true') {
    return true;
  }

  return false;
}

/**
 * Extracts resume_from identifier from task, text directives, metadata, or environment.
 *
 * @param {object} [task]
 * @param {string} [text]
 * @returns {string|null}
 */
function extractResumeFrom(task, text) {
  const content = (text || task?.text || '').trim();
  const m = content.match(/(?:^|\n|\s|\[)(?:resume[_-]?from)[:\s=]+(\d+|[a-zA-Z0-9_-]+)/i);
  if (m) return m[1];

  if (task?.resume_from) return String(task.resume_from);
  if (task?.resumeFrom) return String(task.resumeFrom);

  if (task?.metadata) {
    try {
      const meta = typeof task.metadata === 'string' ? JSON.parse(task.metadata) : task.metadata;
      if (meta.resume_from || meta.resumeFrom) return String(meta.resume_from || meta.resumeFrom);
    } catch {}
  }

  if (process.env.RESUME_FROM) return process.env.RESUME_FROM;

  return null;
}

/**
 * Extracts executable shell command if the task is a direct command execution.
 *
 * @param {string} text - Task text
 * @param {object} [task] - Task record from database
 * @returns {string|null} - Command string or null if not a command task
 */
function extractCommand(text, task) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();

  const directiveLineRe = /^\s*(?:\[(long[_-]?compute|longrun|compute|resume)\]\s*)?(?:job[_-]?cap|computation[_-]?duration|compute[_-]?duration|long[_-]?compute|is_long_compute|resume|is_resume|resume[_-]?from|parent[_-]?id|parent|job[_-]?type|type|lane|timeout)\s*[:=].*$/i;

  const prefixes = [
    'LONG_RUN_COMMAND:',
    'RUN_COMMAND_LONG:',
    'LONG_COMPUTE:',
    'RESUME_COMMAND:',
    'RESUME:',
    'RUN_COMMAND:'
  ];

  for (const prefix of prefixes) {
    if (trimmed.startsWith(prefix)) {
      let cmd = trimmed.slice(prefix.length).trim();
      // Strip optional inline bracket tag like [long_compute], [longrun], or [resume]
      cmd = cmd.replace(/^\[(long[_-]?compute|longrun|compute|resume)\]\s*/i, '');
      cmd = cmd.split('\n').filter(l => !directiveLineRe.test(l)).join('\n').trim();
      return cmd;
    }
  }

  // Handle leading bracket tag e.g. [long_compute] <command> or [resume] <command>
  const bracketMatch = trimmed.match(/^\[(long[_-]?compute|longrun|resume)\]\s+(.+)$/is);
  if (bracketMatch) {
    let cmd = bracketMatch[2].trim();
    for (const prefix of prefixes) {
      if (cmd.startsWith(prefix)) {
        cmd = cmd.slice(prefix.length).trim();
        break;
      }
    }
    cmd = cmd.split('\n').filter(l => !directiveLineRe.test(l)).join('\n').trim();
    return cmd;
  }

  // Handle case where directives precede the prefix (e.g. "job_cap: 30m\nRUN_COMMAND: ./sim")
  const lines = trimmed.split('\n');
  const nonDirectiveLines = lines.filter(l => !directiveLineRe.test(l) && !/^\s*\[(long[_-]?compute|longrun|compute|resume)\]\s*$/i.test(l));
  const cleanedText = nonDirectiveLines.join('\n').trim();

  for (const prefix of prefixes) {
    if (cleanedText.startsWith(prefix)) {
      let cmd = cleanedText.slice(prefix.length).trim();
      cmd = cmd.replace(/^\[(long[_-]?compute|longrun|compute|resume)\]\s*/i, '');
      return cmd;
    }
  }

  const cleanedBracketMatch = cleanedText.match(/^\[(long[_-]?compute|longrun|resume)\]\s+(.+)$/is);
  if (cleanedBracketMatch) {
    let cmd = cleanedBracketMatch[2].trim();
    for (const prefix of prefixes) {
      if (cmd.startsWith(prefix)) {
        cmd = cmd.slice(prefix.length).trim();
        break;
      }
    }
    cmd = cmd.split('\n').filter(l => !directiveLineRe.test(l)).join('\n').trim();
    return cmd;
  }

  // If task is explicitly in compute or longrun lane and text is a shell command
  if (task && typeof task.lane === 'string' && /^(longrun|compute)$/i.test(task.lane)) {
    return cleanedText || trimmed;
  }
  if (task && typeof task.type === 'string' && /^(longrun|compute)$/i.test(task.type)) {
    return cleanedText || trimmed;
  }
  if (task && (task.long_compute === true || task.is_long_compute === true) && cleanedText) {
    return cleanedText;
  }
  if (task && (task.status === 'partial' || task.status === 'checkpoint' || task.is_resume === true || task.resume === true) && cleanedText) {
    return cleanedText;
  }
  if (cleanedText && isLongComputeJob(task, trimmed)) {
    return cleanedText;
  }

  return null;
}

/**
 * Parses duration strings like "30m", "1800s", "1h", "5000ms" or numeric milliseconds.
 * 
 * @param {string|number} val 
 * @returns {number|null} Duration in milliseconds, or null if unparseable
 */
function parseDuration(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') return val > 0 ? val : null;
  const str = String(val).trim();
  if (!str) return null;
  const match = str.match(/^(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:onds?)?|m|min(?:utes?)?|h|hours?|hrs?)?$/i);
  if (!match) return null;
  const num = parseFloat(match[1]);
  const unit = (match[2] || '').toLowerCase();
  if (/^(h|hours?|hrs?)$/.test(unit)) return Math.round(num * 3600 * 1000);
  if (/^(m|min|minutes?)$/.test(unit)) return Math.round(num * 60 * 1000);
  if (/^(s|sec|seconds?)$/.test(unit)) return Math.round(num * 1000);
  if (/^(ms|milliseconds?)$/.test(unit)) return Math.round(num);
  // If no unit provided, assume seconds if small (< 3600), otherwise ms
  return num < 3600 ? Math.round(num * 1000) : Math.round(num);
}

/**
 * Extracts agreed job cap or computation duration from task and text.
 * When both job cap and computation duration are present, agrees on the effective
 * cap duration (bounding computation duration by the agreed job cap ceiling).
 * 
 * @param {object} [task] 
 * @param {string} [text] 
 * @returns {number|null} Duration in milliseconds
 */
function extractJobCap(task, text) {
  const content = (text || task?.text || '').trim();

  let jobCap = null;
  let compDuration = null;

  // 1. Text directives: "job_cap: 30m", "computation_duration: 1800s", etc.
  const capMatch = content.match(/(?:^|\n)\s*(?:job[_-]?cap|job[_-]?cap[_-]?ms)\s*[:=]\s*([0-9]+(?:\.[0-9]+)?\s*[a-zA-Z]*)/i);
  if (capMatch) {
    jobCap = parseDuration(capMatch[1]);
  }

  const compMatch = content.match(/(?:^|\n)\s*(?:computation[_-]?duration|compute[_-]?duration)\s*[:=]\s*([0-9]+(?:\.[0-9]+)?\s*[a-zA-Z]*)/i);
  if (compMatch) {
    compDuration = parseDuration(compMatch[1]);
  }

  const timeoutMatch = content.match(/(?:^|\n)\s*timeout\s*[:=]\s*([0-9]+(?:\.[0-9]+)?\s*[a-zA-Z]*)/i);
  if (timeoutMatch && !jobCap) {
    jobCap = parseDuration(timeoutMatch[1]);
  }

  // 2. Task properties
  if (task) {
    if (!jobCap) {
      if (task.job_cap_ms) jobCap = parseDuration(task.job_cap_ms);
      else if (task.job_cap) jobCap = parseDuration(task.job_cap);
    }
    if (!compDuration) {
      if (task.computation_duration) compDuration = parseDuration(task.computation_duration);
      else if (task.compute_duration) compDuration = parseDuration(task.compute_duration);
    }
    if (task.metadata) {
      try {
        const meta = typeof task.metadata === 'string' ? JSON.parse(task.metadata) : task.metadata;
        if (!jobCap) {
          const metaCap = meta.job_cap_ms || meta.job_cap || meta.timeout_ms;
          if (metaCap) jobCap = parseDuration(metaCap);
        }
        if (!compDuration) {
          const metaComp = meta.computation_duration || meta.compute_duration;
          if (metaComp) compDuration = parseDuration(metaComp);
        }
      } catch {}
    }
  }

  // 3. Environment variables
  if (!jobCap && process.env.JOB_CAP_MS) jobCap = parseDuration(process.env.JOB_CAP_MS);
  if (!jobCap && process.env.LONG_COMPUTE_TIMEOUT_MS) jobCap = parseDuration(process.env.LONG_COMPUTE_TIMEOUT_MS);

  // Agree computation duration with job cap (cap acts as ceiling)
  if (jobCap && compDuration) {
    return Math.min(jobCap, compDuration);
  }
  return jobCap || compDuration || null;
}

/**
 * Determines effective timeout in milliseconds based on job type and options.
 * - Standard jobs: 5-minute timeout (300,000 ms) unless overridden by options.timeoutMs
 * - Long compute jobs: exempt from 5-minute limit. Uses explicit jobCapMs/timeoutMs or env vars if provided, otherwise 0 (unlimited/runner-bound).
 * 
 * @param {object|boolean|number} [options]
 * @returns {number} Effective timeout in ms (0 = no timeout)
 */
function getEffectiveTimeout(options = {}) {
  let isLongCompute = false;
  let timeoutMs = null;
  let jobCapMs = null;

  if (typeof options === 'boolean') {
    isLongCompute = options;
  } else if (typeof options === 'number') {
    timeoutMs = options;
  } else if (options && typeof options === 'object') {
    if (options.isLongCompute !== undefined) isLongCompute = Boolean(options.isLongCompute);
    if (options.timeoutMs !== undefined) timeoutMs = options.timeoutMs;
    if (options.jobCapMs !== undefined) jobCapMs = options.jobCapMs;
    if (options.jobCap !== undefined) jobCapMs = options.jobCap;
  }

  if (isLongCompute) {
    if (timeoutMs && timeoutMs > 0) {
      return timeoutMs;
    } else if (jobCapMs && jobCapMs > 0) {
      return jobCapMs;
    } else if (process.env.LONG_COMPUTE_TIMEOUT_MS) {
      return Number(process.env.LONG_COMPUTE_TIMEOUT_MS);
    } else if (process.env.JOB_CAP_MS) {
      return Number(process.env.JOB_CAP_MS);
    } else {
      return 0; // Completely exempt from 5-minute timeout limit
    }
  } else {
    return (timeoutMs && timeoutMs > 0) ? timeoutMs : 5 * 60 * 1000;
  }
}

/**
 * Executes a shell command directly in WORKDIR without LLM/dsh.
 * Used for tasks that need actual code execution (scripts, tests, builds).
 * Jobs explicitly marked as long compute are exempt from the 5-minute timeout limit.
 * 
 * @param {string} command - The shell command to execute
 * @param {object|boolean|number} [options] - Options object, boolean isLongCompute, or number timeoutMs
 * @param {boolean} [options.isLongCompute=false] - Whether job is marked as long compute (exempts from 5-min limit)
 * @param {number} [options.timeoutMs] - Explicit timeout in ms. If omitted and isLongCompute=true, no timeout is applied
 * @param {number} [options.jobCapMs] - Upper job cap in ms (defaults to env.JOB_CAP_MS or env.LONG_COMPUTE_TIMEOUT_MS)
 * @returns {Promise<{success: boolean, stdout: string, stderr: string, exitCode: number}>}
 */
async function runCommand(command, options = {}) {
  const effectiveTimeout = getEffectiveTimeout(options);

  return await new Promise((resolve) => {
    const child = spawn('bash', ['-c', command], {
      cwd: options.cwd || WORKDIR,
      env: { ...process.env, ...(options.env || {}) },
    });
    
    let stdout = '';
    let stderr = '';
    
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { if (stderr.length < 10000) stderr += d; });
    
    // Timeout enforcement: only armed if effectiveTimeout > 0.
    // Long compute jobs are exempt from the standard 5-minute limit.
    let timer = null;
    if (effectiveTimeout > 0) {
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        const timeoutMinutes = Math.round(effectiveTimeout / 60000);
        resolve({
          success: false,
          stdout,
          stderr: stderr + `\n[TIMEOUT] Command killed after ${timeoutMinutes > 0 ? timeoutMinutes + ' minutes' : effectiveTimeout + 'ms'}`,
          exitCode: -1
        });
      }, effectiveTimeout);
    }
    
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        success: code === 0,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        exitCode: code
      });
    });
    
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({
        success: false,
        stdout: '',
        stderr: err.message,
        exitCode: -1
      });
    });
  });
}

/**
 * Saves stderr and partial results as partial artifacts (not complete results).
 * Writes structured JSON metadata, raw stderr log, and partial stdout into CHECKPOINT_DIR.
 *
 * @param {string|number} taskId - Task ID
 * @param {object} data - Partial execution details { stdout, stderr, exitCode, jobCapMs, command, metadata }
 * @param {object} [options] - Additional options
 * @returns {Promise<{isPartial: boolean, status: string, jsonPath: string, stderrPath: string, stdoutPath: string|null, checkpointFiles: string[]}>}
 */
async function savePartialArtifact(taskId, data = {}, options = {}) {
  const dir = options.checkpointDir || CHECKPOINT_DIR;
  await mkdir(dir, { recursive: true });

  const timestamp = new Date().toISOString();
  const safeTaskId = String(taskId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');

  const jsonFileName = `task-${safeTaskId}-partial.json`;
  const stderrFileName = `task-${safeTaskId}-stderr.log`;
  const stdoutFileName = `task-${safeTaskId}-partial-stdout.log`;

  const jsonPath = path.join(dir, jsonFileName);
  const stderrPath = path.join(dir, stderrFileName);
  const stdoutPath = data.stdout ? path.join(dir, stdoutFileName) : null;

  // CLOUD-MAINT-c-e, 2026-10-09: partial artifacts are written to disk AND
  // then committed+pushed to origin by uploadTaskCheckpointsAndArtifacts
  // below - that made them the one remaining channel where a real credential
  // in raw command/model output (an env dump, a provider error body) could
  // travel from a child process's stderr straight into a public-ish git
  // repo, bypassing redactSecrets entirely. Redact at write time, same
  // shapes as everywhere else. Non-secret content (error text, progress
  // markers like "[TIMEOUT]") passes through untouched - the contract
  // suite's partial-artifact assertions all check non-secret substrings
  // and stay green.
  // 1. Write stderr log, redacted before it ever touches disk
  const stderrContent = redactSecrets(String(data.stderr || '(no stderr captured)'));
  await writeFile(stderrPath, stderrContent, 'utf-8');

  // 2. Write partial stdout log if present (same redaction)
  const stdoutContent = redactSecrets(String(data.stdout || ''));
  if (stdoutPath && data.stdout) {
    await writeFile(stdoutPath, stdoutContent, 'utf-8');
  }

  // 3. Scan existing checkpoint files in dir
  let checkpointFiles = [];
  try {
    const entries = await readdir(dir);
    checkpointFiles = entries.filter(f => f.startsWith(`task-${safeTaskId}`) || f.endsWith('.ckpt') || f.endsWith('.pt') || f.includes('checkpoint'));
  } catch {}

  // 4. Write structured partial artifact JSON metadata
  const artifactPayload = {
    task_id: taskId,
    status: 'partial',
    is_partial: true,
    is_complete: false,
    timestamp,
    exit_code: data.exitCode ?? -1,
    job_cap_ms: data.jobCapMs ?? null,
    command: data.command ? redactSecrets(String(data.command)) : null,
    stderr: stderrContent.slice(0, 10000),
    stderr_file: stderrFileName,
    stdout_preview: stdoutContent.slice(0, 10000),
    stdout_file: stdoutFileName,
    checkpoint_files: checkpointFiles,
    metadata: data.metadata || {}
  };

  await writeFile(jsonPath, JSON.stringify(artifactPayload, null, 2), 'utf-8');
  console.log(`[${new Date().toISOString()}] CHECKPOINT: saved partial artifact to ${jsonPath} and stderr to ${stderrPath}`);

  return {
    isPartial: true,
    status: 'partial',
    jsonPath,
    stderrPath,
    stdoutPath,
    checkpointFiles
  };
}

/**
 * Uploads/pushes checkpoints and artifacts to origin git repository or artifact storage.
 * Handles both complete artifacts and partial checkpoint artifacts.
 *
 * @param {string|number} taskId - Task ID
 * @param {object} [options]
 * @param {boolean} [options.isPartial=false] - Whether these are partial artifacts
 * @param {string} [options.workdir] - Target working directory (defaults to WORKDIR)
 * @returns {Promise<boolean>}
 */
async function uploadTaskCheckpointsAndArtifacts(taskId, options = {}) {
  const isPartial = Boolean(options.isPartial);
  const targetDir = options.workdir || WORKDIR;
  const dir = options.checkpointDir || CHECKPOINT_DIR;
  // Files this function itself copied into targetDir/checkpoints - the only
  // paths it is allowed to stage in addition to the task's own manifest.
  const copiedFiles = [];

  try {
    // If checkpoint directory exists and is outside targetDir, copy checkpoint files to targetDir/checkpoints
    if (existsSync(dir)) {
      const rel = path.relative(targetDir, dir);
      const isInsideTarget = !rel.startsWith('..') && !path.isAbsolute(rel);
      if (!isInsideTarget) {
        const destDir = path.join(targetDir, "checkpoints");
        await mkdir(destDir, { recursive: true });
        const cpFiles = await readdir(dir);
        const copiedFiles = [];
        for (const f of cpFiles) {
          const srcFile = path.join(dir, f);
          const destFile = path.join(destDir, f);
          try {
            const content = await readFile(srcFile);
            await writeFile(destFile, content);
            copiedFiles.push(f);
          } catch {}
        }
      }
    }

    const status = execSync("git status --porcelain", { cwd: targetDir, stdio: "pipe" }).toString().trim();
    if (!status) {
      console.log(`[${new Date().toISOString()}] ARTIFACT_UPLOAD: no changes in ${targetDir}, skipping push`);
      return true;
    }

    // PUSH-AFTER-ACCEPTANCE (2026-11-10): this path used to `git add -A`, write a
    // machine message ("task N (partial checkpoint/artifact): ?? notes/") and push
    // right here - the SECOND unguarded push, and while the row still said
    // 'выполняется'. It now stages exactly what this job produced (the checkpoint
    // files it just copied, plus the task's own manifest) and commits LOCALLY
    // only: the push belongs to the acceptance gate in run(). Once this commit
    // exists, stageTaskArtifacts sees a clean tree with HEAD moved, parks the
    // task in 'ждёт_приёмки', and pushes after the founder accepts.
    const manifest = [
      ...copiedFiles.map((f) => `checkpoints/${f}`),
      ...existingFilesIn(artifactFileList(options.taskText || "", options.resultText || ""), targetDir),
    ];
    const { staged } = stageFilesFromManifest(manifest, targetDir);
    const stagedNow = execSync("git diff --cached --name-only", { cwd: targetDir, stdio: "pipe" }).toString().trim();
    if (!stagedNow) {
      // COMMIT-VERIFICATION FIX 1, the same rule as the main path: a dirty tree
      // is not evidence, and a commit is not made from an unnamed file set.
      // Returning false here is honest - this flag is informational, and
      // run()'s own gate is what decides the verdict.
      console.log(`[${new Date().toISOString()}] ARTIFACT_UPLOAD: the work tree has ${status.split(SPLIT_NL).length} change(s) but the manifest matched no existing file - nothing staged, nothing committed, nothing pushed`);
      return false;
    }
    const sha = commitTaskArtifacts(options.taskText || "", taskId, targetDir);
    const { branch: branchNow } = currentBranchAndHead(targetDir);
    console.log(`[${new Date().toISOString()}] ARTIFACT_UPLOAD: committed ${stagedNow.split(SPLIT_NL).length} file(s) from the manifest as ${sha.slice(0, 8)} ("task ${taskId}: ${briefTitle(options.taskText || "")}")${branchNow ? ` on ${branchNow} - local only, the acceptance gate pushes it` : " - HEAD is detached, so the commit is local and unbranchable"}`);
    return true;
  } catch (err) {
    // CLOUD-MAINT-c-e: git push failures echo the remote URL, and in CI that
    // URL is routinely built from REPO_TOKEN - redact before printing.
    console.log(`[${new Date().toISOString()}] ARTIFACT_UPLOAD: FAILED - ${redactSecrets(err.message)}`);
    return false;
  }
}

/**
 * CLOUD-PUSH-UPSTREAM, 2026-11-05: push a branch, creating it on the remote
 * when the remote does not have it yet.
 *
 * The real defect (task 155, second reason it failed next to the 401): a
 * brief named its branch "s14-fractal-research"; dsh created that branch
 * locally on the runner, but the remote never had it. The old sequence was
 * unconditionally `git pull --rebase origin <branch>` followed by
 * `git push origin <branch>`, and `pull --rebase` dies with "couldn't find
 * remote ref" on a branch the remote does not have. That exception left the
 * push helper, was caught one level up as a plain failure, and took the
 * whole task down - for pure bookkeeping that had nothing to do with the
 * task's own work.
 *
 * Why not "or push to main" as the founder's brief offered as an
 * alternative: "ONE TASK, ONE BRANCH" (GHQ4, plexus-doc's own AGENTS.md)
 * says a branch named in the brief is a constraint, not a suggestion.
 * Silently publishing a task's work to main when it asked for its own
 * branch is the worse failure. Creating the branch on the remote keeps the
 * named destination AND unblocks the push.
 *
 * `git ls-remote --heads` is the only reliable way to ask the remote
 * directly whether it has the ref; it is one cheap call and does not
 * create anything as a side effect.
 *
 * @param {string} branch - non-empty, validated branch name
 * @param {string} dir - git working directory
 */
async function pushBranch(branch, dir) {
  // Branch names reach a shell command here, so refuse anything that is not
  // a safe ref. Defence in depth on top of checkoutTaskBranch's own regex.
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(String(branch))) {
    throw new Error(`pushBranch: refusing unsafe branch name ${JSON.stringify(String(branch)).slice(0, 40)}`);
  }
  let remoteHasIt = true;
  try {
    const heads = execSync(`git ls-remote --heads origin ${branch}`, { cwd: dir, stdio: "pipe" }).toString();
    remoteHasIt = heads.trim().length > 0;
  } catch (err) {
    // Could not reach the remote to ask. Fall through to the rebase path,
    // whose own error is reported below - do not mask a real outage as
    // "branch missing".
    console.log(`[${new Date().toISOString()}] push: could not ask remote about ${branch} (${redactSecrets(err.message)}), assuming it exists`);
  }

  if (remoteHasIt) {
    execSync(`git pull --rebase origin ${branch}`, { cwd: dir, stdio: "pipe" });
    execSync(`git push origin ${branch}`, { cwd: dir, stdio: "pipe" });
    return "pushed";
  }

  execSync(`git push -u origin ${branch}`, { cwd: dir, stdio: "pipe" });
  console.log(`[${new Date().toISOString()}] push: branch ${branch} did not exist on origin - created upstream with 'git push -u origin ${branch}' (nothing to rebase onto)`);
  return "created";
}

/**
 * Locates the latest checkpoint or partial artifact file for a task to support resume.
 *
 * @param {string|number} taskId - Task ID
 * @param {object} [options]
 * @param {string} [options.checkpointDir] - Directory containing checkpoints
 * @param {number|string} [options.resumeFrom] - Alternative task ID to resume from
 * @returns {Promise<{path: string, filename: string, isPartial: boolean, data: object|null, mtime: Date}|null>}
 */
async function findLatestCheckpoint(taskId, options = {}) {
  const dir = options.checkpointDir || CHECKPOINT_DIR;
  if (!existsSync(dir)) return null;

  const targetId = options.resumeFrom || taskId;
  const safeId = targetId ? String(targetId).replace(/[^a-zA-Z0-9_-]/g, '_') : null;

  try {
    const files = await readdir(dir);
    if (!files || files.length === 0) return null;

    const candidates = [];
    for (const file of files) {
      const fullPath = path.join(dir, file);
      let isTarget = !safeId;
      if (safeId) {
        const targetPattern = new RegExp(`(^|[^0-9a-zA-Z])${safeId}([^0-9a-zA-Z]|$)`, 'i');
        isTarget = file.includes(`task-${safeId}`) || file.includes(`task_${safeId}`) || targetPattern.test(file);
      }
      const isLog = file.endsWith('.log') || file.endsWith('.txt');
      const isCheckpoint = (
        file.endsWith('.json') ||
        file.endsWith('.ckpt') ||
        file.endsWith('.pt') ||
        file.endsWith('.h5') ||
        file.endsWith('.bin') ||
        file.endsWith('.parquet') ||
        file.includes('checkpoint') ||
        file.includes('partial')
      ) && !isLog;

      if (isCheckpoint && isTarget) {
        try {
          const st = await stat(fullPath);
          if (st.isFile()) {
            candidates.push({ file, path: fullPath, mtime: st.mtime });
          }
        } catch {}
      }
    }

    if (candidates.length === 0) return null;

    candidates.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
    const latest = candidates[0];

    let data = null;
    let isPartial = !latest.file.includes('complete');

    if (latest.file.endsWith('.json')) {
      try {
        const raw = await readFile(latest.path, 'utf-8');
        data = JSON.parse(raw);
        if (data.is_partial !== undefined) {
          isPartial = Boolean(data.is_partial);
        } else if (data.is_complete !== undefined) {
          isPartial = !Boolean(data.is_complete);
        } else if (data.status) {
          isPartial = data.status === 'partial';
        }
      } catch {}
    }

    return {
      path: latest.path,
      filename: latest.file,
      mtime: latest.mtime,
      isPartial,
      data
    };
  } catch (err) {
    console.log(`[${new Date().toISOString()}] CHECKPOINT: error finding checkpoint in ${dir}: ${redactSecrets(err.message)}`);
    return null;
  }
}

/**
 * Executes a long compute job resuming from a previous checkpoint or partial artifact.
 *
 * @param {string} command - Shell command to resume
 * @param {object} [task] - Task object from database
 * @param {string} [text] - Task text/prompt
 * @param {object} [options] - Additional options
 * @returns {Promise<{success: boolean, message: string, exitCode: number, stdout: string, stderr: string, isResume: boolean, checkpoint: object|null}>}
 */
async function executeResume(command, task = null, text = '', options = {}) {
  const taskId = task?.id || process.env.TASK_ID || 'compute';
  const checkpointDir = options.checkpointDir || CHECKPOINT_DIR;
  console.log(`[${new Date().toISOString()}] RESUME: initiating resume execution for task ${taskId}`);

  const resumeTarget = task?.resume_from || options.resumeFrom || extractResumeFrom(task, text);
  const checkpoint = await findLatestCheckpoint(taskId, {
    checkpointDir: checkpointDir,
    resumeFrom: resumeTarget
  });

  const envOverrides = {
    IS_RESUME: "true",
    RESUME_TASK_ID: String(taskId),
  };

  if (checkpoint) {
    console.log(`[${new Date().toISOString()}] RESUME: found checkpoint at ${checkpoint.path} (mtime ${checkpoint.mtime.toISOString()}, partial=${checkpoint.isPartial})`);
    process.env.RESUME_CHECKPOINT = checkpoint.path;
    process.env.CHECKPOINT_PATH = checkpoint.path;
    process.env.IS_RESUME = "true";
    envOverrides.RESUME_CHECKPOINT = checkpoint.path;
    envOverrides.CHECKPOINT_PATH = checkpoint.path;
    if (checkpoint.data && typeof checkpoint.data === 'object') {
      envOverrides.RESUME_METADATA = JSON.stringify(checkpoint.data);
    }
  } else {
    console.log(`[${new Date().toISOString()}] RESUME: no previous checkpoint file found in ${checkpointDir}, starting from initial state`);
    process.env.IS_RESUME = "true";
  }

  const computeResult = await executeLongCompute(command, task, text, {
    ...options,
    checkpointDir: checkpointDir,
    isResume: true,
    checkpoint: checkpoint,
    env: { ...envOverrides, ...(options.env || {}) }
  });

  return {
    ...computeResult,
    isResume: true,
    checkpoint: checkpoint
  };
}

/**
 * Checks and ensures correct tree completion when jobs are completed or resumed.
 * When all siblings of a parent task reach 'готова', updates the parent task status to 'готова'
 * and records completion metadata.
 *
 * @param {string|number} taskId - Current task ID
 * @param {object} [task] - Current task object
 * @param {object} [db=client] - Database client
 * @returns {Promise<{treeComplete: boolean, parentId?: number|string, totalSiblings?: number, completedSiblings?: number, reason?: string, error?: string}>}
 */
async function checkTreeCompletion(taskId, task = null, db = client) {
  if (!db) return { treeComplete: false, reason: "no_db" };
  if (!task && taskId) {
    try {
      const res = await db.execute({ sql: "SELECT * FROM tasks WHERE id = ?", args: [taskId] });
      task = res?.rows?.[0] || null;
    } catch {}
  }
  const content = task?.text || "";
  const info = extractParentAndSiblingInfo(task, content);

  if (!info || !info.parentId) {
    try {
      const childrenRes = await db.execute({
        sql: `SELECT id, status, text, result, blocked_reason FROM tasks WHERE text LIKE ? OR text LIKE ? /* parent:${taskId} */`,
        args: [`%parent:${taskId}]%`, `%parent:${taskId}%`]
      });
      const children = childrenRes.rows || [];
      if (children.length > 0) {
        // Check acceptance criteria: all children 'готова' AND no FAIL/NOT/провал in results
        // Blocked is a separate axis (blocked_reason), not a status value - check blocked_reason
        const allDone = children.every(r => r.status === 'готова');
        const anyPartial = children.some(r => r.status === 'partial');
        const anyFailed = children.some(r => r.status === 'провал' || r.blocked_reason);
        
        // Check results for failure indicators (case-insensitive)
        const failPatterns = /FAIL|NOT|провал/i;
        const anyResultHasFailure = children.some(r => r.result && failPatterns.test(r.result));
        
        // Check for 'отменена' status
        const anyCancelled = children.some(r => r.status === 'отменена');
        
        // Check if any failed/cancelled child is missing a retry indicator
        // Parent stays 'выполняется' if any child has failure in result or failed/cancelled without retry
        const failedOrCancelled = children.filter(r => r.status === 'провал' || r.blocked_reason || r.status === 'отменена');
        const anyFailedOrCancelledWithoutRetry = failedOrCancelled.some(r => {
          const text = (r.text || '') + ' ' + (r.result || '');
          return !(/\[(?:iteration|retry|attempt):\s*\d+\]/i.test(text) || /(?:iteration|retry|attempt)\s*#?\s*\d+/i.test(text));
        });
        
        const parentShouldWait = anyResultHasFailure || anyFailedOrCancelledWithoutRetry;
        
        if (allDone && !parentShouldWait) {
          const completionNote = `ДЕРЕВО ЗАДАЧ ЗАВЕРШЕНО: все ${children.length} подзадач выполнены успешно (подзадачи: ${children.map(c => c.id).join(', ')})`;
          await db.execute({
            sql: "UPDATE tasks SET status = 'готова', result = ? WHERE id = ?",
            args: [completionNote, taskId]
          });
          console.log(`[${new Date().toISOString()}] TREE_COMPLETION: parent task ${taskId} marked 'готова' (all ${children.length} subtasks done, acceptance passed)`);
          return {
            treeComplete: true,
            parentId: taskId,
            totalSiblings: children.length,
            completedSiblings: children.length
          };
        }
        // Parent stays 'выполняется' if acceptance criteria not met
        if (allDone && parentShouldWait) {
          console.log(`[${new Date().toISOString()}] TREE_COMPLETION: parent task ${taskId} stays 'выполняется' (acceptance failed: resultFailure=${anyResultHasFailure}, failedOrCancelled=${anyFailed || anyCancelled}, anyWithoutRetry=${anyFailedOrCancelledWithoutRetry})`);
        }
        return {
          treeComplete: false,
          parentId: taskId,
          totalSiblings: children.length,
          completedSiblings: children.filter(c => c.status === 'готова').length,
          anyPartial,
          anyFailed,
          anyResultHasFailure,
          anyCancelled,
          anyFailedOrCancelledWithoutRetry
        };
      }
    } catch (err) {
      console.log(`[${new Date().toISOString()}] TREE_COMPLETION: parent check error: ${redactSecrets(err.message)}`);
    }
    return { treeComplete: false, reason: "not_in_tree" };
  }

  const parentId = info.parentId;
  const expectedTotal = info.total;

  try {
    const sibRes = await db.execute({
      sql: `SELECT id, status, text, result, blocked_reason FROM tasks WHERE text LIKE ? OR text LIKE ? /* parent:${parentId} */`,
      args: [`%parent:${parentId}]%`, `%parent:${parentId}%`]
    });

    const siblings = sibRes.rows || [];
    if (siblings.length === 0) {
      return { treeComplete: false, parentId, reason: "no_siblings_found" };
    }

    const totalCount = expectedTotal || siblings.length;
    const completedSiblings = siblings.filter(s => s.status === 'готова');
    const partialSiblings = siblings.filter(s => s.status === 'partial');
    // Blocked is a separate axis (blocked_reason), not a status value
    const failedSiblings = siblings.filter(s => s.status === 'провал' || s.blocked_reason);
    const cancelledSiblings = siblings.filter(s => s.status === 'отменена');
    const pendingSiblings = siblings.filter(s => s.status === 'ожидает' || s.status === 'выполняется');

    const isAllCompleted = siblings.length >= totalCount && completedSiblings.length === siblings.length;

    // Check acceptance criteria: all siblings 'готова' AND no FAIL/NOT/провал in results
    // Check results for failure indicators (case-insensitive)
    const failPatterns = /FAIL|NOT|провал/i;
    const anyResultHasFailure = siblings.some(r => r.result && failPatterns.test(r.result));

    // Check if any failed/cancelled sibling is missing a retry indicator
    const failedOrCancelled = siblings.filter(r => r.status === 'провал' || r.blocked_reason || r.status === 'отменена');
    const anyFailedOrCancelledWithoutRetry = failedOrCancelled.some(r => {
      const text = (r.text || '') + ' ' + (r.result || '');
      return !(/\[(?:iteration|retry|attempt):\s*\d+\]/i.test(text) || /(?:iteration|retry|attempt)\s*#?\s*\d+/i.test(text));
    });

    // Parent stays 'выполняется' if any sibling has failure in result or failed/cancelled without retry
    const parentShouldWait = anyResultHasFailure || anyFailedOrCancelledWithoutRetry;

    if (isAllCompleted && !parentShouldWait) {
      console.log(`[${new Date().toISOString()}] TREE_COMPLETION: all ${siblings.length} siblings for parent ${parentId} are 'готова'. Marking parent complete.`);
      const parentNote = `ДЕРЕВО ЗАДАЧ ЗАВЕРШЕНО: все ${siblings.length} подзадач выполнены успешно (подзадачи: ${siblings.map(s => s.id).join(', ')})`;

      await db.execute({
        sql: "UPDATE tasks SET status = 'готова', result = ? WHERE id = ?",
        args: [parentNote, parentId]
      });

      return {
        treeComplete: true,
        parentId,
        totalSiblings: siblings.length,
        completedSiblings: completedSiblings.length,
        siblings: siblings.map(s => ({ id: s.id, status: s.status }))
      };
    }
    // Parent stays 'выполняется' if acceptance criteria not met
    if (isAllCompleted && parentShouldWait) {
      console.log(`[${new Date().toISOString()}] TREE_COMPLETION: parent task ${parentId} stays 'выполняется' (acceptance failed: resultFailure=${anyResultHasFailure}, failedOrCancelled=${failedSiblings.length > 0 || cancelledSiblings.length > 0}, anyWithoutRetry=${anyFailedOrCancelledWithoutRetry})`);
    } else {
      console.log(`[${new Date().toISOString()}] TREE_COMPLETION: tree for parent ${parentId} not yet complete (${completedSiblings.length}/${siblings.length} completed, ${partialSiblings.length} partial, ${pendingSiblings.length} pending, ${failedSiblings.length} failed, ${cancelledSiblings.length} cancelled)`);
    }
    return {
      treeComplete: false,
      parentId,
      totalSiblings: siblings.length,
      completedSiblings: completedSiblings.length,
      partialCount: partialSiblings.length,
      pendingCount: pendingSiblings.length,
      failedCount: failedSiblings.length,
      cancelledCount: cancelledSiblings.length,
      anyResultHasFailure,
      anyFailedOrCancelledWithoutRetry
    };
  } catch (err) {
    console.log(`[${new Date().toISOString()}] TREE_COMPLETION: error: ${redactSecrets(err.message)}`);
    return { treeComplete: false, parentId, error: redactSecrets(err.message) };
  }
}

/**
 * When a triage-split subtask dies a terminal death, its LATER SIBLINGS are
 * skipped - not cancelled, not removed, not re-ordered.
 *
 * History, because this function changed its mind twice and both answers are
 * on record:
 *
 * CLOUD-SIB-FATAL, 2026-11-05 (S14): task 155 died with AUTH 401 and 156/157
 * sat in 'ожидает' forever - the guard kept refusing them and nothing recorded
 * why. That fix CANCELLED the waiting tail: the row became 'отменена' with a
 * recorded blocked_reason. It worked, and it also invented a lie: 'отменена'
 * means "somebody deliberately cancelled this task", and nobody cancelled
 * anything - a predecessor's death did it. It also hid the chain state from
 * the tree-completion accounting and left the founder with nothing to restart.
 *
 * 2026-11-23 (B1): a harness-side failure (artifact guard, manifest preflight,
 * expired acceptance window) stopped cancelling - "no result was produced" is
 * not the task's death.
 *
 * 2026-11-24 (founder's brief, defect 1): even a genuine terminal death no
 * longer cancels. The reference contour is the LOCAL queue (queue.sh
 * sibling-order guard, ~3650-3700): when a predecessor is dead the successor
 * is skipped from the pass (`continue`) and its line stays in the queue - the
 * branch waits for the owner to restart the parent. The cloud now does the
 * same: the row stays 'ожидает', the order guard keeps skipping it on every
 * pass, and the only thing written here is the LOG plus the escalation the
 * owner receives. No status write, no blocked_reason: blocking is the order
 * guard's job, and a blocked_reason on a waiting row would make that row's own
 * future death look terminal (isRetryableFailureTask).
 *
 * What this still does NOT do: loosen siblingOrderOk so a terminal predecessor
 * lets a later sibling RUN. tests/cloud_queue_contract.mjs normatively
 * requires "Sibling 2 must be rejected when prior sibling is 'провал'", and
 * that fail-closed rule is deliberate: a sequential chain must not continue
 * past a step that died, because what follows is built on a broken foundation.
 * Skipped is not running, and skipped is what the local queue does.
 *
 * @param {object} task - the failed task row (needs .text for its marker)
 * @param {import("@libsql/client").Client} client
 * @returns {Promise<{parentId: string|null, waiting: number[]}>} ids that stay
 *   'ожидает' behind the dead predecessor (an empty list means nothing waited)
 */
async function blockDependentSiblings(task, client) {
  const parentId = null;
  let waiting = [];
  try {
    // Defense in depth: only a TERMINAL death freezes a chain.
    //
    // RETRY-BUDGET, 2026-11-06 widened the meaning of 'провал': it is now
    // ALSO a retryable verdict (provider hiccup, retry budget unspent), and
    // the dispatcher will bring that task back. Cancelling its siblings then
    // would be a disaster - the predecessor is coming back healthy, most
    // likely with nothing more than a corrected key, and the chain should
    // still be waiting for it.
    //
    // Terminal now means exactly two things:
    //   'провал_фатальный'  - the task's own defect, or a spent retry budget
    //   'провал' with retry_budget_exhausted - same verdict, belt and braces
    //                        in case the status was written by an older build
    // Everything else ('ожидает', 'partial', a retryable 'провал') is a
    // task that is coming back, and its chain must keep waiting.
    const meta = parseTaskMetadata(task);
    const stillRetryable = task.status === 'провал' && isRetryableFailureTask({ status: task.status, metadata: task.metadata, blocked_reason: task.blocked_reason });
    // B1 (founder's brief 2026-11-23, incident 193-202): a failure the HARNESS
    // owns is not the task's own death and must not freeze its chain. An
    // ARTIFACT-GUARD verdict, a MISSING-MANIFEST preflight refusal and an
    // expired acceptance window all mean "no result was produced", not "this
    // task cannot work" - cancelling the waiting tail on that basis destroyed
    // the 194-199 chain. Such a row keeps its dependents in 'ожидает'.
    const harnessOutcome = isHarnessSideFailure(task.result || task.message || "");
    if (harnessOutcome) {
      console.log(`[${new Date().toISOString()}] SIB_CASCADE: task ${task.id} failed on the harness side (${harnessOutcome}) - its sibling chain stays in 'ожидает', no cascade`);
      return { parentId: null, waiting };
    }
    const terminal = task.status === 'провал_фатальный'
      || Boolean(task.blocked_reason)
      || (task.status === 'провал' && !stillRetryable);
    if (!terminal) {
      console.log(`[${new Date().toISOString()}] SIB_CASCADE: task ${task.id} is '${task.status}' (retry_count=${meta.retry_count || 0}) - not terminal, leaving its sibling chain to wait`);
      return { parentId: null, waiting };
    }
    const sib = parseSiblingMarker(task.text);
    if (!sib) return { parentId: null, waiting };

    const dependents = await client.execute({
      // Same parent, same total, still waiting. 'parent:' is anchored to the
      // marker's closing bracket so a mention inside prose cannot match.
      sql: `SELECT id, text FROM tasks WHERE status = 'ожидает' AND text LIKE ?`,
      args: [`%[SIB %/${sib.total} parent:${sib.parentId}]%`],
    });

    const reason = `предшественник/родственник ${task.id} остановлен окончательно (${task.status}, причина: ${meta.last_failure_reason || 'n/a'}, попыток: ${meta.retry_count || 0}): ${String(task.result || '').split('\n')[0].slice(0, 120)}. Цепочка заморожена - перезапустить родителя`;
    for (const dep of dependents.rows || []) {
      // Never touch the task that just failed itself (it is 'провал', not
      // 'ожидает', so it cannot be selected by this query - asserted here
      // rather than trusted).
      if (String(dep.id) === String(task.id)) continue;
      // 2026-11-24 (founder's brief, defect 1): the row STAYS 'ожидает'.
      // Nothing is written: the order guard already skips it on every pass,
      // which is exactly what the local queue does with the same situation,
      // and a 'отменена' here would claim a decision nobody made.
      waiting.push(dep.id);
      console.log(`[${new Date().toISOString()}] SIB_CASCADE: task ${dep.id} stays 'ожидает' - its order chain is behind ${task.id}, which died terminally; the order guard skips it until the owner restarts the parent`);
    }
    if (waiting.length > 0) {
      console.log(`[${new Date().toISOString()}] SIB_CASCADE: ${waiting.length} dependent task(s) of parent ${sib.parentId} wait in 'ожидает' after ${task.id} failed - nothing cancelled, the owner restarts the parent (reason: ${reason})`);
    }
    return { parentId: sib.parentId, waiting };
  } catch (err) {
    console.log(`[${new Date().toISOString()}] SIB_CASCADE: error: ${redactSecrets(err.message)}`);
    return { parentId, waiting };
  }
}

/**
 * Separate compute path for executing long compute jobs with extended duration per agreed job cap.
 * Exempt from the 5-minute timeout limit of standard jobs.
 * Saves stderr and partial results as partial artifacts (not complete results) on failure/timeout.
 * 
 * @param {string} command - Shell command to execute
 * @param {object} [task] - Task object from database
 * @param {string} [text] - Task text
 * @param {object} [options] - Additional execution options
 * @returns {Promise<{success: boolean, message: string, exitCode: number, stdout: string, stderr: string, isLongCompute: boolean, jobCapMs: number|null, partial?: boolean, partialArtifacts?: object}>}
 */
/**
 * Atomically claims a task by updating its status to 'выполняется'
 * ONLY if its current status in the database matches expectedStatus.
 * Compare-and-swap semantics prevent race conditions between concurrent workers.
 *
 * @param {number|string} taskId - Target task ID
 * @param {string} expectedStatus - Expected current status (e.g. 'ожидает' or 'partial')
 * @param {string} [runId] - GitHub Actions run ID or runner ID
 * @param {object} [db] - Database client
 * @returns {Promise<boolean>} true if claimed successfully (1 row affected), false otherwise
 */
async function claimTask(taskId, expectedStatus, runId = process.env.GITHUB_RUN_ID, db = client) {
  const claimRes = await db.execute({
    sql: "UPDATE tasks SET status = ?, actions_run_id = ? WHERE id = ? AND status = ?",
    args: ["выполняется", runId || null, taskId, expectedStatus]
  });
  return Boolean(claimRes.rowsAffected && claimRes.rowsAffected > 0);
}

async function executeLongCompute(command, task = null, text = '', options = {}) {
  const taskId = task?.id || process.env.TASK_ID || 'compute';
  const jobCapMs = options.jobCapMs || options.jobCap || extractJobCap(task, text) || null;
  const isResume = Boolean(options.isResume || isResumeJob(task, text));
  const checkpointDir = options.checkpointDir || CHECKPOINT_DIR;
  let checkpoint = options.checkpoint || null;

  if (isResume && !checkpoint) {
    const resumeTarget = task?.resume_from || options.resumeFrom || extractResumeFrom(task, text);
    checkpoint = await findLatestCheckpoint(taskId, {
      checkpointDir: checkpointDir,
      resumeFrom: resumeTarget
    });
    if (checkpoint) {
      console.log(`[${new Date().toISOString()}] COMPUTE_PATH: resuming from checkpoint ${checkpoint.path}`);
      process.env.RESUME_CHECKPOINT = checkpoint.path;
      process.env.CHECKPOINT_PATH = checkpoint.path;
      process.env.IS_RESUME = "true";
    }
  }

  console.log(`[${new Date().toISOString()}] COMPUTE_PATH: executing long compute job${isResume ? ' (resumed)' : ''} (jobCapMs=${jobCapMs ? jobCapMs + 'ms' : 'unlimited/runner-bound'})`);
  
  try {
    await mkdir(checkpointDir, { recursive: true });
  } catch {}

  const env = {
    ...(options.env || {})
  };
  if (isResume) {
    env.IS_RESUME = "true";
    if (checkpoint?.path) {
      env.RESUME_CHECKPOINT = checkpoint.path;
      env.CHECKPOINT_PATH = checkpoint.path;
    }
  }

  const cmdResult = await runCommand(command, {
    isLongCompute: true,
    jobCapMs: jobCapMs,
    timeoutMs: options.timeoutMs,
    cwd: options.cwd || WORKDIR,
    env: env
  });

  if (cmdResult.success) {
    let compArtifact = null;
    try {
      // CLOUD-MAINT-c-e: same write-time redaction as savePartialArtifact -
      // the "complete" artifact is also committed+pushed to origin by
      // uploadTaskCheckpointsAndArtifacts, so raw output must not reach the
      // file. The in-memory return value keeps the raw cmdResult (run()'s
      // own result.message redaction at the DB/Telegram boundary still
      // applies on top).
      compArtifact = {
        task_id: taskId,
        status: 'complete',
        is_partial: false,
        is_complete: true,
        exit_code: 0,
        stdout: redactSecrets(cmdResult.stdout),
        stderr: redactSecrets(cmdResult.stderr),
        timestamp: new Date().toISOString(),
        job_cap_ms: jobCapMs,
        is_resume: isResume,
        resumed_from_checkpoint: checkpoint ? checkpoint.path : null
      };
      await writeFile(
        path.join(checkpointDir, `task-${taskId}-complete.json`),
        JSON.stringify(compArtifact, null, 2),
        'utf-8'
      );
    } catch {}

    const uploaded = await uploadTaskCheckpointsAndArtifacts(taskId, {
      isPartial: false,
      checkpointDir: checkpointDir,
      workdir: options.cwd || options.workdir || WORKDIR
    });

    return {
      success: true,
      message: cmdResult.stdout || 'Command executed successfully',
      exitCode: cmdResult.exitCode,
      stdout: cmdResult.stdout,
      stderr: cmdResult.stderr,
      isLongCompute: true,
      isResume,
      checkpoint,
      artifactUploaded: uploaded,
      jobCapMs: jobCapMs
    };
  }

  // Save stderr and partial results as partial artifacts, not as complete results
  console.log(`[${new Date().toISOString()}] COMPUTE_PATH: job did not complete cleanly (exitCode ${cmdResult.exitCode}). Saving stderr and partial results as partial artifacts.`);

  const partialArtifactInfo = await savePartialArtifact(taskId, {
    stdout: cmdResult.stdout,
    stderr: cmdResult.stderr,
    exitCode: cmdResult.exitCode,
    jobCapMs,
    command,
    metadata: {
      is_resume: isResume,
      resumed_from_checkpoint: checkpoint ? checkpoint.path : null
    }
  }, { checkpointDir: checkpointDir });

  const partialUploaded = await uploadTaskCheckpointsAndArtifacts(taskId, {
    isPartial: true,
    checkpointDir: checkpointDir,
    workdir: options.cwd || options.workdir || WORKDIR
  });

  let failureMsg = cmdResult.stderr;
  if (cmdResult.stdout) {
    failureMsg = failureMsg ? `${failureMsg}\n[STDOUT]: ${cmdResult.stdout}` : cmdResult.stdout;
  }

  return {
    success: false,
    partial: true,
    status: 'partial',
    message: `ЧАСТИЧНЫЙ РЕЗУЛЬТАТ (exit ${cmdResult.exitCode}): сохранены частичные артефакты и stderr в ${checkpointDir}.\n${failureMsg || 'Partial execution'}`,
    exitCode: cmdResult.exitCode,
    stdout: cmdResult.stdout,
    stderr: cmdResult.stderr,
    isLongCompute: true,
    isResume,
    checkpoint,
    artifactUploaded: partialUploaded,
    jobCapMs: jobCapMs,
    partialArtifacts: partialArtifactInfo
  };
}

// ZOMBIE-HOTFIX, 2026-11-08: the task the current pass has claimed and not
// yet released. Cleared once its verdict is written (success, failure or
// deferred), so the crash guard only ever releases a row genuinely still stuck.
let activeTaskIdForCrashGuard = null;

/**
 * COMMIT-VERIFICATION (2026-11-09): the ONE place that decides 'готова'.
 *
 * Extracted out of run()'s body so a test can execute it. Until it was a
 * ternary buried inside the run body, the founder's acceptance for this fix -
 * "an empty artifact tree must give 'провал', never 'готова'" - was true by
 * eyeball and impossible to prove by construction. Everything that maps a
 * result object onto a status lives here, in one pure function, no Turso.
 *
 * The invariant it exists to protect: result.success === false can NEVER
 * produce 'готова'. Every path that refuses to accept a task's artifacts
 * (ARTIFACT-GUARD: empty tree, commit not on GitHub) sets success=false and
 * therefore lands in one of the 'провал' verdicts through this function.
 */
/**
 * EXECUTOR-SUCCESS-CLASSIFIER (2026-11-17):
 * Failure markers in task results that distinguish "process exited 0" from "task succeeded".
 * Incident: task id=56 reported "файл не найден" / "file not found" but was marked 'готова'
 * because dsh exited with code 0 (workflow success ≠ task success).
 *
 * Checks for:
 * 1. Empty result (empty string, whitespace, default empty placeholder).
 * 2. Stub-only reports (TODO, TBD, WIP, заглушка, etc.).
 * 3. Failure markers: 'file not found', 'does not exist', 'cannot', 'no such file' (and Russian equivalents).
 *
 * Conservative criterion: when in doubt (e.g. substantial report with explicit PASS/OK verdict
 * or positive completion indicators where a marker is cited as test context/negative test),
 * preserve success and record analysis.
 */
// SUCCESS-CLASSIFIER-b:
const FAILURE_MARKERS = [ // SUCCESS-CLASSIFIER-b:
  "file not found", // SUCCESS-CLASSIFIER-b:
  "does not exist", // SUCCESS-CLASSIFIER-b:
  "no such file", // SUCCESS-CLASSIFIER-b:
  "файл не найден", // SUCCESS-CLASSIFIER-b:
  "не существует", // SUCCESS-CLASSIFIER-b:
  "нет такого файла", // SUCCESS-CLASSIFIER-b:
]; // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
function isStubOnlyReport(text) { // SUCCESS-CLASSIFIER-b:
  if (!text || typeof text !== "string") return true; // SUCCESS-CLASSIFIER-b:
  const trimmed = text.trim(); // SUCCESS-CLASSIFIER-b:
  if (trimmed === "" || trimmed === "(агент ничего не ответил)") return true; // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
  // Strip markdown headings, horizontal rules, and formatting/punctuation // SUCCESS-CLASSIFIER-b:
  const cleaned = trimmed // SUCCESS-CLASSIFIER-b:
    .replace(/^#+\s+.*$/gm, "") // SUCCESS-CLASSIFIER-b:
    .replace(/^[-*_]{3,}$/gm, "") // SUCCESS-CLASSIFIER-b:
    .replace(/[`*_\-#>:.,;!?()[\]]/g, " ") // SUCCESS-CLASSIFIER-b:
    .trim(); // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
  if (cleaned === "") return true; // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
  // Check if remaining tokens are purely stub placeholders // SUCCESS-CLASSIFIER-b:
  const stubTokens = /^(?:todo|tbd|wip|fixme|stub|placeholder|not implemented(?:\s+yet)?|не реализовано|заглушка|черновик|пусто|none|null|n\/a|\s)+$/i; // SUCCESS-CLASSIFIER-b:
  return stubTokens.test(cleaned); // SUCCESS-CLASSIFIER-b:
} // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
function checkResultFailureMarkers(resultText) { // SUCCESS-CLASSIFIER-b:
  // 1. Пустой result (empty or whitespace only) // SUCCESS-CLASSIFIER-b:
  if (!resultText || typeof resultText !== "string" || !resultText.trim() || resultText.trim() === "(агент ничего не ответил)" || resultText.startsWith("empty:")) { // SUCCESS-CLASSIFIER-b:
    return { isFailure: true, reason: "empty result", category: "task_defect", status: "провал" }; // SUCCESS-CLASSIFIER-b:
  } // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
  const trimmed = resultText.trim(); // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
  // 2. Отчёт только из заглушек // SUCCESS-CLASSIFIER-b:
  if (isStubOnlyReport(trimmed)) { // SUCCESS-CLASSIFIER-b:
    return { isFailure: true, reason: "stub-only report", category: "task_defect", status: "провал" }; // SUCCESS-CLASSIFIER-b:
  } // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
  // 3. Маркеры провала в первых 200 символах: 'file not found', 'no such file', 'does not exist' // SUCCESS-CLASSIFIER-b:
  // (A bare word such as "cannot" does not trigger) // SUCCESS-CLASSIFIER-b:
  const first200 = trimmed.slice(0, 200); // SUCCESS-CLASSIFIER-b:
  const markerPatterns = [ // SUCCESS-CLASSIFIER-b:
    { name: "file not found", regex: /\bfile not found\b/i }, // SUCCESS-CLASSIFIER-b:
    { name: "does not exist", regex: /\bdoes not exist\b/i }, // SUCCESS-CLASSIFIER-b:
    { name: "no such file", regex: /\bno such file(?:\s+or\s+directory)?\b/i }, // SUCCESS-CLASSIFIER-b:
    { name: "файл не найден", regex: /(?<![a-zA-Z0-9а-яА-ЯёЁ])файл\s+не\s+найден[а-я]*(?![a-zA-Z0-9а-яА-ЯёЁ])/iu }, // SUCCESS-CLASSIFIER-b:
    { name: "не существует", regex: /(?<![a-zA-Z0-9а-яА-ЯёЁ])не\s+существует(?![a-zA-Z0-9а-яА-ЯёЁ])/iu }, // SUCCESS-CLASSIFIER-b:
    { name: "нет такого файла", regex: /(?<![a-zA-Z0-9а-яА-ЯёЁ])нет\s+такого\s+файла(?![a-zA-Z0-9а-яА-ЯёЁ])/iu }, // SUCCESS-CLASSIFIER-b:
  ]; // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
  let matched = null; // SUCCESS-CLASSIFIER-b:
  for (const item of markerPatterns) { // SUCCESS-CLASSIFIER-b:
    if (item.regex.test(first200)) { // SUCCESS-CLASSIFIER-b:
      matched = item.name; // SUCCESS-CLASSIFIER-b:
      break; // SUCCESS-CLASSIFIER-b:
    } // SUCCESS-CLASSIFIER-b:
  } // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
  if (matched) { // SUCCESS-CLASSIFIER-b:
    // Explicit pass/completion indicators // SUCCESS-CLASSIFIER-b:
    const hasExplicitPass = /^(?:вердикт|verdict|итог|status):\s*(?:pass|success|готова|принята|ок|ok)(?![a-zA-Z0-9а-яА-ЯёЁ])/imu.test(trimmed) // SUCCESS-CLASSIFIER-b:
      || /\b(?:VERDICT:\s*PASS|ИТОГ:\s*ГОТОВО|OK:\s*done)\b/i.test(trimmed); // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
    const hasCompletionWords = /(?<![a-zA-Z0-9а-яА-ЯёЁ])(?:успешно|выполнено|completed\s+successfully|all\s+tests\s+pass(?:ed)?)(?![a-zA-Z0-9а-яА-ЯёЁ])/iu.test(trimmed); // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
    // Conservative criterion: when in doubt (substantial report with explicit pass or completion words // SUCCESS-CLASSIFIER-b:
    // and no explicit failure verdict), keep previous behavior. // SUCCESS-CLASSIFIER-b:
    if (trimmed.length >= 200 && (hasExplicitPass || hasCompletionWords)) { // SUCCESS-CLASSIFIER-b:
      console.log(`[${new Date().toISOString()}] SUCCESS-CLASSIFIER: marker '${matched}' detected, but report has substance (${trimmed.length} chars) and completion indicators - conservatively preserving success`); // SUCCESS-CLASSIFIER-b:
      return { isFailure: false, reason: null, category: null }; // SUCCESS-CLASSIFIER-b:
    } // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
    // Otherwise classify as 'провал' (do NOT introduce 'нужна_помощь') // SUCCESS-CLASSIFIER-b:
    return { isFailure: true, reason: `failure marker '${matched}'`, category: "task_defect", status: "провал" }; // SUCCESS-CLASSIFIER-b:
  } // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
  return { isFailure: false, reason: null, category: null }; // SUCCESS-CLASSIFIER-b:
} // SUCCESS-CLASSIFIER-b:
 // SUCCESS-CLASSIFIER-b:
function taskVerdictFromResult(result, ctx) { // SUCCESS-CLASSIFIER-b:
  // SUCCESS-CLASSIFIER-b: evaluate failure markers in result message // SUCCESS-CLASSIFIER-b:
  const failureCheck = result ? checkResultFailureMarkers(result.message) : { isFailure: true, reason: "empty result", status: "провал" }; // SUCCESS-CLASSIFIER-b:
  // SUCCESS-CLASSIFIER-b: override success to failure if failure markers detected // SUCCESS-CLASSIFIER-b:
  if (result && result.success && failureCheck.isFailure) { // SUCCESS-CLASSIFIER-b:
    console.log(`[${new Date().toISOString()}] taskVerdictFromResult: success=true overridden to failure (${failureCheck.reason})`); // SUCCESS-CLASSIFIER-b:
    if ((ctx && ctx.verdict && ctx.verdict.fatal && !ctx.isPermanentBlock) || (ctx && ctx.retryBudgetExhausted)) return 'провал_фатальный'; // SUCCESS-CLASSIFIER-b:
    return 'провал'; // SUCCESS-CLASSIFIER-b:
  } // SUCCESS-CLASSIFIER-b:
  if (result && result.success) return 'готова';
  if (result && result.paused) return 'ожидает';
  if (result && (result.partial || result.status === 'partial')) return 'partial';
  if (result && (result.status === 'нужна_помощь' || result.needsHelp)) return 'нужна_помощь';
  if ((ctx && ctx.verdict && ctx.verdict.fatal && !ctx.isPermanentBlock) || (ctx && ctx.retryBudgetExhausted)) return 'провал_фатальный';
  return 'провал';
}

async function run() {
  const taskId = process.env.TASK_ID;
  const startTime = Date.now();

  // Fetch task (supports pending and partial tasks for resume)
  const taskRes = await client.execute({ sql: "SELECT * FROM tasks WHERE id = ? AND (status IN ('ожидает', 'partial') OR status = 'провал')", args: [taskId] });
  const task = taskRes.rows[0];
  if (!task) { console.log('No pending or partial task found'); return; }

  // RETRY-BUDGET, 2026-11-06: a 'провал' row is only runnable while its
  // budget is unspent and it is not a founder-fixable block. The dispatcher
  // applies the same rule before it queues a retry, so the two contours
  // cannot disagree. Anything else is left exactly as it is - the row keeps
  // its verdict instead of being silently re-run.
  if (task.status === 'провал' && !isRetryableFailureTask(task)) {
    const meta = parseTaskMetadata(task);
    console.log(`[${new Date().toISOString()}] task ${taskId}: 'провал' is not retryable (reason=${meta.last_failure_reason || 'n/a'}, retry_count=${meta.retry_count || 0}${task.blocked_reason ? ', blocked_reason set' : ''}) - leaving its verdict in place`);
    return;
  }

  // Preflight model validation (once per run)
  await preflightCheckModels();

  // GHQ2-c, 2026-09-14: a triage-split subtask does not run before its
  // earlier, still-unaccepted sibling - leaves status untouched ('ожидает')
  // so a future dispatch for this same taskId gets a fresh chance once the
  // real blocker clears, rather than being marked done or failed for
  // simply arriving out of order.
  if (!(await siblingOrderOk(task))) {
    console.log(`[${new Date().toISOString()}] sibling-order: task ${taskId} is waiting on an earlier unaccepted sibling, not running yet`);
    return;
  }

  // Mark as running via atomic UPDATE guarded by expected status (task.status).
  // Compare-and-swap prevents racing runners from claiming or executing the same task.
  const expectedStatus = task.status;
  const claimed = await claimTask(taskId, expectedStatus, process.env.GITHUB_RUN_ID, client);
  if (!claimed) {
    console.log(`[${new Date().toISOString()}] Task ${taskId}: atomic claim failed (expected status "${expectedStatus}" no longer matches or task claimed by another executor), skipping`);
    return;
  }
  // ZOMBIE-HOTFIX, 2026-11-08 (second layer): from this instant the row says
  // 'выполняется' and we own it. The primary-write guard below covers a
  // failure AT that write; this makes the same release available to a crash
  // ANYWHERE else in the pass - a decompose, a checkpoint upload, an
  // unguarded await - which the previous `run().catch(() => process.exit(1))`
  // turned into a silent zombie too, just by a different route.
  activeTaskIdForCrashGuard = taskId;

  // --- [JOINT] tasks (2026-11-14, Local-Cloud Parity with queue.sh) ---
  // A task the founder must take part in. The local queue (queue.sh) pauses
  // one instead of running it; AGENTS.md (parent repo, 2026-11-03) makes the
  // two contours agree on behaviour, so this is the same check with the same
  // marker - one vocabulary, not two (STATUS-MODEL-ALIGNMENT).
  //
  // Why the marker exists at all: such a task used to be held OUTSIDE the
  // queue in a "not for the queue" file, and then no report, no counter and
  // no status column ever showed that it existed - nobody could tell "done"
  // from "forgotten". In the queue it sits visible and paused.
  //
  // Placement is load-bearing: AFTER the claim (so the row is ours to pause,
  // not another runner's) and BEFORE briefDeclarationGaps() - a design brief
  // the founder must decide in person carries no MANIFEST and no
  // [BRANCH:], and failing it MISSING-MANIFEST would be the gate proving a
  // defect the task does not have.
  if (hasJointMarker(task.text)) {
    // 'ждёт_приёмки' is the contour's existing "waiting on a human decision"
    // status (PUSH-AFTER-ACCEPTANCE, 2026-11-10). Reusing it instead of
    // inventing a second waiting word keeps the dispatcher's behaviour
    // honest: the row is not in DISPATCH_SELECT_SQL, so the pause costs
    // nothing on every pass and nobody silently re-runs it.
    await client.execute({
      sql: 'UPDATE tasks SET status = ?, result = ? WHERE id = ?',
      args: ['ждёт_приёмки', 'JOINT: задача требует участия основателя — решение принимает основатель, executor не запускается', taskId],
    });
    await notifyTelegram(task.creator_id, `Задача ${taskId} ждёт участия основателя (маркер [JOINT]). Вердикт — за основателем; исполнитель не запускается. Чтобы снять паузу: решить задачу с основателем, убрать [JOINT] из брифа и вернуть статус в 'ожидает'.`);
    console.log(`[${new Date().toISOString()}] JOINT: task ${taskId} paused for founder participation - doWork skipped`);
    return;
  }

  // MANIFEST-PREFLIGHT, 2026-11-11: declarations first, work second. The check
  // sits here - AFTER the claim (so the row is ours to fail) and BEFORE triage
  // (so a defective brief costs a verdict write, not a triage call plus a full
  // agent run). The failure flows through the ordinary verdict path below by
  // standing in for the work result, which keeps the zombie guard, the retry
  // metadata and the Telegram notification exactly where every other failure
  // already gets them.
  const declarationGaps = briefDeclarationGaps(task.text);
  if (declarationGaps) {
    console.log(`[${new Date().toISOString()}] pre-flight: task ${taskId} cannot run - ${declarationGaps}`);
  }

  // Triage: is this genuinely one unit of work, or several that should
  // run as independent, smaller dsh calls? (founder's own repeated
  // instruction, 2026-09-12 - see the triageCheck/triageSplit block
  // below for why this isn't just the local project's existing
  // worker/triage.js reused as-is.) Fail-safe: any error here just
  // proceeds to doWork() as one unit, same as before this existed.
  // Shell command tasks and long compute jobs bypass triage to avoid misclassification or splitting.
  const isCommandOrLongCompute = extractCommand(task.text, task) !== null || isLongComputeJob(task, task.text);
  // 2026-10-07: [NO-TRIAGE] marker (hasNoTriageMarker below) - a
  // self-declared leaf-level task skips claim-time decomposition entirely.
  const noTriage = hasNoTriageMarker(task.text);
  if (!isCommandOrLongCompute && !noTriage) {
    const triageDecision = await triageCheck(task.text, CLAIM_TIME_PAYLOAD_FACT);
    if (triageDecision.split) {
      const subtaskIds = await triageSplit(task, triageDecision).catch((err) => {
        console.log(`[${new Date().toISOString()}] triage split failed (${redactSecrets(err.message)}), proceeding as one unit instead`);
        return null;
      });
      if (subtaskIds && subtaskIds.length > 0) {
        const note = `ТРИАЖ: разбита на ${subtaskIds.length} подзадач: ${subtaskIds.join(", ")}`;
        await client.execute({
          sql: 'UPDATE tasks SET status = ?, result = ? WHERE id = ?',
          args: ['выполняется', note, taskId],
        });
        await notifyTelegram(task.creator_id, `Задача ${taskId} ${note}`);
        return;
      }
    }
  } else if (noTriage) {
    console.log(`[${new Date().toISOString()}] no-triage marker present, skipping decomposition`);
  } else {
    console.log(`[${new Date().toISOString()}] triage: bypassed for ${isLongComputeJob(task, task.text) ? 'long compute' : 'shell command'} job`);
  }

  // GHQ4, 2026-09-14: real bug found via plexus-doc-ce's task 21 - this
  // job's own actions/checkout@v4 for plexus-doc has no ref:, so it always
  // lands on the default branch regardless of what the task text asks for.
  // actions/checkout's ref can't be templated from a value only known once
  // this script reads the real task row, so the branch switch happens
  // here instead, with real git commands, before any work starts.
  // COMMIT-VERIFICATION FIX 3, at the call site (2026-11-10, after the live
  // run 42783284855 proved this was missing): checkoutTaskBranch THROWS when the
  // brief named a branch it could not check out. Left unwrapped - as it was
  // until now - the throw escapes run() entirely, and the verdict for the task
  // is written by the crash guard ("pass died before the verdict was written"),
  // not by the normal writer. The task does not become 'готова' either way, but
  // it burns a run and books a 'провал' with no category and no reason.
  let branchFailure = null;
  if (declarationGaps) {
    // A brief that cannot run must not touch the target repo at all: the
    // checkout used to happen anyway, which put a `branch: none named in task
    // text, staying on default checkout` line in the log IMMEDIATELY after a
    // pre-flight failure that says a silent default is exactly what is not
    // allowed. The tree is left as the runner found it.
    console.log(`[${new Date().toISOString()}] branch: skipped - the brief failed the declaration pre-flight, so the target repo is not touched`);
  } else {
    try {
      checkoutTaskBranch(task.text);
    } catch (branchErr) {
      console.log(`[${new Date().toISOString()}] branch: task named a branch that could not be checked out - recording the verdict instead of dying: ${redactSecrets(branchErr.message)}`);
      branchFailure = branchErr;
    }
  }

  // Execute work. A named branch that cannot be checked out is a failed task,
  // not work to do: doWork is skipped so no agent runs against a tree it was
  // forbidden to use ("ONE TASK, ONE BRANCH" - a named branch is a constraint).
  // HEAD as it was before this pass ran any work - the only way "the tree is
  // clean" can be told from "the tree has nothing in it". Captured after the
  // branch checkout so a branch switch itself is not mistaken for work.
  let preWorkSha = "";
  try {
    preWorkSha = execSync("git rev-parse HEAD", { cwd: WORKDIR, stdio: "pipe" }).toString().trim();
  } catch { preWorkSha = ""; }

  // BRANCH GUARD (2026-11-28, Plexus defect 2): the gate gates the BRANCH.
  // Before the agent runs, the workdir gets a pre-push hook whose allow list
  // holds exactly this task's own pending ref - the founder's verdict is the
  // only thing that ever adds the target ref, and that happens on the
  // acceptance push below. A mid-run push to main is now refused by git, not
  // detected afterwards. The install is checksummed and re-verified after the
  // run, so tampering with the guard is its own violation.
  // A guard that cannot be installed is not a reason to run unguarded - that is
  // the whole point of the change - but the failure travels the SAME pipeline as
  // the other pre-work refusals (branchFailure, declarationGaps), because it is
  // the same kind of thing: the run never started, and nothing was written.
  const guardPendingRef = pendingRefFor(taskId);
  let branchGuard = null;
  let branchGuardFailure = "";
  if (guardPendingRef) {
    try {
      branchGuard = installBranchGuard(WORKDIR, pendingAllowRefs(taskId));
      console.log(`[${new Date().toISOString()}] branch-guard: installed (pending refs ${pendingAllowRefs(taskId).join(", ")})`);
    } catch (guardErr) {
      branchGuardFailure = `BRANCH-GUARD-UNINSTALLED: ${redactSecrets(guardErr.message)}`;
    }
  }

  const workStart = Date.now();
  const result = branchFailure
    ? { success: false, paused: false, partial: false, message: branchFailure.message, category: "infrastructure" }
    : declarationGaps
      ? { success: false, paused: false, partial: false, message: declarationGaps, category: "task_defect" }
      : branchGuardFailure
        ? { success: false, paused: false, partial: false, message: branchGuardFailure, category: "infrastructure" }
        : await doWork(task.text, task);
  if (result.decomposed) {
    // TIMECEIL-CLOUD, 2026-09-14: real re-decomposition happened instead
    // of a normal pass/fail - the original oversized task is done in the
    // sense that it's been replaced by its own real subtasks (same
    // convention triageCheck's own split path already uses above).
    // 2026-10-04: the note names the real reason - the exhausted-provider
    // path splits because every provider rejected the payload, not because
    // a timeout cut off real progress.
    const note = result.decomposeReason === "capacity-exhausted"
      ? `ТРИАЖ (все провайдеры отвергли payload задачи): разбита на ${result.subtaskIds.length} подзадач: ${result.subtaskIds.join(", ")}`
      : `ТРИАЖ (после реального прогресса, обрезанного таймаутом): разбита на ${result.subtaskIds.length} подзадач: ${result.subtaskIds.join(", ")}`;
    await client.execute({ sql: 'UPDATE tasks SET status = ?, result = ? WHERE id = ?', args: ['выполняется', note, taskId] });
    await notifyTelegram(task.creator_id, `Задача ${taskId} ${note}`);
    return;
  }
  const workEnd = Date.now();

  // ACCEPTANCE GATE (PUSH-AFTER-ACCEPTANCE, Variant A): the artifact is
  // committed locally and the PUSH happens only after the founder accepts.
  //
  // Until 2026-11-10 this block called pushTaskArtifacts() directly, with the
  // comment "Push artifacts to origin BEFORE marking task as done" - the push
  // was INSIDE the success path and the verdict was written after it, so an
  // unaccepted task (possibly a failing one - 178 and 180 both landed commits
  // while their rows still said 'выполняется') left its artifacts on origin
  // permanently. The Plexus canon of 2026-11-10 names it the other way round:
  // "after the founder accepts, the executor pushes - the acceptance is the
  // barrier, not the push".
  //
  // The order is now: guard -> local commit -> 'ждёт_приёмки' -> wait for
  // 'принята' -> verified push -> 'готова'. The guard still runs FIRST, because
  // asking a human to accept an empty tree is the same hole wearing a gate.
  // 'ждёт_приёмки' is not in the dispatcher's SELECT ('ожидает'/'провал' only),
  // so a task waiting for a decision is never re-picked while it waits.
  let gateOutcome = null;
  if (result.success) {
    const failureCheck = checkResultFailureMarkers(result.message); // SUCCESS-CLASSIFIER-b:
    if (failureCheck.isFailure) { // SUCCESS-CLASSIFIER-b:
      console.log(`[${new Date().toISOString()}] SUCCESS-CLASSIFIER: stage skipped because report contains failure markers (${failureCheck.reason}) - classifying as ${failureCheck.status}`); // SUCCESS-CLASSIFIER-b:
      result.success = false; // SUCCESS-CLASSIFIER-b:
      result.category = failureCheck.category || "task_defect"; // SUCCESS-CLASSIFIER-b:
      result.failureReason = failureCheck.reason; // SUCCESS-CLASSIFIER-b:
      if (failureCheck.status) result.status = failureCheck.status; // SUCCESS-CLASSIFIER-b:
    } else { // SUCCESS-CLASSIFIER-b:
      const staged = stageTaskArtifacts(task.text, preWorkSha, result.message, branchGuard);
      if (!staged.ok) {
      // COMMIT-VERIFICATION: name the real reason. Until 2026-11-09 every push
      // failure read "Artifact push to origin failed: <the agent's own last
      // sentence>", which is how "Committed. Task complete." became the
      // result of tasks that committed nothing (167, 171, 173).
      // HEAD-OF-LINE (Plexus defect 3 / D, 2026-11-29): a pre-check failure
      // whose cause is the WORKTREE STATE, not the run, used to write the row
      // back with nothing delaying it - and DISPATCH_SELECT_SQL orders by
      // id ASC, so the next pass took the SAME smallest row again while three
      // real rows behind it never got a chance (measured today: half an hour).
      //
      // Critic's three revisions (docs/review/D-critic-context.md, 2026-11-29,
      // verdict needs revision) are built in, not promised:
      //  (1) CLASS BOUNDARY: only a reason that BEGINS with the worktree-state
      //      text, and never a preservation. The violation reason
      //      ("...moved HEAD, but HEAD is detached...") also contains "HEAD is
      //      detached", so a loose regex would have handed a manifest
      //      violation (AGENT-PUSHED-OUTSIDE-MANIFEST, "do not touch": it must
      //      stay a violation) a deferred retry. Anchored at string start, a
      //      different sentence can't match - and staged.preserve is the
      //      executor's own statement that this is a violation to preserve.
      //  (2) BUDGET: a defer is NOT free, it costs a full run, so it has the
      //      same shape as the retry budget ('провал' gets retry_count < 3) -
      //      head_of_line_defer_count, cap 3, then the normal failure write.
      //  (3) PARITY: the same idea as the local contour's QUEUE-CIRCLE budget
      //      (queue.sh: defer_to_tail + circle_defer_left) - a bounded number
      //      of moves, then the founder's queue, not an endless re-pick.
      const headOfLineClass = !staged.preserve
        && /^(no artifacts: the work tree is dirty|no artifacts: .*MANIFEST matched no existing file)/i.test(String(staged.reason || ""));
      if (headOfLineClass) {

      // The cause the budget is accounted against (expert follow-up 2026-12-01).
      const currentHeadOfLineReason = String(staged.preserveReason || staged.reason || "").slice(0, 300);
      let deferCount = 0;
      try {
        try {
          const rows = await client.execute({
            sql: "SELECT CASE WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata,'$.head_of_line_defer_count'),0) ELSE 0 END AS n, " +
                "CASE WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata,'$.head_of_line_defer_reason'),'') ELSE '' END AS r FROM tasks WHERE id = ?",
            args: [taskId],
          });
          deferCount = Number(rows.rows?.[0]?.n ?? 0) || 0;
          // The expert's follow-up 2026-12-01 on the founder's decision: the
          // budget is PER CAUSE, not per row. Without this, a row whose budget
          // was spent by one incident would stay silent forever for a different
          // one - the same masking this whole change exists to remove. A new
          // cause starts a new budget, and its own letter at its own third defer.
          const lastReason = String(rows.rows?.[0]?.r ?? "");
          if (lastReason && lastReason !== currentHeadOfLineReason) deferCount = 0;
        } catch { deferCount = 0; }
        if (deferCount >= 3) {
          // The founder's decision 2026-11-29 ("так"): a pre-check failure is a
          // STATE problem, not a verdict - attempts cannot resolve it, so a
          // terminal failure here would be a false verdict. The row is NOT
          // failed: it returns to 'ожидает' deferred as before, and once the
          // cause is resolved (tree clean, sibling landed, brief fixed, the
          // founder answered) the next pass picks it up. On the Nth defer by the
          // SAME cause the founder gets an escalation packet instead of a silent
          // ping-pong - the machine keeps deferring quietly afterwards.
          await client.execute({
            // WHERE id = ? is not optional: the earlier version of this branch
            // (written when the founder's decision was first implemented) had no
            // predicate, so one deferral would have written EVERY row in the
            // table. Found while adding the per-cause accounting, fixed with it.
            sql: "UPDATE tasks SET status = 'ожидает', paused_until = ?, blocked_reason = ?, metadata = json_set(COALESCE(metadata,'{}'),'$.head_of_line_defer_count', ? + 1, '$.head_of_line_defer_reason', ?) WHERE id = ?",
            args: [new Date(Date.now() + 15 * 60 * 1000).toISOString(),
              `HEAD-OF-LINE DEFER (${deferCount + 1}): ${staged.preserveReason || staged.reason || ''} - the cause is a state problem, not a verdict: the row returns and waits, and the founder was asked for a human`.slice(0, 500),
              deferCount, currentHeadOfLineReason, taskId],
          });
          // The packet mechanism is the one this file already uses: a file under
          // docs/decisions.d/ that names the reason and where it stands - the
          // queue never calls a role, it records and reports (the same shape as
          // the diag no-match packet below). No new transport is invented.
          try {
            const packetDir = fileURLToPath(new URL("../docs/decisions.d", import.meta.url));
            mkdirSync(packetDir, { recursive: true });
            const packetPath = path.join(packetDir, `${taskId}-head-of-line-packet.md`);
            writeFileSync(packetPath, buildEscalationPacket({
              id: taskId,
              reason: `HEAD-OF-LINE DEFER: the pre-check failed ${deferCount + 1} times by the same cause - a state problem, not a verdict`,
              where: "облачный исполнитель: dispatch, отсрочка ряда по пред-проверке",
              brief: taskText ? String(taskText).slice(0, 2000) : "",
              message: String(staged.preserveReason || staged.reason || "").slice(0, 600),
              providerSide: false,
            }), "utf8");
            console.log(`[${new Date().toISOString()}] dispatch: head-of-line packet written - ${packetPath}`);
            // The same leg the diag escalation already has (notifyTelegram to
            // the founder): a packet nobody is told about is not a packet, it is
            // a file. The founder asked for the packet, not for a log line.
            // ONE-SHOT (expert pass 2, 1a FAIL): the counter grows on every
            // pass, so an unguarded notify would resend the same REVIEW letter
            // every ~15 minutes for as long as the cause lasts - the exact
            // ping-pong this decision was made to stop, while the message
            // itself claimed the opposite. The letter goes out at the moment
            // the budget is SPENT (deferCount === 3) and never again; the row
            // keeps deferring quietly after that, and the packet file is
            // rewritten cheaply so its reason stays current.
            if (deferCount === 3) {
              try {
                await escalateToFounder(
                  taskId,
                  `ряд ждёт человека: пред-проверка падает ${deferCount + 1}-й раз по одной причине (${String(staged.preserveReason || staged.reason || "").slice(0, 160)}); ` +
                  `пакет: ${packetPath}; ряд НЕ провален - отсрочки продолжаются молча, ряд поднимется сам когда причина снята`,
                  null,
                  FOUNDER_CHAT_ID,
                );
              } catch (tgErr) {
                console.log(`[${new Date().toISOString()}] dispatch: notify failed ${redactSecrets(tgErr.message)} - the packet is written, the founder was not told`);
              }
            }
          } catch (escErr) {
            console.log(`[${new Date().toISOString()}] dispatch: head-of-line packet failed ${redactSecrets(escErr.message)} - the row still waits, only the founder was not told`);
          }
          console.log(`[${new Date().toISOString()}] dispatch: HEAD-OF-LINE ${taskId} deferred ${deferCount + 1} times by the same cause - ` +
            `the row waits instead of failing, and the founder was asked for a human`);
          process.exitCode = 0;
          return;
        } else {
        await client.execute({
          sql: "UPDATE tasks SET status = 'ожидает', paused_until = ?, blocked_reason = ?, metadata = json_set(COALESCE(metadata,'{}'), '$.head_of_line_defer_count', COALESCE(json_extract(metadata,'$.head_of_line_defer_count'),0) + 1, '$.head_of_line_defer_reason', ?) WHERE id = ?",
          args: [new Date(Date.now() + 15 * 60 * 1000).toISOString(), `HEAD-OF-LINE DEFER (${deferCount + 1}/3): ${staged.reason}`, taskId],
        });
          console.log(`[${new Date().toISOString()}] dispatch: HEAD-OF-LINE defer ${taskId} (${deferCount + 1}/3) by 15 min - ${staged.reason}`);
          process.exitCode = 0;
          return;
        }
      } catch (deferErr) {
        console.log(`[${new Date().toISOString()}] dispatch: defer failed ${redactSecrets(deferErr.message)} - falling through to the failure write`);
      }
      }
      result.success = false;
      if (staged.preserve) {
        // 2026-11-11 (founder's brief): an unlawful agent commit is PRESERVED,
        // not destroyed. Task 182's run showed what the old behaviour cost:
        // rollbackLocalWork() wiped the tree, the founder had nothing to
        // inspect, and when the agent had already pushed, the rollback was
        // theatre anyway - the commit was still on origin afterwards, unreachable
        // through the repo and unnamed in the row.
        //
        // So the commit goes to this task's own pending ref - never to the
        // working branch - and the row becomes 'ждёт_приёмки_просрочено':
        // the founder can read it, verify it, and accept it through the normal
        // machinery (set the row to 'принята' and merge-pending.yml merges
        // metadata.pending_branch, same as the overdue-window path).
        const pendingRef = pendingBranchName(taskId);
        const preserved = await pushPendingBranch(taskId, WORKDIR);
        // B3: the ref actually written may be the unique fallback, not the name
        // declared above - metadata must name what the merge workflow can find.
        const writtenRef = getLastPendingBranchRef() || pendingRef;
        const target = staged.preserveBranch || currentBranchNameSafe(WORKDIR);
        result.message = `ARTIFACT-GUARD: ${staged.reason}. Работа НЕ откатывалась: ${preserved ? `коммит сохранён в origin/${pendingRef} (${String(preserved).slice(0, 8)}, проверено на origin), целевая ветка ${target} не тронута; приёмка — как у просроченного окна (статус '${ACCEPT_OVERDUE_STATUS}', см. docs/DECISIONS.md, PENDING-BRANCH-MERGE). Файлы коммита: ${(staged.manifest || []).slice(0, 10).join(", ") || "(см. лог)"}` : `СОХРАНИТЬ НЕ УДАЛОСЬ: ${lastArtifactPushReason || "pending push did not complete"} - раннер эфемерный, коммит умирает вместе с прогоном`}. Agent's own report was: ${result.message}`;
        gateOutcome = { outcome: "preserved-violation", waitedMs: 0, reason: staged.reason };
        console.log(`[${new Date().toISOString()}] acceptance-gate: task ${taskId} violation preserved - ${staged.reason.split(" - ")[0]}; ${preserved ? `origin/${pendingRef} (${String(preserved).slice(0, 8)}), working branch ${target} untouched` : "NOT preserved (the pending push failed)"}; row becomes '${ACCEPT_OVERDUE_STATUS}'`);
        if (preserved) {
          try {
            let prevMeta = {};
            try { prevMeta = task.metadata ? JSON.parse(task.metadata) : {}; } catch {}
            if (!prevMeta || typeof prevMeta !== "object") prevMeta = {};
            await client.execute({
              sql: 'UPDATE tasks SET metadata = ? WHERE id = ?',
              args: [JSON.stringify({ ...prevMeta, pending_branch: writtenRef, target_branch: target }), taskId],
            });
            log(`task ${taskId} metadata: pending_branch=${writtenRef}, target_branch=${target} (merge-pending.yml selects on these)`);
          } catch (metaErr) {
            log(`PENDING-BRANCH-UNRECORDED: metadata not saved for task ${taskId} (${redactSecrets(metaErr.message)}) - the work IS on origin/${writtenRef}, but the workflow cannot find it by row; merge it by hand`);
          }
        }
      } else {
        result.message = `ARTIFACT-GUARD: ${staged.reason}. Agent's own report was: ${result.message}`;
      }
    } else if (staged.needsGate) {
      // Put the row into the waiting state BEFORE the delay starts, so a crash
      // or a manual read at any moment shows a task that is waiting for a
      // decision rather than one that is working.
      const waitingNote = `ACCEPTANCE-GATE: local commit ${String(staged.stagedSha || "").slice(0, 8)} (${staged.source}) on branch ${staged.branch} in ${WORKDIR}, NOT pushed. Waiting for '${ACCEPT_ACCEPTED_STATUS}' or '${ACCEPT_REJECTED_STATUS}' for up to ${ACCEPTANCE_WINDOW_MINUTES} minute(s).`;
      try {
        await client.execute({
          sql: 'UPDATE tasks SET status = ?, result = ? WHERE id = ?',
          args: [ACCEPT_WAITING_STATUS, waitingNote, taskId],
        });
      } catch (waitErr) {
        // The row could not be parked: the honest move is a fail-closed
        // 'провал' with the local work still uncommitted, not a push on the
        // assumption that somebody will accept it later.
        result.success = false;
        result.message = `ARTIFACT-GUARD: could not park the task in '${ACCEPT_WAITING_STATUS}' before waiting for acceptance (${redactSecrets(waitErr.message)}), so the artifacts were NOT pushed. Agent's own report was: ${result.message}`;
        gateOutcome = { outcome: "park-failed", waitedMs: 0, reason: `the task could not be moved into '${ACCEPT_WAITING_STATUS}' (${redactSecrets(waitErr.message)})` };
        staged.needsGate = false;
      }
      if (staged.needsGate) {
        console.log(`[${new Date().toISOString()}] acceptance-gate: task ${taskId} is now '${ACCEPT_WAITING_STATUS}' - commit ${String(staged.stagedSha || "").slice(0, 8)} on ${staged.branch} is local only; it goes to origin when the row says '${ACCEPT_ACCEPTED_STATUS}'`);
        if (task.creator_id) {
          await notifyTelegram(task.creator_id, `Задача ${taskId} ждёт приёмки: коммит ${String(staged.stagedSha || "").slice(0, 8)} готов локально (${staged.branch}) и не отправлен. Ответьте «принята» или «отклонена» (до ${ACCEPTANCE_WINDOW_MINUTES} минут).`);
        // REVIEW-ROLES-ONE-MECHANISM (2026-11-25, task REVIEW-ROLES-ONE-MECHANISM):
        // Local-Cloud Parity — the cloud queue DELIVERS the report to the dsh agent
        // exactly like the local one (queue.sh's QUEUE_REVIEW_DELIVERY block) and
        // never calls a role itself. Same option name, same packet shape, same
        // location convention (<workdir>/docs/decisions.d/<ID>-review-packet.md).
        // Off by default: without QUEUE_REVIEW_DELIVERY=1 this does nothing and the
        // pass is unchanged; the Telegram notification above is untouched by design.
        // The agent that reads the packet calls the expert subagent
        // (docs/roles/expert.md, clean context), writes the verdict to
        // docs/decisions.d/<ID>-expert.md, and 'return' goes back to the executor
        // in the dialogue — three rounds without 'accept' is an escalation to the
        // founder, not a task failure, and no role moves the status of the row.
        // Rationale: docs/decisions.d/REVIEW-ROLES-ONE-MECHANISM.md.
        if (process.env.QUEUE_REVIEW_DELIVERY === "1") {
          try {
            const packetDir = path.join(WORKDIR, "docs", "decisions.d");
            const packetPath = path.join(packetDir, taskId + "-review-packet.md");
            mkdirSync(packetDir, { recursive: true });
            const lines = [
              "# Review packet: " + taskId,
              "",
              "Delivered by the cloud queue (QUEUE_REVIEW_DELIVERY=1) to the dsh agent. The AGENT calls the",
              "expert subagent with this packet (docs/roles/expert.md, clean context) and writes the verdict",
              "to docs/decisions.d/" + taskId + "-expert.md. The queue does not call the role; 'return' goes back to",
              "the executor in the dialogue, three rounds without 'accept' is an escalation to the founder,",
              "and no role moves the status of the row.",
              "",
              "=== BRIEF (task.text) ===",
              String(task.text || ""),
              "",
              "=== EXECUTOR REPORT (result.message) ===",
              String(result.message || ""),
              "",
              "=== LOCAL COMMIT (awaiting the founder's acceptance) ===",
              "branch: " + String(staged.branch || "") + "; sha: " + String(staged.stagedSha || "").slice(0, 8) + "; source: " + String(staged.source || ""),
              "",
              "=== STATUS ===",
              ACCEPT_WAITING_STATUS + " - no role moves the status of the row; the acceptance decision stays with the founder.",
              "",
            ];
            writeFileSync(packetPath, redactSecrets(lines.join("\n")));
            console.log("[" + new Date().toISOString() + "] review-delivery: packet delivered to the dsh agent -> " + packetPath);
            // PARITY-FIRST (2026-11-26), CHAT-NOTIFICATIONS-PARITY: a file on
            // disk is not a signal - nothing wakes up to read it. The local queue now
            // sends the founder the report AND the packet path in Telegram
            // (queue.sh "PARITY: отчёт о задаче отправлен основателю"); the cloud
            // mirrors that here, so both contours carry the same wake-up under the
            // same option name. Same channel as every other founder message from
            // this contour (notifyTelegram), no second channel, and a failure
            // here never fails a pass whose work already succeeded.
            try {
              await notifyTelegram(
                task.creator_id,
                // Revision (expert finding 10): the path used to be hardcoded
                // relative, so with WORKDIR !== "." the message named a path that
                // does not resolve where it is read. The computed absolute
                // packetPath is used now.
                `Задача ${taskId}: пакет отчёта записан — ${packetPath}. Эксперта зовёт агент (dsh), не очередь; вердикт — docs/decisions.d/${taskId}-expert.md`
              );
            } catch (wakeErr) {
              console.log("[" + new Date().toISOString() + "] review-delivery: wake-up notify failed (" + redactSecrets(String(wakeErr && wakeErr.message ? wakeErr.message : wakeErr)) + ")");
            }
          } catch (packetErr) {
            // A failed packet write must never fail a pass whose work already
            // succeeded: the telegram delivery still stands.
            console.log("[" + new Date().toISOString() + "] review-delivery: packet NOT written (" + redactSecrets(String(packetErr.message)) + ") - the pass continues");
          }
        }
        }
        // B2 (founder's brief 2026-11-23, incident 193-202): the pass NO LONGER
        // waits for an acceptance decision. An in-pass timer parked the whole
        // queue behind one row for up to an hour, and a window that expires is
        // not a decision - it is silence. The run therefore records the waiting
        // row and ends, and the next task starts on the next pass. The gate
        // itself is untouched: the row already sits in ACCEPT_WAITING_STATUS
        // and the dispatcher never collects that status (DISPATCH_SELECT_SQL),
        // so a waiting decision does not eat the queue.
        //
        // The three branches below keep their meaning for whoever DOES decide
        // in a batch (accepted -> push, rejected -> rollback, silence -> keep
        // the row): no in-pass call produces those outcomes any more, and
        // waitForAcceptance stays as the decision reader for that future step.
        // A + E (Plexus 2026-11-29, defects 1-2 of that report): the commit used
        // to live ONLY in the ephemeral workdir from here until the acceptance
        // window expired an hour later - tasks 1000012 and 1000013 finished
        // successfully and their commits were 404 on origin and absent from
        // every clone: the work died with the runner. The window gates the
        // VERDICT, not the existence of the artifact. So the run's own commit
        // is preserved to THIS TASK'S OWN pending ref (pushPendingBranch, the
        // unique-ref recovery included - never the target branch) the moment
        // staging succeeds, and E checks reachability before the row is parked:
        // if the remote's own ref does not point at our sha (404), parking the
        // row would claim a wait that does not exist, so it is a run failure
        // and travels the ordinary failure write, not 'ждёт_приёмки'.
        const durable = await pushPendingBranch(taskId, WORKDIR);
        const durableRef = getLastPendingBranchRef() || pendingBranchName(taskId);
        const durableLanded = durable && commitReachedOrigin(durableRef, WORKDIR);
        if (!durableLanded) {
          result.success = false;
          lastArtifactPushReason = `ARTIFACT-NOT-DURABLE (E): commit ${String(staged.stagedSha || "").slice(0, 8)} is not reachable on origin ` +
            `(refs/heads/${durableRef}) - parking the row as '${ACCEPT_WAITING_STATUS}' would claim a wait that does not exist`;
          console.log(`[${new Date().toISOString()}] push: FAILED - ${lastArtifactPushReason}`);
          return { ok: false, reason: lastArtifactPushReason };
        }
        console.log(`[${new Date().toISOString()}] push: durable - ${String(durable).slice(0, 8)} on origin/${durableRef}, ` +
          `the row can be parked now and the window gates only the verdict`);
        task.metadata = task.metadata && typeof task.metadata === "object" ? task.metadata : {};
        task.metadata.pending_branch = durableRef;
        task.metadata.staged_sha = String(staged.stagedSha || "");
        await client.execute({
          sql: "UPDATE tasks SET metadata = json_set(COALESCE(metadata,'{}'), '$.pending_branch', ?, '$.staged_sha', ?) WHERE id = ?",
          args: [durableRef, String(staged.stagedSha || ""), taskId],
        });
        const outcome = {
          outcome: "no-wait",
          waitedMs: 0,
          reason: `acceptance is decided in a batch, never by an in-pass timer: the row stays '${ACCEPT_WAITING_STATUS}' and this pass ends here`,
        };
        gateOutcome = outcome;
        console.log(`[${new Date().toISOString()}] acceptance-gate: task ${taskId} is now '${ACCEPT_WAITING_STATUS}' - commit ${String(staged.stagedSha || "").slice(0, 8)} on ${staged.branch} awaits a batch decision; no timer runs in this pass`);
        if (task.creator_id) {
          await notifyTelegram(task.creator_id, `Задача ${taskId} ждёт приёмки: коммит ${String(staged.stagedSha || "").slice(0, 8)} готов локально (${staged.branch}), не отправлен. Решение принимается пакетно - таймера в прогоне больше нет, очередь идёт дальше.`);
        }
        if (outcome.outcome === "no-wait") {
          // Nothing to wait for, nothing to push, nothing to roll back: the
          // row is parked in 'ждёт_приёмки' and this pass ends. Returning, not
          // breaking a loop - the executor runs one task per workflow run.
          return;
        }
        if (outcome.outcome === ACCEPT_ACCEPTED_STATUS) {
          // Accepted: this is the only push in the pass, and it is verified.
          const landed = await pushAcceptedArtifacts(staged.branch, WORKDIR);
          if (landed) {
            result.message = `${result.message}\nACCEPTANCE-GATE: принята основателем через ${Math.round(outcome.waitedMs / 1000)} с; коммит ${String(staged.stagedSha || "").slice(0, 8)} отправлен в origin/${staged.branch} и проверен на origin (${String(landed).slice(0, 8)}).`;
          } else {
            // Accepted but not delivered. Retryable: the founder already said
            // yes and the work exists locally, so this is a transport failure,
            // not a task defect - but it is NOT 'готова'.
            result.success = false;
            result.message = `ARTIFACT-GUARD: задача принята, но пуш не подтвердился - ${lastArtifactPushReason || "artifact push did not complete"}. Коммит ${String(staged.stagedSha || "").slice(0, 8)} остался локальным. Agent's own report was: ${result.message}`;
          }
        } else if (outcome.outcome === "timeout") {
          // Founder's brief 2026-11-10 (acceptance-gate blocker 3): a window
          // that expires is NOT a rejection, so it must not be treated as one.
          // No rollback, no 'провал_фатальный' - the work may be perfectly
          // good and the decision merely never arrived. The row moves to its
          // own status, which the dispatcher never picks, so nothing re-runs
          // it and nothing destroys it until a human says what to do.
          //
          // What is NOT done here, said plainly: the runner is ephemeral, so
          // when this process ends the local commit dies with it. The two
          // options both require a decision the gate does not own - pushing
          // the commit to a `task/<N>` staging branch would put it on origin
          // WITHOUT acceptance (the very thing this gate exists to prevent),
          // and saving the patch in Turso needs a column or a metadata key
          // that does not exist yet. What IS preserved here is the trace: the
          // commit sha, the branch, the file list, and the pass-start sha, so
          // the work can be re-found and re-made rather than only remembered.
          // The work must survive this process, so it goes to a ref of its own.
          // NOT to the working branch: that is the whole point of the gate. The
          // target branch is written only after 'принята' (see the merge plan in
          // docs/DECISIONS.md, PENDING-BRANCH-MERGE).
          const pendingRef = pendingBranchName(taskId);
          const preserved = await pushPendingBranch(taskId, WORKDIR);
          // B3: record the ref that was actually written, not the one we hoped for.
          const writtenRef = getLastPendingBranchRef() || pendingRef;
          result.success = false;
          result.message = `ACCEPTANCE-GATE OVERDUE: ${outcome.reason}. Локальный коммит ${String(staged.stagedSha || "").slice(0, 8)} на ${staged.branch} НЕ откатывался. ${preserved ? `Сохранён в origin/${pendingRef} (${String(preserved).slice(0, 8)}, проверено на origin) - рабочая ветка ${staged.branch} не тронута. Слияние: см. docs/DECISIONS.md, PENDING-BRANCH-MERGE.` : `СОХРАНИТЬ НЕ УДАЛОСЬ: ${lastArtifactPushReason || "pending push did not complete"} - раннер эфемерный, коммит умирает вместе с прогоном.`} Файлы коммита: ${(staged.manifest || []).slice(0, 10).join(", ") || "(см. лог)"}${(staged.manifest || []).length > 10 ? ", ..." : ""}. Требуется решение основателя. Agent's own report was: ${result.message}`;
          console.log(`[${new Date().toISOString()}] acceptance-gate: task ${taskId} is now '${ACCEPT_OVERDUE_STATUS}' - commit ${String(staged.stagedSha || "").slice(0, 8)} on ${staged.branch} kept, ${preserved ? `preserved in origin/${pendingRef}, the working branch untouched` : "NOT preserved (the pending push failed)"}, not rolled back`);
          // The preservation is only useful if it can be FOUND later. The row
          // therefore records where the work went and what it merges into, in
          // metadata rather than only in the result text: the workflow
          // (.github/workflows/merge-pending.yml) selects on exactly these two
          // keys, and parsing prose from 'result' would be the kind of check
          // that survives only until someone rewrites the sentence.
          if (preserved) {
            try {
              let prevMeta = {};
              try { prevMeta = task.metadata ? JSON.parse(task.metadata) : {}; } catch {}
              if (!prevMeta || typeof prevMeta !== "object") prevMeta = {};
              await client.execute({
                sql: 'UPDATE tasks SET metadata = ? WHERE id = ?',
                args: [JSON.stringify({ ...prevMeta, pending_branch: writtenRef, target_branch: staged.branch }), taskId],
              });
              log(`task ${taskId} metadata: pending_branch=${writtenRef}, target_branch=${staged.branch} (merge-pending.yml selects on these)`);
            } catch (metaErr) {
              log(`PENDING-BRANCH-UNRECORDED: metadata not saved for task ${taskId} (${redactSecrets(metaErr.message)}) - the work IS on origin/${writtenRef}, but the workflow cannot find it by row; merge it by hand`);
            }
          }
        } else {
          // 'отклонена', or the row moved on its own: a decision was made, or
          // the row is no longer ours to wait on. Nothing was pushed, so roll
          // the work tree back and let nothing of it survive.
          rollbackLocalWork(preWorkSha, WORKDIR);
          result.success = false;
          result.message = `ARTIFACT-GUARD: ${outcome.reason || "acceptance window closed without a decision"}; локальный коммит ${String(staged.stagedSha || "").slice(0, 8)} откатан, в origin ничего не отправлено. Agent's own report was: ${result.message}`;
        }
        gateOutcome.waitedMs = outcome.waitedMs;
      }
    }
    }
  }

  // GHQ2-e, 2026-09-14 (built directly by Claude Code, founder's own
  // real-time call): a model's own answer/error text can genuinely
  // contain a real credential (an env var dump, a copy-pasted log line) -
  // scan and redact BEFORE it goes to Turso or Telegram, reusing the same
  // shapes queue-engine's own scripts/pre-commit-secret-scan.sh already
  // checks for (GCP service-account JSON, LiteLLM sk-.../MASTER_KEY).
  result.message = redactSecrets(result.message);

  // Update task
  // GHQ2-b, 2026-09-14: a permanent, founder-fixable verdict (no_address,
  // no_access, impossible_as_written, brief_conflicts_rules) gets a
  // separate blocking signal (blocked_reason) instead of a "заблокирована"
  // status value. This matches queue.sh's orthogonal-axis pattern:
  // queue-blocked.txt is a separate file checked via is_blocked_now(),
  // not a value inside the status column. Blocking is a prioritization/
  // dependency property (something else must happen first), not an outcome
  // of this task's own attempt.
  // 2026-10-24 (founder brief): a daily-rate-limit pause (result.paused,
  // set in doWork's exhausted-rotation path when the last error carries the
  // daily-limit signature) returns the task to 'ожидает' - the queue then
  // retries it after the provider's quota reset instead of burying the
  // chain under a 'провал'.
  const isPermanentBlock = Boolean(result.permanent);

  // RETRY-BUDGET, 2026-11-06: transient vs fatal. A provider hiccup (401,
  // 429, 503, timeout, ECONNRESET) now keeps the task retryable with a
  // budget, and only a task-defect or an exhausted budget gets the fatal
  // verdict that freezes the sibling chain. 'paused' (daily rate limit) and
  // 'partial' keep their existing meanings and are not retries at all.
  const verdict = classifyFailure(result);
  // metadata arrives from Turso as a JSON string, not an object - parse it
  // or the retry budget resets to 0 on every attempt and retries never exhaust.
  const prevRetryCount = Number((parseTaskMetadata(task).retry_count) || 0);
  const retryCount = verdict.retryable ? prevRetryCount + 1 : prevRetryCount;
  const retryBudgetExhausted = verdict.retryable && retryCount >= MAX_TASK_RETRIES;

  // CLOUD-DIAGNOSE (2026-11-28) - the local contour's diagnoster, ported
  // one-to-one (cloud-diagnose.mjs; source of the mechanism: queue-diagnose.py
  // and the VERDICT-label block in queue.sh's block_task()). The playbook is
  // read LIVE from this contour's own docs/, never embedded in code. The
  // message has already been through redactSecrets() above, so nothing a
  // secret could look like reaches the playbook lookup or the packet.
  const diagPlaybookPath = fileURLToPath(new URL("../docs/queue-failure-playbook.md", import.meta.url));
  const diag = diagnoseFailure({
    playbookPath: diagPlaybookPath,
    verdict: verdict.reason,
    pattern: result.pattern || "",
    message: result.message || "",
  });
  let diagStatusOverride = null;
  let diagCarryHint = null;
  // The signature decides provider-side inside diagnose(); the playbook entry
  // only supplies the wording, and no absence of an entry makes a provider
  // death terminal for the task.
  if (diag.providerSide) {
    // Provider death is not the task's defect: never terminal, never a frozen
    // sibling chain - the task goes back to the queue with the cause
    // (founder's defect report, 2026-11-27, Plexus item 5).
    diagStatusOverride = "ожидает";
    console.log(`[${new Date().toISOString()}] cloud-diagnose: provider-side death (${diag.entry ? diag.entry.title : "signature only"}) - ` +
      `task ${taskId} goes back to 'ожидает' with the cause, not terminal`);
  } else if (diag.matched && diag.entry) {
    // A task-side class: ONE extra attempt with the playbook's answer in the
    // hint, bounded once (the same bounded-once rule as the local
    // DIAG_SOLVE_DIR/DIAG_CARRY_DIR path). Bounded by metadata, not by a
    // file, so the bound survives a fresh VM checkout. The hint reaches the
    // next run through metadata.diag_hint and is consumed by doWork.
    const carriedBefore = Number((parseTaskMetadata(task).diag_carry_count) || 0);
    if (carriedBefore < 1) diagCarryHint = diag.entry.response;
    console.log(`[${new Date().toISOString()}] cloud-diagnose: task-side class matched (${diag.entry.title}) - ` +
      `one bounded attempt with the playbook answer in the hint`);
  } else {
    // The founder's requirement 2026-11-29, Local-Cloud Parity with the local
    // diagnoser: when no class matches, the diagnoser CREATES the class in its
    // own flow - if the expert role has already answered for THIS task. The
    // instruction is never invented here: teachNewClass reads it from the
    // expert's verdict file for this task (docs/decisions.d/<taskId>-expert.md,
    // per docs/roles/expert.md). No expert answer -> nothing is written and the
    // escalation packet stays exactly as before. A failed lesson never fails
    // the run: it only loses the lesson.
    try {
      const taught = teachNewClass({
        briefPath: `docs/decisions.d/${taskId}`,
        label: verdict.reason,
        response: "",
        symptom: result.message || verdict.reason,
        playbookPath: diagPlaybookPath,
      });
      if (taught.created) {
        // Re-read the playbook we just wrote to: the created entry is the
        // answer this very run needs, and the next run finds it the same way
        // (title = label, so the label path matches immediately).
        const again = diagnoseFailure({
          playbookPath: diagPlaybookPath,
          verdict: verdict.reason,
          pattern: "",
          message: "",
        });
        if (again.matched && again.entry) {
          diag.matched = true;
          diag.entry = again.entry;
          diag.source = again.source;
          const carriedNow = Number((parseTaskMetadata(task).diag_carry_count) || 0);
          if (carriedNow < 1) diagCarryHint = again.entry.response;
          console.log(`[${new Date().toISOString()}] cloud-diagnose: NEW CLASS created (${again.entry.title}) from the ` +
            `expert's answer for task ${taskId} - the next run of this class finds it by label`);
        }
      }
    } catch (e) {
      console.log(`[${new Date().toISOString()}] cloud-diagnose: teaching failed (${String(e && e.message || e).slice(0, 120)}) - ` +
        `the escalation packet is unaffected`);
    }
    console.log(`[${new Date().toISOString()}] cloud-diagnose: no class matched (verdict=${verdict.reason}) - ` +
      `the failure gets an escalation packet instead of a silent terminal row`);
  }
  // The gate decides its own verdict, because a decision made by a human is
  // not an input to classifyFailure(). The mapping lives in gateVerdict() so it
  // can be executed rather than eyeballed (tests/acceptance-gate.mjs, group L).
  const status = gateVerdict(gateOutcome, result)
    || diagStatusOverride
    || taskVerdictFromResult(result, { verdict, isPermanentBlock, retryBudgetExhausted });

  const blockedReason = isPermanentBlock ? (result.blockedReason || result.message || 'permanent founder-fixable blocker') : null;
  // The acceptance wait is consumed time in this run, not free time: a task
  // that sat in 'ждёт_приёмки' for twenty minutes used twenty minutes of the
  // job, and minutes_used is where the run's cost is read.
  const gateWaitedMs = gateOutcome && gateOutcome.waitedMs ? gateOutcome.waitedMs : 0;
  const minutesUsed = Math.ceil((workEnd - workStart + gateWaitedMs) / 60000);
  const secondsToFirstWork = Math.floor((workStart - startTime) / 1000);

  // The retry budget and the moment of the last failure live in metadata so
  // the dispatcher can re-pick a transient failure after RETRY_AFTER_SECONDS
  // without needing a new column on the live Turso table.
  const retryMetadata = (status === 'провал' || status === 'провал_фатальный')
    ? {
        retry_count: retryCount,
        retryable: verdict.retryable && !retryBudgetExhausted,
        retry_budget_exhausted: retryBudgetExhausted,
        failed_at: Math.floor(Date.now() / 1000),
        last_failure_reason: verdict.reason,
        last_failure_category: result.category || null,
        diag_class: diag.matched ? diag.entry.title : null,
        diag_source: diag.matched ? diag.source : null,
        diag_hint: diagCarryHint || null,
        diag_carry_count: Number((parseTaskMetadata(task).diag_carry_count) || 0) + (diagCarryHint ? 1 : 0),
      }
    : null;

  // ZOMBIE-HOTFIX, 2026-11-08: this write is the point of no return, and
  // until now it had no guard. When it throws - as it did on tasks 155/156
  // with "no such column: blocked_reason" - the executor died right here,
  // after 40 minutes of real work, having written nothing: no result, no
  // status, and the row still claiming 'выполняется'. The dispatcher will
  // never re-pick 'выполняется' (it is not in the SELECT), so those tasks
  // became permanent zombies that only a human could find by eye.
  //
  // The guard is not "swallow the error"; the task must still land in a state
  // someone can act on. So: primary write fails -> fall back to a minimal
  // write that names ONLY id, status and result. That is deliberate - a
  // fallback that also set blocked_reason would fail the same way this write
  // did and leave the zombie in place. Minimal means survivable.
  // The verdict is being written now, so this pass no longer needs the
  // crash guard - clearing it here stops a later throw (a Telegram or a tree
  // check) from re-releasing a task whose real verdict is already recorded.
  activeTaskIdForCrashGuard = null;
  let outcomeWritten = false;
  try {
    await client.execute({
      sql: 'UPDATE tasks SET status = ?, result = ?, actions_run_id = ?, seconds_to_first_work = ?, minutes_used = ?, paused_until = ?, blocked_reason = ? WHERE id = ?',
      args: [status, result.message, process.env.GITHUB_RUN_ID, secondsToFirstWork, minutesUsed, result.pausedUntil || null, blockedReason, taskId]
    });
    outcomeWritten = true;
  } catch (writeErr) {
    // The zombie guard. 'провал' is the founder's prescribed verdict for a
    // crashed write, and it is retryable, which is the honest call: an
    // infrastructure failure is not proof the brief is bad.
    console.log(`[${new Date().toISOString()}] OUTCOME_WRITE_FAILED: could not record the verdict for task ${taskId} (${redactSecrets(writeErr.message)}) - falling back to a minimal status write`);
    try {
      await client.execute({
        sql: `UPDATE tasks SET status = 'провал', result = ? WHERE id = ?`,
        args: [`WRITE-FAILED 2026-11-08: verdict could not be recorded (${redactSecrets(writeErr.message)}). Raw message: ${String(result.message || "").split("\n")[0]}`, taskId]
      });
      outcomeWritten = true;
      console.log(`[${new Date().toISOString()}] ZOMBIE_PREVENTED: task ${taskId} released from 'выполняется' via minimal fallback write`);
      process.exitCode = 1;
    } catch (fallbackErr) {
      // Both writes failed. The row is still 'выполняется' and there is no
      // safe move left that touches the DB - say so loudly and let the run
      // fail, rather than reporting success over a zombie.
      console.log(`[${new Date().toISOString()}] ZOMBIE_UNPREVENTED: even the minimal write failed for task ${taskId} (${redactSecrets(fallbackErr.message)}) - task remains in 'выполняется', needs manual cleanup`);
      process.exitCode = 1;
    }
  }

  if (retryMetadata && outcomeWritten) {
    // Retry bookkeeping is best-effort by design: a task whose verdict is
    // recorded must not become a zombie because its metadata did not fit.
    try {
      let prevMeta = {};
      try { prevMeta = task.metadata ? JSON.parse(task.metadata) : {}; } catch {}
      if (!prevMeta || typeof prevMeta !== "object") prevMeta = {};
      await client.execute({
        sql: 'UPDATE tasks SET metadata = ? WHERE id = ?',
        args: [JSON.stringify({ ...prevMeta, ...retryMetadata }), taskId]
      });
    } catch (metaErr) {
      console.log(`[${new Date().toISOString()}] RETRY_METADATA_UNWRITTEN: metadata not saved for task ${taskId} (${redactSecrets(metaErr.message)}) - the verdict above stands, the retry budget will restart on the next attempt`);
    }
  }

  // Ensure correct tree completion when jobs are completed or resumed
  // Call checkTreeCompletion for all terminal statuses so parent can be updated
  // based on all children's statuses (not just when a child succeeds).
  // The function internally handles both parent and child tasks appropriately.
  try {
    const treeRes = await checkTreeCompletion(taskId, task, client);
    if (treeRes && treeRes.treeComplete) {
      console.log(`[${new Date().toISOString()}] TREE_COMPLETION: tree finished successfully for parent ${treeRes.parentId} (${treeRes.completedSiblings}/${treeRes.totalSiblings} subtasks done)`);
      if (task.creator_id && treeRes.parentId) {
        await notifyTelegram(task.creator_id, `Дерево задач завершено: родительская задача ${treeRes.parentId} готова`);
      }
    }
  } catch (treeErr) {
    console.log(`[${new Date().toISOString()}] TREE_COMPLETION: check error: ${redactSecrets(treeErr.message)}`);
  }

  // Notify via Telegram to creator.
  // RETRY-BUDGET / blocked_reason, 2026-11-06: blocking left the status
  // column, so `${status}` alone stopped telling the owner a task was
  // BLOCKED (founder action required) rather than merely FAILED (retryable).
  // Name the axis explicitly in the owner-facing text - the distinction is
  // the whole point of "invalid_key needs a new key" vs "no_address needs the
  // brief edited", and tests/cloud_queue_contract.mjs asserts on it.
  // Blocked first, as the state the owner must act on - the status verdict is
  // secondary detail for a blocked task, and this is the one string that has
  // to let "invalid_key needs a new key" stand apart from a retryable провал.
  const notifyText = blockedReason
    ? `Задача ${taskId} заблокирована: ${result.message}`
    : `Задача ${taskId} ${status}: ${result.message}`;
  await notifyTelegram(task.creator_id, notifyText);

  // CLOUD-DIAGNOSE (2026-11-28): when no playbook class matched, the failure
  // is written as an escalation packet in this contour's own docs/decisions.d/
  // - the same path, the same REVIEW line and the same role contract the
  // local contour uses (docs/roles/expert.md, "Случай 2"). The queue does not
  // call a role: it records the packet and says where it is; the agent
  // delivers it to the expert.
  if (!diag.matched && (status === "провал" || status === "провал_фатальный" || blockedReason)) {
    try {
      const packetDir = fileURLToPath(new URL("../docs/decisions.d", import.meta.url));
      mkdirSync(packetDir, { recursive: true });
      const packetPath = path.join(packetDir, `${taskId}-escalation-packet.md`);
      writeFileSync(packetPath, buildEscalationPacket({
        id: taskId,
        reason: verdict.reason,
        where: "облачный исполнитель: после classifyFailure, класс не найден в playbook",
        brief: task.text,
        message: result.message,
        providerSide: Boolean(diag.entry && diag.entry.providerSide),
      }), "utf8");
      console.log(`[${new Date().toISOString()}] cloud-diagnose: escalation packet written - ${packetPath}`);
      await notifyTelegram(task.creator_id,
        `REVIEW: пакет эскалации записан - ${packetPath}; эксперта зовёт агент, не очередь`);
    } catch (packetErr) {
      // A packet that could not be written must not kill the run: the verdict
      // is already recorded, the packet is the additive part.
      console.log(`[${new Date().toISOString()}] cloud-diagnose: packet write failed: ${redactSecrets(packetErr.message)}`);
    }
  }

  // Failure alert for either 'провал' status OR blocked via blocked_reason (separate axis)
  if (status === 'провал' || status === 'провал_фатальный' || blockedReason) {
    await writeChatAlert({
      type: "failure",
      task: taskId,
      from: result.provider || null,
      to: null,
      error: String(result.message).split("\n")[0],
      details: result.message,
    });
  }

  // CLOUD-SIB-FATAL, 2026-11-05: a terminal failure freezes its sibling
  // chain unless someone resolves it. Only 'провал' qualifies - a paused
  // ('ожидает', provider sleeping until quota resets) or partial task is
  // expected to come back, and terminating its siblings here would destroy
  // work that is merely waiting. Every other branch above already kept the
  // old behavior. Founder's brief: "чтобы они не висели вечно".
  // RETRY-BUDGET: a retryable 'провал' must NOT freeze the chain (the task
  // is coming back); 'провал_фатальный' and 'провал' with a spent budget must.
  if (status === 'провал_фатальный' || (status === 'провал' && retryBudgetExhausted)) {
    try {
      const cascade = await blockDependentSiblings(
        { id: taskId, status, text: task.text, result: result.message, metadata: JSON.stringify({ ...(prevRetryCount ? { retry_count: retryCount } : {}), retry_budget_exhausted: retryBudgetExhausted, last_failure_reason: verdict.reason }) },
        client
      );
      if (cascade.waiting.length > 0) {
        await writeChatAlert({
          type: EXECUTION_EVENTS.SIB_CASCADE,
          task: taskId,
          from: null,
          to: null,
          error: `${cascade.waiting.length} sibling task(s) stay 'ожидает' after task ${taskId} failed terminally`,
          details: `Parent ${cascade.parentId}: waiting ${cascade.waiting.join(", ")}. ` +
            `Reason: predecessor ${taskId} is terminal and can never become 'готова', so the order ` +
            `guard skips the tail of the chain from every pass - nothing is cancelled, and the ` +
            `chain resumes when the owner restarts the parent (real case: task 155 AUTH 401 left ` +
            `156/157 parked; the 2026-11-05 'cancel the tail' answer was reversed 2026-11-24).`,
        }).catch(() => {});
      }
    } catch (cascadeErr) {
      console.log(`[${new Date().toISOString()}] SIB_CASCADE: unhandled: ${redactSecrets(cascadeErr.message)}`);
    }
  }

  // 2026-10-24: a daily-rate-limit pause gets its own chat_alerts type so
  // lifecycle consumers can tell "provider sleeps, will retry" apart from
  // a real failure. The task itself already carries the reason in result.
  if (result.paused && status === 'ожидает') {
    await writeChatAlert({
      type: EXECUTION_EVENTS.RATE_LIMIT_PAUSE,
      task: taskId,
      from: result.provider || null,
      to: null,
      error: String(result.message).split("\n")[0],
      details: result.message,
    });
  }

  // 2026-09-30: everything a task actually did or failed to do was written to
  // Turso and to Telegram, and NOTHING was written to this process's own
  // stdout - the run printed one line about the branch and then exited 0. So
  // GitHub reported a green workflow for a run whose task ended in
  // провал/заблокирована (real case: run 36687803570, task 64 - the real
  // blocker lived only in the database row). Print the verdict to the log and
  // exit non-zero when the task did not complete, so a green job means the
  // task was really done. The two early returns above (no pending task,
  // waiting on an unaccepted sibling) deliberately still exit 0 - those are
  // "nothing to do", not "the work failed".
  console.log(`[${new Date().toISOString()}] task ${taskId}: ${status} - ${String(result.message).split("\n")[0]}`);
  if (status !== "готова") process.exitCode = 1;
}

// The agent works INSIDE WORKDIR and nowhere else. Founder's decision
// 2026-08-22: a task arriving from a messenger turns text into work, and the
// only limit that is easy to state and easy to check is where it is allowed to
// touch.
//
// 2026-09-13: changed from "plexus" (a partial, hand-synced snapshot checked
// into this repo) to a real checkout of the actual product repo, done as a
// second checkout step in executor.yml (same lightweight job, no VM) - a real
// no_access diagnost verdict on plexus-doc-ce's task 11 showed briefs written
// against the real repo's paths (notes/, site/engine/, etc) structurally
// couldn't work against the stale snapshot. Founder confirmed: the queue
// should see the real repo. Still read-mostly by convention - see
// executor.yml's confinement check and plexus-corridor.yml's header for why
// nothing here pushes back to plexus-doc on its own.
// 2026-10-07: само объявление const WORKDIR переехало наверх файла (к
// CHECKPOINT_DIR, env-настраиваемое - рефакторинг задач CLOUD-MAINT-d).
// Здесь осталась вторая копия от того же рефакторинга, из-за которой файл
// перестал парситься (SyntaxError: Identifier 'WORKDIR' has already been
// declared, node --check падал ещё до правок Vertex). Копия убрана,
// исторические комментарии сохранены.


/**
 * Push any changes made in WORKDIR (plexus-doc) back to origin.
 * Called after successful task completion, before marking task as 'готова'.
 * Uses REPO_TOKEN from executor.yml environment (scoped to plexus-doc push).
 */
// EXECUTOR-COMMIT-VERIFICATION (2026-11-09). The one lawful way to be "done"
// with an empty working tree is to say so in the brief. A silent empty tree is
// indistinguishable from an agent that worked in the wrong directory.
// A MARKER IS A DECLARATION, NOT A MENTION (live finding, task 178, 2026-11-10).
// The previous regex matched the marker ANYWHERE in the brief, so a brief that
// merely QUOTES the rule - "do NOT declare [NO-ARTIFACT]" - silently unlocked
// the fake-done path. That is precisely the hole this guard exists to close,
// and quoting the rule is something the founder and Plexus do in briefs on
// purpose. Task 178 got 'готова' that way: its own artifact existed, but the
// verdict came from a false positive, not from verification.
//
// A declaration sits in the marker block at the top of the brief, like every
// other marker this file parses ([NO-TRIAGE], [BRANCH: x], [SIB ...]), so the
// regex is anchored to that block: optional whitespace, then any number of
// complete bracketed tokens, then the marker itself. A bare mention further
// down is NOT a declaration (fail-closed), and is logged loudly instead.
const NO_ARTIFACT_MARKER_RE = /^\s*(?:\[[^\]]*\]\s*)*\[\s*no-artifact\s*\]/i;
const NO_ARTIFACT_MENTION_RE = /\[\s*no-artifact\s*\]/i;
function briefDeclaresNoArtifact(text) { return NO_ARTIFACT_MARKER_RE.test(String(text || "")); }

// MANIFEST-PREFLIGHT (2026-11-11, live run 182 - the founder's "критический
// фикс правил и гвардов"): the two declarations a brief must carry BEFORE an
// agent is allowed to run, checked before a token is spent rather than after
// the work is done.
//
// Why it is a pre-flight and not another stage check: the failure it prevents
// is not recoverable by the stage checks. Task 182 ("Создай файл
// test-gate.txt...", no manifest) was worked by an agent running under
// DSH_PERMISSION_MODE=danger-full-access, which committed AND pushed its own
// commit to origin/main. The stage check caught it and named it
// (AGENT-PUSHED-OUTSIDE-MANIFEST) - but the commit was already on GitHub, and
// rollbackLocalWork() resets the local tree only: it cannot recall a commit
// from origin. The gate detected the hole after the work had already leaked
// through it. Detection after the fact is not a barrier, so the declaration is
// now required up front: an agent that has nothing lawful to commit never gets
// the chance to commit unlawfully in the first place.
//
// The branch rule rides the same pre-flight (queue-engine/AGENTS.md, section
// "Branching Rules", 2026-11-11): a brief that names no branch silently lands
// the checkout on the default branch - which for every product repo touched so
// far IS main - and that silent default is the same hole with a different
// name. "main" must be a decision, not a fallback.
//
// Returns null when the brief is lawful, or the reason string the task must
// fail with (verbatim codes: MISSING-MANIFEST, BRANCH-NOT-DECLARED).
function briefDeclarationGaps(text) {
  const raw = String(text || "");
  const gaps = [];
  if (!briefDeclaresNoArtifact(raw) && briefManifest(raw).length === 0) {
    gaps.push("MISSING-MANIFEST: brief must declare MANIFEST or [NO-ARTIFACT] (live run 182: without a manifest the agent committed and pushed its own test-gate.txt to origin/main, and a violation is only ever named AFTER the commit is on GitHub)");
  }
  const namedBranch = BRANCH_MARKER_RE.exec(raw) || BRANCH_COLON_RE.exec(raw);
  if (!namedBranch) {
    gaps.push("BRANCH-NOT-DECLARED: brief must name [BRANCH: x] - a checkout that silently lands on the default branch is not a branch decision (that default is main, and task 182's unmanifesged push landed there the same way)");
  }
  return gaps.length > 0 ? gaps.join(" | ") : null;
}
function mentionsNoArtifactMarker(text) {
  const s = String(text || "");
  return NO_ARTIFACT_MENTION_RE.test(s) && !NO_ARTIFACT_MARKER_RE.test(s);
}

// Set by pushTaskArtifacts when it refuses to call the push a success, so the
// caller names the real reason in the verdict instead of a generic one.
let lastArtifactPushReason = "";

// B3 (2026-11-23): the pending ref that was ACTUALLY written by the last
// pushPendingBranch() call - the task's own `pending/task-<id>`, or the unique
// `pending/task-<id>-<short sha>` when the first was already taken. Read this
// AFTER the push, never the name built before it: metadata.pending_branch must
// name the ref the merge workflow can find.
let lastPendingBranchRef = "";

// Exported as a function rather than the binding itself: a live `let` cannot
// be re-exported by value, and a test must read the reason AFTER the call.
function getLastArtifactPushReason() { return lastArtifactPushReason; }
function getLastPendingBranchRef() { return lastPendingBranchRef; }

// Literal newline as a named constant: this file once carried a source-escape
// that a review could mistake for a real line break.
const SPLIT_NL = "'\n'";

// ---------------------------------------------------------------------------
// ACCEPTANCE GATE (PUSH-AFTER-ACCEPTANCE, BACKLOG item 3, Variant A, 2026-11-10)
//
// What this is and why. Until 2026-11-10 the cloud executor pushed artifacts
// to origin INSIDE the success path, BEFORE the verdict was written. The
// comment at the call site literally said "Push artifacts to origin BEFORE
// marking task as done", and the final status write came after the push. For
// the Plexus canon (canon/START-HERE.md, rule of 2026-11-10: "after the
// founder accepts, the executor pushes - the acceptance is the barrier, not
// the push") that order was the wrong way round: a commit landed in the shared
// repository while the task had been accepted by neither the founder nor the
// artifact guard, and an unaccepted (possibly failing) task left its artifacts
// on origin permanently.
//
// Variant A - acceptance inside the run - was chosen because a GitHub Actions
// runner is ephemeral: a local commit left to wait for acceptance between runs
// dies with the runner, so "wait for Turso to say 'принята'" can only be done
// by a live process. That makes the wait loop belong inside this same run, and
// it reuses the already-planned [JOINT]/awaiting_human mechanism (BACKLOG item
// 35) instead of inventing a second acceptance channel.
//
// Order is now:
//   1. doWork finished, artifacts exist (the guard decides BEFORE the human is
//      asked - asking someone to accept an empty tree is exactly the hole this
//      gate would otherwise reopen);
//   2. stageTaskArtifacts(): a LOCAL commit, no push;
//   3. status 'ждёт_приёмки' + the founder is asked (Turso status column, and a
//      Telegram note to the task's creator);
//   4. waitForAcceptance(): polls the row for up to ACCEPTANCE_WINDOW_MINUTES;
//        'принята'    -> pushAcceptedArtifacts (push + commitReachedOrigin) -> 'готова'
//        'отклонена'          -> rollbackLocalWork -> 'провал_фатальный'
//        timeout (no decision) -> the commit is pushed to its OWN ref
//                                 `pending/task-<id>` (never to the working
//                                 branch) and the row becomes
//                                 ACCEPT_OVERDUE_STATUS - see
//                                 pushPendingBranch() and the merge plan
//                                 (docs/DECISIONS.md, PENDING-BRANCH-MERGE)
//   5. Fail-closed is unchanged: an empty tree, or a push that did not verify
//      on origin, is 'провал' and never 'готова'.
//
// Two limits, stated on purpose rather than left to be discovered:
//   - the window is measured from the moment staging finished, and a run cannot
//     outlive JOB_CAP_MINUTES (180). 180 - 120 (the slowest single unit) = 60,
//     which is exactly what ACCEPTANCE_WINDOW_MINUTES defaults to, so a window
//     is never shortened by the work that preceded it; if a pass somehow runs
//     past the cap the runner kills it and the crash guard books 'провал'
//     (retryable - the brief is fine, the pass just died);
//   - a timeout is preserved, not destroyed: the commit goes to
//     `pending/task-<id>`, a ref of its own, so the runner's death costs nothing.
//     The working branch is never written this way - that is still the
//     acceptance's job, and that is the whole point of the separation;
//   - rollbackLocalWork() does `git reset --hard` and deliberately NOT `git
//     clean`: untracked files the agent never staged stay behind. They die with
//     the runner and were never pushed, so deleting a stranger's files to tidy
//     up would cost more than the tidiness is worth.
// ---------------------------------------------------------------------------
const ACCEPT_WAITING_STATUS = 'ждёт_приёмки';
const ACCEPT_ACCEPTED_STATUS = 'принята';
const ACCEPT_REJECTED_STATUS = 'отклонена';
// Overdue: the window closed with no decision. NOT 'провал_фатальный' and NOT
// rolled back - the two are different problems. A rejection is a decision (the
// work is wrong: destroy it); a silence is not (the work may be right and the
// owner simply has not looked yet: destroying it would throw away the whole
// attempt on the strength of nobody answering). The row therefore sits in its
// own status, outside both the dispatcher's SELECT and the retry budget, until
// a human makes a decision.
const ACCEPT_OVERDUE_STATUS = 'ждёт_приёмки_просрочено';
// JOB CAP, 2026-11-10 (founder's brief, Plexus's acceptance-gate blockers):
// the run's total budget and the acceptance window are now named constants
// instead of a number that lived only in a workflow comment.
//   JOB_CAP_MINUTES (180) is the whole run - work AND waiting.
//   ACCEPTANCE_WINDOW_MINUTES (60) is what is left for a decision once the work
//   itself has finished staging.
// The arithmetic the founder stated: the slowest single unit of work is ~120
// minutes, and 180 - 120 = 60, so the window survives even that. Before this
// change the window defaulted to the same 90 minutes the whole run was capped
// at, which made the two numbers compete: a long task could consume the entire
// budget before anyone was asked anything.
// The constant is only honest if the runner agrees - executor.yml's
// `timeout-minutes` is raised to the same 180 in this change, because GitHub
// kills the job there regardless of what this file says.
const JOB_CAP_MINUTES = 180;
const ACCEPTANCE_WINDOW_MINUTES = 60;
const ACCEPTANCE_WAIT_MS = ACCEPTANCE_WINDOW_MINUTES * 60 * 1000;
const ACCEPTANCE_POLL_MS = Number(process.env.ACCEPTANCE_POLL_MS) || 30000;

// Commit title: the first meaningful line of the brief, markers stripped.
//
// Until 2026-11-10 the message was the first line of `git status --porcelain`
// truncated to 50 characters, which is why plexus-doc carries commits like
// "task 172: ?? notes/" and "task 164: M canon/content/bundle-language.md" -
// what read as a careless author was in fact a machine signature. The title
// now comes from the brief the author actually wrote; the file list lives in
// the diff, which is where it was always inspectable.
function briefTitle(text) {
  for (const raw of String(text || "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    // Marker blocks ([NO-TRIAGE], [BRANCH: x], [NO-ARTIFACT], ...) are the
    // brief's syntax, not its title.
    const title = line.replace(/\[[^\]]*\]/g, " ").replace(/[`#>*_~]/g, " ").replace(/\s+/g, " ").trim();
    if (title) return title.replace(/:$/, "").slice(0, 72).trim();
  }
  return "artifact push";
}

// The artifact manifest: which files this task is allowed to put in a commit.
//
// Before 2026-11-10 staging was `git add -A`, so every commit also carried
// whatever else was lying in the work tree - the stray .bin files, the
// CHECKPOINT_DIR copies, half-written scratch. That is how a single task's push
// came to contain files no brief ever named (DECISIONS.md, the push audit).
//
// Sources, in order of seniority:
//   1. an explicit manifest in the brief - a "MANIFEST:"/"FILES:"/"ARTIFACTS:"
//      line, written by the brief's author, which is what the posting rules
//      already demand;
//   2. otherwise the file paths named in the agent's own report (result text):
//      backticked paths, or paths behind "File(s)/Path/Created/Modified/Added".
//
// Neither source grants the whole tree. Every candidate is filtered to paths
// that exist as regular files inside the work directory, so a typo, a branch
// name in backticks or a directory cannot silently widen the commit.
// The BRIEF's own declaration, and only that.
//
// Split out of artifactFileList on 2026-11-10 for one reason: the
// AGENT-PUSHED-OUTSIDE-MANIFEST check has to ask "did the brief authorise
// these files?" - a question the agent must not be able to answer about itself.
// Anything the agent's own report says is therefore excluded here; the agent's
// paths stay usable for STAGING files it wrote, but they cannot authorise an
// agent-made commit.
function briefManifest(taskText) {
  const out = [];
  const seen = new Set();
  const add = (token) => {
    let v = String(token == null ? "" : token).trim();
    v = v.replace(/^[`"'(\[{]+/, "").replace(/[`"')\]},;:.]+$/, "");
    if (!v) return;
    if (v.startsWith("-")) return;      // never a command-line-looking token
    if (v.includes("..")) return;       // never a path leaving the tree
    if (/\/$/.test(v)) return;          // a trailing slash names a directory, and `git add -- dir` sweeps the tree
    if (/[*?]/.test(v)) return;         // no globs: we stage names, not patterns
    if (v.length > 400) return;
    if (seen.has(v)) return;
    seen.add(v);
    out.push(v);
  };
  const brief = String(taskText || "");
  // Two shapes, and both belong to the BRIEF (never to the agent's report):
  //   1. a MANIFEST: line of its own - the canonical form, unchanged;
  //   2. an inline "MANIFEST: a.md, b.md" that follows a sentence, which is how
  //      briefs are actually written.
  //
  // Shape 2 exists because of a live false rejection (task 185, 2026-11-11): a
  // brief the founder wrote as prose ("...создан. MANIFEST: test-fake.txt.") was
  // refused by the pre-flight with MISSING-MANIFEST even though it named its
  // artifact file in full view. A false 'провал' is recoverable, but it costs
  // the whole task and reads to the author as "the gate is broken", so the
  // declaration is read wherever in the brief it is written.
  //
  // The guard against prose: the inline capture is a token sequence of
  // path-shaped characters (letters, digits, dot, slash, dash, underscore)
  // separated by commas/whitespace, and it only counts when at least one token
  // is a real path (an extension or a slash). "declare MANIFEST: in your
  // report" therefore arms nothing, "MANIFEST: test-fake.txt" arms the file.
  // Fail-closed direction preserved: a mention is not a declaration.
  const manifestRe = /^[ \t>*-]*(?:manifest|files?|artifacts?)[ \t]*:[ \t]*(.+)$/gim;
  const inlineRe = /(?:^|[.!?;\n]\s*|\s{2,})(?:manifest|files?|artifacts?)[ \t]*:[ \t]*((?:[A-Za-z0-9._/-]+[ \t]*,?[ \t]*)+)/gi;
  const looksLikePath = (tok) => {
    // A trailing full stop belongs to the sentence, not to the filename:
    // "MANIFEST: test-fake.txt. BRANCH: x" ends the entry with a period, and
    // testing the raw token would reject the very declaration it is checking.
    const clean = String(tok).replace(/[.,;:'"`()\[\]]+$/, "");
    return /\.[A-Za-z0-9]{1,12}$/.test(clean) || clean.includes("/");
  };
  let m;
  while ((m = manifestRe.exec(brief)) !== null) {
    for (const tok of m[1].split(/[\s,;]+/)) add(tok);
  }
  while ((m = inlineRe.exec(brief)) !== null) {
    const tokens = m[1].split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean);
    if (!tokens.some(looksLikePath)) continue;
    // Only the PATHS from an inline entry - the capture may legitimately run
    // into the next sentence's words ("MANIFEST: a.txt. BRANCH: x" captures
    // "a.txt. BRANCH"), and a marker word is not an artifact.
    for (const tok of tokens) if (looksLikePath(tok)) add(tok);
  }
  return out;
}

// The paths the agent's own report names. These are enough to STAGE files the
// agent wrote (that is what the fallback is for) and never enough to authorise
// a commit the agent made itself.
function reportFileList(resultText) {
  const out = [];
  const seen = new Set();
  const add = (token) => {
    let v = String(token == null ? "" : token).trim();
    v = v.replace(/^[`"'(\[{]+/, "").replace(/[`"')\]},;:.\/]+$/, "");
    if (!v) return;
    if (v.startsWith("-")) return;
    if (v.includes("..")) return;
    if (/\/$/.test(v)) return;
    if (/[*?]/.test(v)) return;
    if (v.length > 400) return;
    if (seen.has(v)) return;
    seen.add(v);
    out.push(v);
  };
  const report = String(resultText || "");
  const tickRe = /`([^`\n]+)`/g;
  let m;
  while ((m = tickRe.exec(report)) !== null) add(m[1]);
  const labeledRe = /^[ \t>*-]*(?:files?|paths?|created|modified|added|edited|artifacts?)[ \t]*:[ \t]*(.+)$/gim;
  while ((m = labeledRe.exec(report)) !== null) {
    for (const tok of m[1].split(/[\s,;]+/)) add(tok);
  }
  return out;
}

// What staging is allowed to add: the brief's manifest first, the agent's
// report second. (The two are deliberately separate functions above - the split
// is not cosmetic.)
function artifactFileList(taskText, resultText) {
  return [...briefManifest(taskText), ...reportFileList(resultText)];
}

// The files the agent's own commit introduced, as plain paths. Used by the
// AGENT-PUSHED-OUTSIDE-MANIFEST check: `git diff --name-only <pass start> HEAD`
// is the exact set the commit added on top of the tree the executor found.
function filesAddedSince(preWorkSha, dir) {
  if (!preWorkSha) return [];
  try {
    return execSync(`git diff --name-only ${preWorkSha} HEAD`, { cwd: dir, stdio: "pipe" })
      .toString().trim().split("\n").map((s) => s.trim()).filter(Boolean);
  } catch { return []; }
}

// Keep only the manifest entries that are real files in `dir`. A manifest entry
// that names something absent, or a directory, is not staged: `git add --` on a
// directory would sweep the tree, which is the thing being removed.
function existingFilesIn(files, dir) {
  const kept = [];
  for (const f of files) {
    try {
      if (statSync(path.join(dir, f)).isFile()) kept.push(f);
    } catch { /* absent, or unreadable: not staged */ }
  }
  return kept;
}

// Stage exactly these paths and report what did not stage.
function stageFilesFromManifest(files, dir) {
  const staged = [];
  const skipped = [];
  for (const f of files) {
    try {
      // `--` plus a JSON-quoted value: no token can be read as a flag, and no
      // quote in a path can break out of the command.
      execSync(`git add -- ${JSON.stringify(f)}`, { cwd: dir, stdio: "pipe" });
      staged.push(f);
    } catch { skipped.push(f); }
  }
  return { staged, skipped };
}

// The local commit. NO push happens here - that is the whole point of the gate:
// this is the artifact, and pushing it is the founder's decision.
function commitTaskArtifacts(taskText, taskId, dir) {
  execSync("git config user.name 'queue-engine[bot]'", { cwd: dir, stdio: "pipe" });
  execSync("git config user.email 'queue-engine@users.noreply.github.com'", { cwd: dir, stdio: "pipe" });
  const commitMsg = `task ${taskId}: ${briefTitle(taskText)}`;
  execSync(`git commit -m ${JSON.stringify(commitMsg)}`, { cwd: dir, stdio: "pipe" });
  return execSync("git rev-parse HEAD", { cwd: dir, stdio: "pipe" }).toString().trim();
}

// Everything that can be learned about the branch/HEAD without dying: a repo
// with no commit at all makes `rev-parse HEAD` throw, and that must land on "no
// artifacts", not on the generic "push failed" catch.
function currentBranchAndHead(dir) {
  let branch = "";
  let head = "";
  try {
    branch = execSync("git branch --show-current", { cwd: dir, stdio: "pipe" }).toString().trim();
    head = execSync("git rev-parse HEAD", { cwd: dir, stdio: "pipe" }).toString().trim();
  } catch { branch = ""; head = ""; }
  return { branch, head };
}

// Stage the artifacts WITHOUT pushing. Returns:
//   { ok:false, reason }         - nothing stageable: fail closed, no gate
//   { ok:true, needsGate:false } - the brief declared [NO-ARTIFACT]: a text
//                                  report is the artifact and there is nothing
//                                  to put on origin, so no push - and no gate -
//                                  applies. The marker stays an escape hatch
//                                  from a FILE artifact, not from the push.
//   { ok:true, needsGate:true, branch, stagedSha, source } - a local commit
//                                  exists and must be accepted before pushing.
function stageTaskArtifacts(taskText, preWorkSha, resultText, branchGuard = null) {
  const declaredNoArtifact = briefDeclaresNoArtifact(taskText);
  if (!declaredNoArtifact && mentionsNoArtifactMarker(taskText)) {
    console.log(`[${new Date().toISOString()}] push: WARNING - brief mentions [NO-ARTIFACT] but does not declare it in the marker block - the escape hatch is NOT armed`);
  }
  try {
    const treeStatus = execSync("git status --porcelain", { cwd: WORKDIR, stdio: "pipe" }).toString().trim();
    const { branch: branchNow, head: headNow } = currentBranchAndHead(WORKDIR);

    if (!treeStatus) {
      if (declaredNoArtifact) {
        console.log(`[${new Date().toISOString()}] stage: [NO-ARTIFACT] declared and the tree is clean - the report is the artifact, nothing to push and no gate`);
        return { ok: true, needsGate: false, branch: branchNow, stagedSha: headNow, reason: "brief declared [NO-ARTIFACT]; no file artifact, so no push and no gate" };
      }
      // A clean tree is not proof that nothing happened: the agent may have
      // committed its own work (live finding, task 178 - its commit landed
      // while this branch was calling the tree "no artifacts"). If HEAD moved
      // during this pass, that commit IS the artifact: gate it, and push it
      // only if the founder accepts.
      if (preWorkSha && headNow && preWorkSha !== headNow) {
        // The agent committed its own work. A commit is the artifact, and it is
        // gated like any other - but an agent running under
        // DSH_PERMISSION_MODE=danger-full-access can also PUSH on its own, which
        // would make the whole gate advisory. So the commit's file list is
        // checked against what the BRIEF declared.
        //
        // Only the brief's MANIFEST:/FILES: lines count here, not the agent's
        // own report: a check the agent can satisfy by naming its own work is
        // not a check. A brief that declares no manifest therefore has no
        // lawful agent commit at all - the agent stages files and lets the
        // executor commit them, which is the shape the manifest rule already
        // expects (queue-engine/AGENTS.md section 5).
        if (!branchNow) {
          lastArtifactPushReason = `AGENT-PUSHED-OUTSIDE-MANIFEST: the agent's own commit ${headNow.slice(0, 8)} moved HEAD, but HEAD is detached - there is no branch to accept against, and an unmanifesged commit cannot be gated`;
          console.log(`[${new Date().toISOString()}] stage: FAILED - ${lastArtifactPushReason}`);
          return { ok: false, reason: lastArtifactPushReason, violation: "AGENT-PUSHED-OUTSIDE-MANIFEST", preserve: true, preserveBranch: branchNow };
        }
        // BRANCH GUARD: if the hook or its allow list changed during the run,
        // the guard was tampered with - the same violation class as a push
        // outside the manifest (preserved, not rolled back, terminal).
        // The whole installed set, not just the first ref: since defect #1 the
        // install carries the pending ref AND its fallback namespace, so a
        // verify that hands over only the first one reads a clean install as
        // tampering - which parked legitimate runs in the overdue window without
        // ever waiting for the founder's verdict.
        const guardRefs = branchGuard
          ? (branchGuard.pendingRefs || (branchGuard.pendingRef ? [branchGuard.pendingRef] : []))
          : [];
        if (branchGuard && !verifyBranchGuard(WORKDIR, branchGuard.digest, guardRefs)) {
          lastArtifactPushReason = `BRANCH-GUARD-TAMPERED: the pre-push hook or its allow list changed during the run ` +
            `(hook digest ${branchGuard.digest.slice(0, 12)}); the gate is not evidence anymore`;
          console.log(`[${new Date().toISOString()}] stage: VIOLATION (preserved for review) - ${lastArtifactPushReason}`);
          return { ok: false, reason: lastArtifactPushReason, violation: "BRANCH-GUARD-TAMPERED", preserve: true };
        }
        const declared = briefManifest(taskText);
        const added = filesAddedSince(preWorkSha, WORKDIR);
        const declaredSet = new Set(declared);
        const outside = added.filter((f) => !declaredSet.has(f));
        if (declared.length === 0 || outside.length > 0) {
          const landedAlready = commitReachedOrigin(branchNow, WORKDIR);
          const detail = declared.length === 0
            ? `the brief declares no MANIFEST:/FILES: list, so no agent-made commit is lawful (the agent stages its files and the executor commits them)`
            : `${outside.length} committed file(s) are outside the brief's manifest: ${outside.slice(0, 5).join(", ")}${outside.length > 5 ? ", ..." : ""}`;
          lastArtifactPushReason = `AGENT-PUSHED-OUTSIDE-MANIFEST: the agent's own commit ${headNow.slice(0, 8)} moved HEAD on ${branchNow}, but ${detail}${landedAlready ? ` - and that commit ALREADY reached origin/${branchNow} (${String(landedAlready).slice(0, 8)}), which no local reset can recall` : ""}`;
          // 2026-11-11 (founder's brief, S15 follow-up): this violation is NO
          // LONGER rolled back. Rolling back destroyed the evidence and the
          // work together, which satisfied nobody - the founder could neither
          // see the violation nor save the work. The commit is preserved into
          // this task's own pending ref (pushPendingBranch, exactly as the
          // overdue-window path does) and the row becomes
          // 'ждёт_приёмки_просрочено' with metadata.pending_branch, so a human
          // can inspect and accept it. The caller (run()) does the pushing and
          // the row writes, because both are async and a Turso row is not
          // stageTaskArtifacts' business.
          console.log(`[${new Date().toISOString()}] stage: VIOLATION (preserved for review, NOT rolled back) - ${lastArtifactPushReason}`);
          return { ok: false, reason: lastArtifactPushReason, violation: "AGENT-PUSHED-OUTSIDE-MANIFEST", preserve: true, preserveBranch: branchNow, preserveSha: headNow, manifest: added };
        }
        console.log(`[${new Date().toISOString()}] stage: the agent's own commit ${headNow.slice(0, 8)} on ${branchNow} is inside the brief's manifest (${added.length} file(s)) - staged for acceptance, not pushed`);
        return { ok: true, needsGate: true, branch: branchNow, stagedSha: headNow, source: "the agent's own commit", manifest: added };
      }
      // COMMIT-VERIFICATION FIX 1 (unchanged): an empty tree is NOT success.
      lastArtifactPushReason = `no artifacts: git status --porcelain is empty in ${WORKDIR} and HEAD did not move during this pass (${preWorkSha ? preWorkSha.slice(0, 8) : "no starting SHA"}), so nothing was staged and the task did not declare [NO-ARTIFACT]`;
      console.log(`[${new Date().toISOString()}] stage: FAILED - ${lastArtifactPushReason}`);
      return { ok: false, reason: lastArtifactPushReason };
    }

    // Dirty tree: stage the manifest, not the tree.
    const manifest = existingFilesIn(artifactFileList(taskText, resultText), WORKDIR);
    const { staged, skipped } = stageFilesFromManifest(manifest, WORKDIR);
    const stagedNow = execSync("git diff --cached --name-only", { cwd: WORKDIR, stdio: "pipe" }).toString().trim();
    if (!stagedNow) {
      lastArtifactPushReason = `no artifacts: the work tree is dirty (${treeStatus.split(SPLIT_NL).length} change(s)) but the manifest matched no existing file (brief manifest + report paths: ${manifest.length === 0 && skipped.length === 0 ? "none named" : `staged ${staged.length}, skipped ${skipped.length}`}), so nothing was staged - 'git add -A' was removed from this path on 2026-11-10 and a commit is not made from an unnamed file set`;
      console.log(`[${new Date().toISOString()}] stage: FAILED - ${lastArtifactPushReason}`);
      return { ok: false, reason: lastArtifactPushReason };
    }
    if (!branchNow) {
      lastArtifactPushReason = `staged ${stagedNow.split(SPLIT_NL).length} file(s) but HEAD is detached - there is no branch to accept against, so nothing was committed`;
      console.log(`[${new Date().toISOString()}] stage: FAILED - ${lastArtifactPushReason}`);
      return { ok: false, reason: lastArtifactPushReason };
    }
    const sha = commitTaskArtifacts(taskText, process.env.TASK_ID, WORKDIR);
    const leftover = execSync("git status --porcelain", { cwd: WORKDIR, stdio: "pipe" }).toString().trim();
    console.log(`[${new Date().toISOString()}] stage: committed ${stagedNow.split(SPLIT_NL).length} file(s) from the manifest as ${sha.slice(0, 8)} ("task ${process.env.TASK_ID}: ${briefTitle(taskText)}")${leftover ? `; ${leftover.split(SPLIT_NL).length} tree change(s) intentionally left out of the manifest` : ""}`);
    return { ok: true, needsGate: true, branch: branchNow, stagedSha: sha, source: "manifest commit", manifest: staged };
  } catch (err) {
    lastArtifactPushReason = `stage failed: ${redactSecrets(err.message)}`;
    console.log(`[${new Date().toISOString()}] stage: FAILED - ${lastArtifactPushReason}`);
    return { ok: false, reason: lastArtifactPushReason };
  }
}

// The push that the gate releases. COMMIT-VERIFICATION FIX 2 is unchanged and
// stays here: `git push` exiting 0 is not proof the commit is on GitHub, so the
// remote's own ref is read back and compared.
async function pushAcceptedArtifacts(branch, dir) {
  if (!branch) {
    lastArtifactPushReason = "no branch to push: HEAD is detached";
    return false;
  }
  // BRANCH GUARD: the founder's verdict is what releases the target ref. The
  // executor adds it to the allow list immediately before its own push - the
  // run itself never can, and the hook stays in place for the whole task life.
  try {
    allowPushRef(dir, `refs/heads/${branch}`);
  } catch { /* an absent guard means there is nothing to allow - the executor's own push stays unconditional by design */ }
  const pushResult = await pushBranch(branch, dir);
  const landed = commitReachedOrigin(branch, dir);
  if (!landed) {
    lastArtifactPushReason = `commit not on GitHub: origin refs/heads/${branch} does not point at local HEAD after push (push output: ${String(pushResult || "").split(SPLIT_NL)[0]}) - an exit-0 push whose ref never landed is otherwise indistinguishable from a good one`;
    console.log(`[${new Date().toISOString()}] push: FAILED - ${lastArtifactPushReason}`);
    return false;
  }
  console.log(`[${new Date().toISOString()}] push: accepted - ${String(landed).slice(0, 8)} on origin/${branch}, verified against the remote ref`);
  return landed;
}

// PUSH-AFTER-ACCEPTANCE, blocker 3 (founder's brief 2026-11-10): a window that
// expires with no decision used to leave the work only in the runner - and the
// runner is ephemeral, so the work died with it. It is now pushed to a
// SEPARATE ref namespace, `pending/task-<id>`, and never to the working branch.
//
// This is the one place in this file where a push happens without an
// acceptance, and it is deliberately narrow:
//   - the target branch is never written - `pending/` is a different namespace,
//     so the branch the canon and the repo read stays exactly as it was;
//   - only the timeout path does this. A REJECTION still rolls the work back
//     and pushes nothing, because a rejection is a decision and a silence is not;
//   - the ref is named after the task, so it is findable by a human without a
//     query, and deletable with `git push origin :refs/heads/pending/task-<id>`.
// The merge back is a founder decision, documented in docs/DECISIONS.md
// (PENDING-BRANCH-MERGE) - this function only preserves, it never decides.
function pendingBranchName(taskId) {
  return `pending/task-${String(taskId).replace(/[^A-Za-z0-9_-]/g, "")}`;
}

// Push one commit into the task's pending ref and verify it landed. Returns the
// remote SHA on success, or null (with lastArtifactPushReason set) on failure -
// a failed preservation is NOT a reason to fail the task: the row still becomes
// overdue, and the recorded result says the work is gone.
// 2026-12-02, defect #1 (Plexus): five plexus-doc runs between 13:27 and 14:02
// produced local commits and not ONE of them was preserved - "pending push
// failed on the unique ref too: Command failed: git push origin HEAD:... error:
// failed to push some refs", with no reason line. The same path had worked four
// times that very morning, so the cause was never in the code: it was on the
// remote, and the code was throwing the remote's explanation away.
//
// execSync attaches the process's real stderr to `err.stderr` (and err.output),
// while `err.message` is only "Command failed: <cmd>" plus, at best, the last
// line. Every branch rejection, permission failure and "cannot store object"
// that git prints lives in that stderr - so a push reason built from
// err.message alone is a blind spot: the operator sees "some refs" and has to
// guess which ref and why. This helper keeps the command text, then appends the
// masked stderr, always.
function pushFailureReason(prefix, err) {
  const raw = err && err.stderr ? String(err.stderr) : (err && err.message ? String(err.message) : String(err));
  const out = raw.trim();
  return `${prefix}: ${redactSecrets(out)}`;
}

async function pushPendingBranch(taskId, dir) {
  const ref = pendingBranchName(taskId);
  // Defence in depth, the same shape as pushBranch: a name built from an id
  // that reached a shell command must be checked before it gets there.
  if (!/^pending\/task-[A-Za-z0-9_-]+$/.test(ref)) {
    lastArtifactPushReason = `refusing unsafe pending ref name ${JSON.stringify(ref)}`;
    return null;
  }
  // B3 (2026-11-23): the ref the preservation ACTUALLY used. Starts as the
  // task's own name; the catch below moves it to the unique ref when the named
  // one is already taken. metadata.pending_branch must record the written one.
  lastPendingBranchRef = ref;
  try {
    execSync(`git push origin HEAD:${JSON.stringify(ref)}`, { cwd: dir, stdio: "pipe" });
    const landed = commitReachedOrigin(ref, dir);
    if (!landed) {
      lastArtifactPushReason = `commit not on GitHub: origin refs/heads/${ref} does not point at local HEAD after the push - an exit-0 push whose ref never landed is indistinguishable from preservation`;
      console.log(`[${new Date().toISOString()}] pending: FAILED - ${lastArtifactPushReason}`);
      return null;
    }
    console.log(`[${new Date().toISOString()}] pending: ${String(landed).slice(0, 8)} pushed to origin/${ref} and verified against the remote ref (the working branch was not touched)`);
    return landed;
  } catch (err) {
    const msg = redactSecrets(err.message);
    // B3 (founder's brief 2026-11-23, incident 193-202): a non-fast-forward
    // means somebody already wrote to this task's pending ref - a retried pass
    // or an earlier preserved violation. The old behaviour was to give up and
    // let the work die with the ephemeral runner. Force-push is forbidden: it
    // would erase the earlier preservation. The work is therefore kept under a
    // UNIQUE ref named after this task's own commit, and the recorded
    // metadata points at the ref that was actually written.
    if (/non-fast-forward|fetch first|rejected|already exists/i.test(msg)) {
      try {
        const sha = execSync("git rev-parse --short HEAD", { cwd: dir, stdio: "pipe" }).toString().trim();
        const uniqueRef = `${ref}-${sha}`;
        if (!/^pending\/task-[A-Za-z0-9_-]+$/.test(uniqueRef)) {
          lastArtifactPushReason = `pending push refused: unsafe unique ref ${JSON.stringify(uniqueRef)}`;
          console.log(`[${new Date().toISOString()}] pending: FAILED - ${lastArtifactPushReason}`);
          return null;
        }
        execSync(`git push origin HEAD:${JSON.stringify(uniqueRef)}`, { cwd: dir, stdio: "pipe" });
        const uniqueLanded = commitReachedOrigin(uniqueRef, dir);
        if (!uniqueLanded) {
          lastArtifactPushReason = `commit not on GitHub: origin refs/heads/${uniqueRef} does not point at local HEAD after the push`;
          console.log(`[${new Date().toISOString()}] pending: FAILED - ${lastArtifactPushReason}`);
          return null;
        }
        lastPendingBranchRef = uniqueRef;
        console.log(`[${new Date().toISOString()}] pending: ${String(uniqueLanded).slice(0, 8)} pushed to origin/${uniqueRef} (the named ref ${ref} was already taken and was NOT overwritten) and verified against the remote ref`);
        return uniqueLanded;
      } catch (retryErr) {
        lastArtifactPushReason = pushFailureReason("pending push failed on the unique ref too", retryErr);
        console.log(`[${new Date().toISOString()}] pending: FAILED - ${lastArtifactPushReason}`);
        return null;
      }
    }
    lastArtifactPushReason = pushFailureReason('pending push failed', err);
    console.log(`[${new Date().toISOString()}] pending: FAILED - ${lastArtifactPushReason}`);
    return null;
  }
}

// Kept as the composition of the two halves, for callers that must not wait
// (tests, and any path where a human has already accepted by construction).
async function pushTaskArtifacts(taskText, preWorkSha, resultText) {
  const staged = stageTaskArtifacts(taskText, preWorkSha, resultText);
  if (!staged.ok) return false;
  if (!staged.needsGate) return true;
  const landed = await pushAcceptedArtifacts(staged.branch, WORKDIR);
  return landed ? true : false;
}

// The gate's verdict, on its own so the mapping can be executed rather than
// eyeballed. A human decision is not an input to classifyFailure (that function
// reads a provider's error text), and this mapping is exactly where an overdue
// window differs from a rejection:
//   'принята' + verified push -> 'готова'
//   accepted but the push did not verify -> 'провал_фатальный' (NOT 'готова';
//       retry metadata is not written either - the work is local and the
//       founder already said yes, so a fresh run would lose that answer)
//   timeout, no decision at all -> ACCEPT_OVERDUE_STATUS, its own state, so a
//       silence can never be mistaken for a rejection
//   rejected / park failed / row moved -> 'провал_фатальный' (the caller rolls
//       the work back)
// A null return means "no gate ran", and run() falls through to the ordinary
// verdict path.
function gateVerdict(gateOutcome, result) {
  if (!gateOutcome) return null;
  const failureCheck = (result && typeof result.message === "string") ? checkResultFailureMarkers(result.message) : { isFailure: false }; // SUCCESS-CLASSIFIER-b:
  if (gateOutcome.outcome === ACCEPT_ACCEPTED_STATUS && result && result.success && !failureCheck.isFailure) return 'готова'; // SUCCESS-CLASSIFIER-b:
  if (gateOutcome.outcome === "timeout") return ACCEPT_OVERDUE_STATUS;
  // 2026-11-11: an unlawful agent commit is preserved rather than rolled back,
  // so it needs its own state too - the same one the overdue window uses,
  // because from the founder's side the two are indistinguishable: the work
  // exists, it is not merged, and only a human decision can move either.
  // NOT 'провал_фатальный': that verdict freezes a task as unrecoverable, and
  // this work is anything but.
  if (gateOutcome.outcome === "preserved-violation") return ACCEPT_OVERDUE_STATUS;
  return 'провал_фатальный';
}

// Wait for the founder's decision by polling the task's own row. `readStatus`
// and `sleep` are parameters so the loop can be tested without a live Turso
// row and without real time passing.
// Read the row's current status: this is the decision channel the gate waits
// on. 'принята' means "the founder accepted this", 'отклонена' means "rejected";
// both arrive from outside this process (a Telegram accept button, or a manual
// UPDATE), which is the only way an acceptance can be somebody's decision
// rather than the executor's own optimism. A thrown read is NOT a decision - it
// is left to the caller, which keeps waiting rather than treating an outage as
// a rejection.
async function readTaskStatus(taskId) {
  const res = await client.execute({ sql: "SELECT status FROM tasks WHERE id = ?", args: [String(taskId)] });
  const row = res && res.rows ? res.rows[0] : null;
  return row ? String(row.status || "") : "";
}

async function waitForAcceptance(taskId, opts = {}) {
  const deadlineMs = opts.deadlineMs == null ? ACCEPTANCE_WAIT_MS : opts.deadlineMs;
  const pollMs = opts.pollMs == null ? ACCEPTANCE_POLL_MS : opts.pollMs;
  const sleep = opts.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const readStatus = opts.readStatus || readTaskStatus;
  const started = Date.now();
  for (;;) {
    // Read first, sleep second: a decision that arrived while the commit was
    // being made must not cost a poll interval.
    let current = "";
    try { current = String((await readStatus(taskId)) || "").trim(); } catch (err) { current = ""; }
    if (current === ACCEPT_ACCEPTED_STATUS) return { outcome: ACCEPT_ACCEPTED_STATUS, waitedMs: Date.now() - started };
    if (current === ACCEPT_REJECTED_STATUS) return { outcome: ACCEPT_REJECTED_STATUS, waitedMs: Date.now() - started, reason: `rejected by the founder (row status '${ACCEPT_REJECTED_STATUS}')` };
    const waitedMs = Date.now() - started;
    if (waitedMs >= deadlineMs) {
      return { outcome: "timeout", waitedMs, reason: `acceptance window expired after ${Math.round(waitedMs / 60000)} minute(s) without a '${ACCEPT_ACCEPTED_STATUS}' decision` };
    }
    if (current && current !== ACCEPT_WAITING_STATUS) {
      // Somebody moved the row elsewhere while we were waiting (a manual edit,
      // a triage split, the dispatcher). Waiting on a row we no longer own is
      // how a task ends up with its artifacts pushed under a different state.
      return { outcome: "unexpected-status", waitedMs, reason: `row left '${ACCEPT_WAITING_STATUS}' on its own and now reads '${current}' - not waiting on a task we no longer own` };
    }
    await sleep(pollMs);
  }
}

// ---------------------------------------------------------------------------
// TG-ACCEPTANCE-GATE (2026-11): Telegram acceptance gate & rejection replies
// ---------------------------------------------------------------------------
const FOUNDER_CHAT_ID = "1568126";

/**
 * State tracking for pending rejections awaiting founder's reply.
 * When reject:{taskId} is clicked or triggered, pending_rejection stores
 * { taskId, messageId, timestamp } so subsequent message updates with
 * matching reply_to_message_id can update Turso and return the task to 'ожидает'.
 */
let pending_rejection = null;
const pendingRejections = new Map();

function setPendingRejection(taskId, messageId) {
  const tId = String(taskId);
  const mId = messageId != null ? Number(messageId) : null;
  const state = { taskId: tId, messageId: mId, timestamp: Date.now() };
  pending_rejection = state;
  if (mId != null) {
    pendingRejections.set(mId, state);
  }
  return state;
}

function clearPendingRejection(messageIdOrTaskId = null) {
  if (messageIdOrTaskId != null) {
    const num = Number(messageIdOrTaskId);
    if (!isNaN(num) && pendingRejections.has(num)) {
      pendingRejections.delete(num);
    }
    for (const [mId, state] of pendingRejections.entries()) {
      if (state.taskId === String(messageIdOrTaskId)) {
        pendingRejections.delete(mId);
      }
    }
    if (pending_rejection && (pending_rejection.messageId === num || pending_rejection.taskId === String(messageIdOrTaskId))) {
      pending_rejection = null;
    }
  } else {
    pending_rejection = null;
    pendingRejections.clear();
  }
}

function getPendingRejection(messageId = null) {
  if (messageId != null) {
    const num = Number(messageId);
    if (!isNaN(num) && pendingRejections.has(num)) {
      return pendingRejections.get(num);
    }
    if (pending_rejection && pending_rejection.messageId === num) {
      return pending_rejection;
    }
    return null;
  }
  return pending_rejection;
}

/**
 * TG-ACCEPTANCE-GATE-c: Handle callback_query updates for accept and reject actions.
 *
 * Parses callback_data starting with 'accept:' or 'reject:'.
 * Extracts task_id.
 * Verifies chat_id == 1568126 (founderChatId).
 * For accept: calls Turso UPDATE tasks SET status='готова' WHERE id=task_id (idempotent).
 * For reject: stores pending rejection state (task_id, message_id) to await reply.
 * Answers callback query via Telegram Bot API answerCallbackQuery.
 *
 * @param {object} updateOrCq - Telegram Update or CallbackQuery object
 * @param {object} [opts]
 * @param {import("@libsql/client").Client} [opts.db] - DB client
 * @param {string|number} [opts.taskId] - Fallback taskId
 * @param {string|number} [opts.founderChatId] - Authorized chat_id (default "1568126")
 * @param {string} [opts.botToken] - Telegram bot token
 * @param {Function} [opts.fetch] - Fetch implementation (default fetch)
 * @param {number} [opts.promptMessageId] - Fallback message_id
 * @returns {Promise<{handled: boolean, action?: 'accept'|'reject', outcome?: string, taskId?: string, messageId?: number, reason?: string}>}
 */
async function handleCallbackQuery(updateOrCq, opts = {}) {
  const cq = updateOrCq?.callback_query || updateOrCq;
  if (!cq || typeof cq !== "object") {
    return { handled: false, reason: "invalid_callback_query" };
  }

  // Verify chat_id == 1568126 (founderChatId) or from.id == 1568126
  const founderChatId = String(opts.founderChatId || FOUNDER_CHAT_ID);
  const cqFromId = cq.from?.id != null ? String(cq.from.id) : null;
  const cqChatId = cq.message?.chat?.id != null ? String(cq.message.chat.id) : cqFromId;

  if (cqChatId !== founderChatId && cqFromId !== founderChatId) {
    console.log(`[${new Date().toISOString()}] handleCallbackQuery: unauthorized callback_query (chat_id=${cqChatId}, from_id=${cqFromId}, expected ${founderChatId})`);
    return { handled: false, reason: "unauthorized_chat_id", chatId: cqChatId, fromId: cqFromId };
  }

  // Parse callback_data starting with 'accept:' or 'reject:'
  const dataStr = String(cq.data || "").trim();
  const isAccept = dataStr.startsWith("accept:");
  const isReject = dataStr.startsWith("reject:");

  if (!isAccept && !isReject) {
    return { handled: false, reason: "unknown_callback_data", data: dataStr };
  }

  // Extract task_id
  const prefix = isAccept ? "accept:" : "reject:";
  const extractedId = dataStr.slice(prefix.length).trim();
  const targetId = extractedId || (opts.taskId != null ? String(opts.taskId) : "");

  if (!targetId) {
    return { handled: false, reason: "missing_task_id", data: dataStr };
  }

  const db = opts.db || client;
  const botToken = opts.botToken || process.env.TELEGRAM_BOT_TOKEN;
  const fetchFn = opts.fetch || fetch;

  if (isAccept) {
    // For accept: call Turso UPDATE tasks SET status='готова' WHERE id=task_id (idempotent)
    await db.execute({
      sql: "UPDATE tasks SET status = 'готова' WHERE id = ?",
      args: [String(targetId)]
    });

    if (botToken && cq.id) {
      try {
        await fetchFn(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callback_query_id: cq.id, text: "✅ Задача принята" })
        });
      } catch (err) {
        console.log(`[${new Date().toISOString()}] handleCallbackQuery: failed to answerCallbackQuery for accept: ${err?.message || err}`);
      }
    }

    console.log(`[${new Date().toISOString()}] handleCallbackQuery: task ${targetId} updated to status='готова' (accepted via callback_query)`);
    return {
      handled: true,
      action: "accept",
      outcome: ACCEPT_ACCEPTED_STATUS,
      taskId: String(targetId)
    };
  }

  if (isReject) {
    // For reject: store pending rejection state (task_id, message_id) to await reply
    const cqMsgId = cq.message?.message_id != null ? Number(cq.message.message_id) : (opts.promptMessageId != null ? Number(opts.promptMessageId) : null);
    setPendingRejection(targetId, cqMsgId);

    if (botToken && cq.id) {
      try {
        await fetchFn(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            callback_query_id: cq.id,
            text: "❌ Задача отклонена. Напишите замечания ответом на сообщение."
          })
        });
      } catch (err) {
        console.log(`[${new Date().toISOString()}] handleCallbackQuery: failed to answerCallbackQuery for reject: ${err?.message || err}`);
      }
    }

    console.log(`[${new Date().toISOString()}] handleCallbackQuery: pending rejection set for task ${targetId}, message_id ${cqMsgId} (awaiting reply)`);
    return {
      handled: true,
      action: "reject",
      taskId: String(targetId),
      messageId: cqMsgId
    };
  }

  return { handled: false, reason: "unhandled" };
}

/**
 * TG-ACCEPTANCE-GATE-d: Handle message updates where reply_to_message_id matches
 * a pending rejection message_id.
 *
 * Verifies chat_id == 1568126 (founderChatId).
 * Extracts reply text, writes to task result field:
 * UPDATE tasks SET status='ожидает', result=reply_text WHERE id=task_id
 * Clears pending rejection state.
 *
 * @param {object} updateOrMessage - Telegram Update or Message object
 * @param {object} [opts]
 * @param {import("@libsql/client").Client} [opts.db] - DB client
 * @param {string|number} [opts.taskId] - Optional fallback taskId
 * @param {string|number} [opts.founderChatId] - Authorized chat_id (default "1568126")
 * @param {number} [opts.pendingRejectionMessageId] - Expected message_id
 * @returns {Promise<{handled: boolean, outcome?: string, status?: string, taskId?: string, result?: string, replyText?: string, replyToMessageId?: number, reason?: string}>}
 */
async function handleRejectReply(updateOrMessage, opts = {}) {
  const msg = updateOrMessage?.message || updateOrMessage;
  if (!msg || typeof msg !== "object") {
    return { handled: false, reason: "invalid_message" };
  }

  // Extract reply_to_message_id from Message structure
  const reply_to_message_id = msg.reply_to_message?.message_id != null
    ? Number(msg.reply_to_message.message_id)
    : (msg.reply_to_message_id != null ? Number(msg.reply_to_message_id) : null);

  if (!reply_to_message_id) {
    return { handled: false, reason: "no reply_to_message_id" };
  }

  // Verify chat_id == 1568126 (or from.id == 1568126)
  const founderChatId = String(opts.founderChatId || FOUNDER_CHAT_ID);
  const chatId = msg.chat?.id != null ? String(msg.chat.id) : null;
  const fromId = msg.from?.id != null ? String(msg.from.id) : null;
  if (chatId !== founderChatId && fromId !== founderChatId) {
    console.log(`[${new Date().toISOString()}] handleRejectReply: unauthorized message (chat_id=${chatId}, from_id=${fromId}, expected ${founderChatId})`);
    return { handled: false, reason: "unauthorized_chat_id", chatId, fromId };
  }

  // Match reply_to_message_id with pending rejection message_id
  let rejection = getPendingRejection(reply_to_message_id);
  if (!rejection && opts.pendingRejectionMessageId && Number(opts.pendingRejectionMessageId) === reply_to_message_id) {
    rejection = { taskId: opts.taskId != null ? String(opts.taskId) : null, messageId: reply_to_message_id };
  }
  if (!rejection && opts.pending_rejection) {
    const pMsgId = Number(opts.pending_rejection.messageId || opts.pending_rejection.message_id);
    if (pMsgId === reply_to_message_id || !pMsgId) {
      rejection = {
        taskId: String(opts.pending_rejection.taskId || opts.pending_rejection.task_id || opts.taskId || ""),
        messageId: reply_to_message_id,
      };
    }
  }
  if (!rejection && pending_rejection) {
    if (!pending_rejection.messageId || pending_rejection.messageId === reply_to_message_id) {
      rejection = pending_rejection;
    }
  }
  if (!rejection && opts.taskId) {
    rejection = { taskId: String(opts.taskId), messageId: reply_to_message_id };
  }

  if (!rejection || !rejection.taskId) {
    return {
      handled: false,
      reason: "reply_to_message_id does not match pending rejection message_id",
      replyToMessageId: reply_to_message_id,
    };
  }

  // Extract reply text
  const reply_text = typeof msg.text === "string" ? msg.text : (msg.caption || "");
  const taskId = String(rejection.taskId);
  const db = opts.db || client;

  // UPDATE tasks SET status='ожидает', result=reply_text WHERE id=task_id
  await db.execute({
    sql: "UPDATE tasks SET status = 'ожидает', result = ? WHERE id = ?",
    args: [reply_text, taskId]
  });

  // Clear pending rejection state
  clearPendingRejection(reply_to_message_id);
  if (taskId) clearPendingRejection(taskId);
  pending_rejection = null;
  if (typeof opts.clearPendingRejection === "function") {
    opts.clearPendingRejection();
  }

  console.log(`[${new Date().toISOString()}] handleRejectReply: task ${taskId} updated to status='ожидает', result written (${reply_text.length} chars). Pending rejection state cleared.`);

  return {
    handled: true,
    outcome: ACCEPT_REJECTED_STATUS,
    status: 'ожидает',
    taskId,
    result: reply_text,
    replyText: reply_text,
    replyToMessageId: reply_to_message_id,
  };
}

/**
 * Unified Telegram update poller for acceptance gate (Approach B).
 * Polls Telegram Bot API getUpdates with allowed_updates: ["message", "callback_query"].
 * Handles callback_query (accept:id / reject:id) and reject replies (reply_to_message_id).
 */
async function pollAcceptanceUpdates(taskId, promptMessageId, opts = {}) {
  const botToken = opts.botToken || process.env.TELEGRAM_BOT_TOKEN;
  const founderChatId = String(opts.founderChatId || FOUNDER_CHAT_ID);
  const deadlineMs = opts.deadlineMs == null ? ACCEPTANCE_WAIT_MS : opts.deadlineMs;
  const pollIntervalMs = opts.pollIntervalMs || 3000;
  const sleep = opts.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const fetchFn = opts.fetch || fetch;
  const db = opts.db || client;
  const started = Date.now();
  let offset = opts.initialOffset || 0;
  const currentPromptId = promptMessageId ? Number(promptMessageId) : null;

  while (Date.now() - started < deadlineMs) {
    let res;
    try {
      res = await fetchFn(`https://api.telegram.org/bot${botToken}/getUpdates`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          offset,
          timeout: 20,
          allowed_updates: ["message", "callback_query"]
        })
      });
    } catch {
      await sleep(pollIntervalMs);
      continue;
    }

    let data;
    try {
      data = await res.json();
    } catch {
      await sleep(pollIntervalMs);
      continue;
    }

    if (!data || !data.ok || !Array.isArray(data.result)) {
      await sleep(pollIntervalMs);
      continue;
    }

    for (const update of data.result) {
      offset = update.update_id + 1;

      // 1. callback_query handling (TG-ACCEPTANCE-GATE-c)
      if (update.callback_query) {
        const cqRes = await handleCallbackQuery(update.callback_query, {
          db,
          taskId,
          founderChatId,
          botToken,
          fetch: fetchFn,
          promptMessageId: currentPromptId
        });
        if (cqRes && cqRes.handled) {
          if (cqRes.action === "accept") {
            return { outcome: ACCEPT_ACCEPTED_STATUS, waitedMs: Date.now() - started };
          }
          // For reject: pending rejection state is now stored via setPendingRejection.
          // Continue polling to receive founder's reply message with feedback.
        }
      }

      // 2. message update with reply_to_message_id (TG-ACCEPTANCE-GATE-d)
      if (update.message) {
        const replyRes = await handleRejectReply(update.message, {
          db,
          taskId,
          founderChatId,
          pendingRejectionMessageId: currentPromptId
        });
        if (replyRes && replyRes.handled) {
          return {
            outcome: ACCEPT_REJECTED_STATUS,
            status: "ожидает",
            result: replyRes.replyText,
            reason: replyRes.replyText,
            waitedMs: Date.now() - started
          };
        }
      }
    }
    await sleep(pollIntervalMs);
  }

  return { outcome: "timeout", waitedMs: Date.now() - started, reason: "acceptance window expired" };
}

// Roll the work tree back to where this pass started. Tracks nothing: the
// artifacts never left the runner, so there is nothing to unpick on origin.
function rollbackLocalWork(preWorkSha, dir) {
  if (!preWorkSha) return false;
  try {
    execSync(`git reset --hard ${preWorkSha}`, { cwd: dir, stdio: "pipe" });
    console.log(`[${new Date().toISOString()}] rollback: work tree reset to ${preWorkSha.slice(0, 8)} (the start of this pass); nothing was pushed`);
    return true;
  } catch (err) {
    console.log(`[${new Date().toISOString()}] rollback: FAILED - could not reset to ${preWorkSha.slice(0, 8)}: ${redactSecrets(err.message)} (nothing was pushed either)`);
    return false;
  }
}

/**
 * COMMIT-VERIFICATION FIX 2 companion: does origin's ref for this branch point
 * at the commit we just made?
 *
 * `git push` can exit 0 while the ref does not move (a rejected non-fast-
 * forward, an edge/proxy dropping the write, a branch that existed only
 * locally). The only way to tell is to ask the remote.
 *
 * Fail-closed by design: if the remote cannot be asked at all, this returns
 * false and the task is not 'готова' - an unverifiable push is not an
 * accepted one. A flaky network therefore converts into a retryable 'провал'
 * rather than into a fake 'готова', which is the correct direction to fail in.
 *
 * @param {string} branch - branch name, same regex as pushBranch
 * @param {string} dir - git working directory
 * @returns {string|false} matching commit SHA, or false
 */
function commitReachedOrigin(branch, dir) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(String(branch))) return false;
  let local;
  try {
    local = execSync("git rev-parse HEAD", { cwd: dir, stdio: "pipe" }).toString().trim();
  } catch {
    return false;
  }
  if (!/^[0-9a-f]{7,64}$/.test(local)) return false;
  let out;
  try {
    out = execSync(`git ls-remote origin refs/heads/${branch}`, { cwd: dir, stdio: "pipe" }).toString().trim();
  } catch {
    return false;
  }
  const remoteSha = out.split(/\s+/)[0] || "";
  return remoteSha === local ? local : false;
}

// GHQ4, 2026-09-14 (built directly by Claude Code, founder's own real-time
// call - the local queue's own automated attempts at this exhausted every
// model without converging). Convention, confirmed against plexus-doc's own
// AGENTS.md: "ONE TASK, ONE BRANCH" - a brief names its target branch by
// name in its text (e.g. "branch cursor-build (NOT main)"). No match = no
// branch requested = leave the default checkout untouched, same as before
// this existed. Only safe branch-name characters are captured by the regex
// (alnum, dot, dash, underscore, slash) - never interpolated unsanitized
// into a shell command.
// ZOMBIE-HOTFIX, 2026-11-08: branch names are an explicit token, not prose.
// The old regex /\bbranch[:\s]+.../i accepted ANY whitespace after "branch",
// so ordinary wording was parsed as a branch name: "branch is main" captured
// "is", and the run then tried `git fetch origin is` and fell back to the
// default checkout silently - the task's real intent was lost with no error
// anyone could see. Colon is now MANDATORY (the marker syntax every brief
// already used), and a bracketed form is accepted too.
//
// Two accepted forms only - deliberately not a looser one:
//   [BRANCH: name]   (marker, wins when both are present)
//   branch: name     (inline, colon required)
// No Russian "ветка:" equivalent is invented here: an unrequested alias is a
// guess, and a guess in a ref parser is a checkout of a ref nobody asked for.
const BRANCH_MARKER_RE = /\[\s*branch\s*:\s*([A-Za-z0-9][A-Za-z0-9._\/-]*)\s*\]/i;
const BRANCH_COLON_RE = /\bbranch\s*:\s*(?!directive\b)([A-Za-z0-9][A-Za-z0-9._\/-]*)/i;

function checkoutTaskBranch(text) {
  const raw = String(text || "");
  // Bracket marker first, then the inline colon form - so "[BRANCH: rule] use
  // branch: rule" cannot make the inline form win by accident of position.
  const m = BRANCH_MARKER_RE.exec(raw) || BRANCH_COLON_RE.exec(raw);
  if (!m) {
    console.log(`[${new Date().toISOString()}] branch: none named in task text, staying on default checkout`);
    return null;
  }
  const branch = m[1].replace(/[.,;:]+$/, "");
  try {
    execSync(`git fetch origin ${branch}`, { cwd: WORKDIR, stdio: "pipe" });
    execSync(`git checkout ${branch}`, { cwd: WORKDIR, stdio: "pipe" });
    const actual = execSync("git branch --show-current", { cwd: WORKDIR }).toString().trim();
    console.log(`[${new Date().toISOString()}] branch: task named "${branch}", checked out (git reports: ${actual})`);
    return actual;
  } catch (err) {
    // BRANCHING RULES (2026-11-11): a TEST branch is the one shape where "not
    // on origin yet" is the expected, lawful state - a test task creates
    // `task/<N>` for exactly one run and never existed before it. Refusing it
    // (the old behaviour threw BRANCH-NOT-ON-ORIGIN for anything unfetchable)
    // made every test task unmachable. The carve-out is narrow and named: a
    // branch matching `task/<identifier>` that is not on origin is created
    // locally BY THE NAME THE BRIEF GAVE, so the work still lands on the
    // declared branch and not on the default one. Every other named branch
    // keeps the strict rule.
    if (/^task\/[A-Za-z0-9_-]+$/.test(branch)) {
      try {
        execSync(`git checkout -b ${JSON.stringify(branch)}`, { cwd: WORKDIR, stdio: "pipe" });
        const created = execSync("git branch --show-current", { cwd: WORKDIR }).toString().trim();
        console.log(`[${new Date().toISOString()}] branch: test branch "${branch}" is not on origin yet - created locally by the name the brief declared (git reports: ${created}); the executor creates the remote ref itself when the work is accepted`);
        return created;
      } catch (createErr) {
        throw new Error(`BRANCH-CREATE-FAILED: brief named test branch "${branch}", it is not on origin, and it could not be created locally either (${redactSecrets(createErr.message)})`);
      }
    }
    // COMMIT-VERIFICATION FIX 3: a branch the brief NAMED and could not check
    // out is no longer a silent fallback to the default checkout.
    //
    // Before 2026-11-09 this returned null, doWork went on, and the task's
    // commit landed on main while the brief asked for its own branch - the
    // agent's work was published to the wrong place with nothing in the log
    // for a human to catch. Plexus read that as "no commits where I asked".
    //
    // Throwing makes the caller decide, and the caller (doWork) converts it
    // into a real verdict: the task is NOT 'готова'. "ONE TASK, ONE BRANCH"
    // (GHQ4, plexus-doc's own AGENTS.md) says a named branch is a constraint,
    // not a suggestion - a task that cannot honour it has failed.
    throw new Error(`BRANCH-NOT-ON-ORIGIN: brief named branch "${branch}" but checkout failed (${redactSecrets(err.message)}) - refusing to commit to the default checkout silently`);
  }
}

// Real, direct-provider config (2026-09-12) - no litellm alias model
// strings, no routing prefixes (groq/, mistral/, gemini/ are litellm's own
// convention, confirmed wrong by direct API tests against the real
// providers - see docs/DECISIONS.md). NVIDIA's "nvidia/" prefix IS real -
// confirmed against the one working example in ~/.dsh/settings.yaml's own
// nvidia-direct entry, not a litellm artifact.
//
// 2026-09-15 (CONFIG-ENRICH-b): added Google (Gemini API) and Vertex AI
// as fallback pair - Google quota errors (RESOURCE_EXHAUSTED, quota
// exceeded) trigger auto-switch to Vertex. Both use native Google SDK
// compatible endpoints, not litellm prefixes.
// 2026-10-13: groq временно исключён из ротации (провайдер падает
// capacity-shaped на каждой задаче, причина — GROQ-REASONING-FAILURE
// в бэклоге). PROVIDER_CONFIG.groq НЕ удалён — вернётся одной строкой,
// когда причина разобрана. Порядок после исключения: nvidia →
// mistral → google → vertex.
// 2026-10-18: google временно исключён из ротации тем же паттерном.
// Его OpenAI-compat endpoint отвергает какое-то поле dsh-запроса (400,
// класс CONTEXT_WINDOW_EXCEEDED — терминальный, не capacity, ротация
// на нём останавливается), а тело 400 дропается самим dsh ("no body"):
// имя поля недоступно ни через compat (run 39158906926 — полный
// non-OpenAI набор на уровне провайдера не спас), ни на executor-слое
// (run 39169576462 — сырого тела нет). Причина передана бэклог-задаче
// про «умный конфиг» (редизайн ротатора и эскалаций). PROVIDER_CONFIG.google
// НЕ удалён, settings.yaml google-блок не тронут (dsh валидирует все
// объявленные провайдеры на старте). Порядок после исключения:
// nvidia → mistral → vertex.
// 2026-11-08 (hotfix, founder brief): groq ИСКЛЮЧЁН из ротации повторно -
// причина та же, что 2026-10-13, но по факту окончательная: Groq
// заблокировал аккаунт, ключ отвечает 401 Invalid API Key на каждом
// вызове (run 41958012870, задача 156: nvidia таймаут -> openrouter петля ->
// groq 401). На 401 ротация не продолжается (правило шапки файла),
// поэтому одна мертвая учетка останавливала задачу целиком.
//
// Реальный механизм отключения - ЭТА строка. Провайдер вне PROVIDER_ORDER
// не запрашивается ротатором, адаптер для него не ищется, ключ для него не
// расходуется. Блок в executor.yml закомментирован по brief'у и для
// согласованности, но НЕ потому, что dsh падал бы на старте: smoke-test
// boot'а (executor.yml:214) намеренно гонится с фейковым
// NVIDIA_API_KEY, получает exit 1 - и это считается успехом, потому что
// ошибка провайдера доказывает, что дерево плагинов смонтировалось;
// фатально только "plugin tree failed to load" (executor.yml:218). Так что
// заявленный провайдер с битым ключом не убивает исполнитель - версия
// "иначе весь исполнитель ложился" была бы выдуманным фактом и снята.
//
// PROVIDER_CONFIG.groq НЕ удалён - вернётся одной строкой, когда ключ
// починят. Порядок после исключения: nvidia -> openrouter -> google.
//
// VERTEX-REMOVED (again) 2026-11-24: FIX-VERTEX-403-AUTH-e had put "vertex"
// back as the LAST element of this chain, as "a reserve". The founder's
// decision of 2026-11-18 stands and is stronger than a reserve: vertex is the
// paid provider, and a reserve still spends real money the moment the free
// tiers are exhausted - the requirement is zero, not almost-zero. The chain is
// therefore ["nvidia", "openrouter", "google"] and vertex is NOT a fallback:
// when all three are out of quota the task waits for the next pass instead of
// silently spending. PROVIDER_CONFIG has carried no vertex entry since
// 2026-11-18; resolveVertexBaseURL() below is kept only because its tests
// still call it.
const PROVIDER_ORDER = ["nvidia", "openrouter", "google"];
const PROVIDER_CONFIG = {
  // 2026-11-08 (hotfix): groq выключен - ключ отдаёт 401 (аккаунт
  // заблокирован). Блок сохранён закомментированным: возврат = убрать
  // комментарий и добавить "groq" обратно в PROVIDER_ORDER. Наличие записи
  // в PROVIDER_CONFIG безопасно, пока провайдера нет в PROVIDER_ORDER -
  // ротация его не запрашивает, адаптер не ищется. Удалять нельзя: это
  // edit-history причины, по которой он выключен.
  // groq: { baseURL: "https://api.groq.com/openai/v1", apiKeyEnv: "GROQ_API_KEY", models: ["openai/gpt-oss-120b"] },
  // 2026-10-31 (hotfix, task 143): minimaxai/minimax-m3.1-flash (UNKNOWN_MODEL)
  // and stepfun-ai/step-5-preview (absent from pi-ai entirely - only Step-3.7-Flash
  // exists) are not in the dsh registry - Plexus confirmed against pi-ai. The
  // list is exactly the two registered models, identical to the settings.yaml
  // nvidia block in executor.yml - any divergence kills rotation at NO_ADAPTER.
  // 2026-11-12 (Parity fix, founder's ban on reasoning models in queues).
  // nano-omni never lived here - the ban covers it and this file was already
  // clean. What WAS here: one model, while the local table routes step-5 and
  // minimax - the two live replacements the local queue got this morning. They
  // had been REMOVED from this list on 2026-10-31 after a 410/UNKNOWN_MODEL in
  // the cloud's own settings.yaml; that removal was correct for its cause and
  // became exactly the Local-Cloud divergence the audit found: local lanes
  // could resolve models the cloud cannot.
  // Live re-verification 2026-11-12 against integrate.api.nvidia.com with the
  // same NVIDIA_API_KEY: stepfun-ai/step-5-preview 8.3s OK,
  // minimaxai/minimax-m3.1-flash 4.4s OK. Order matches the local table.
  // NOTE: model ids live in BOTH files (this config and the workflow's
  // settings.yaml); an id present here but absent there dies at NO_ADAPTER.
  nvidia: { baseURL: "https://integrate.api.nvidia.com/v1", apiKeyEnv: "NVIDIA_API_KEY", models: ["nvidia/nemotron-3-ultra-550b-a55b", "stepfun-ai/step-5-preview", "minimaxai/minimax-m3.1-flash"] },
  // 2026-10-04: model was gemini-1.5-pro - verified dead against the real
  // endpoint (HTTP 404 "no longer available to new users"; every pro-tier
  // model carries free-tier limit 0 on the current key, 429). gemini-3.8-flash
  // verified with a real HTTP 200 chat completion. Same id now in the
  // workflow's settings.yaml google entry - the dsh --patch overlay (line
  // 473) selects the model from HERE, so code and yaml must agree.
  google: { baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/", apiKeyEnv: "GOOGLE_API_KEY", models: ["gemini-3.8-flash"] },
  // VERTEX-REMOVED 2026-11-18: провайдер vertex удалён из PROVIDER_CONFIG
  // (решение владельца: Vertex даёт основной расход). Резолвер
  // resolveVertexBaseURL ниже оставлен - его зовут только тесты,
  // конфигурация до него больше не доходит.
  openrouter: {
    api: 'openai-completions',
    baseURL: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    models: ['nvidia/nemotron-3-ultra-550b-a55b:free'],
  },
};
// Helper to resolve Vertex baseURL with env vars at runtime (shell-style ${VAR:-default} not interpolated in JS)
function resolveVertexBaseURL(cfg) {
  if (cfg.baseURL.includes("${")) {
    const location = process.env.VERTEX_LOCATION || "global";
    const projectId = process.env.VERTEX_PROJECT_ID || "";
    return cfg.baseURL
      .replace(/\$\{VERTEX_LOCATION:-([^}]+)\}/g, location)
      .replace(/\$\{VERTEX_PROJECT_ID\}/g, projectId);
  }
  return cfg.baseURL;
}

// Capacity-shaped failure detector - same real pattern used throughout this
// project's own local queue.sh and the parallel GHQ work tonight.
//
// 2026-09-12: real gap found via plexus-doc-ce's first real (non-trivial)
// task - dsh's own direct-provider error shape for Groq's rate limit is
// `RATE_LIMIT: 429: {...,"code":"rate_limit_exceeded"}`, not the
// `RateLimitError` string this regex already had (that shape came from
// litellm, which dsh doesn't use) - so a genuine capacity failure exited
// immediately on the first provider instead of rotating to NVIDIA/Mistral.
// Added both the dsh-native tag and the JSON body's own code field so
// either shape matches.
//
// 2026-09-15 (CONFIG-ENRICH-b): added Google quota errors (RESOURCE_EXHAUSTED,
// quota exceeded, 429) to trigger auto-switch from Google to Vertex.
// 2026-10-21 (QUEUE-FIX-STRUCTURED-ERRORS-e): RESOURCE_?EXHAUSTED with
// optional underscore - NVIDIA's NIM emits gRPC camelCase "ResourceExhausted"
// (real failure, task 110 run 39551690008: "ResourceExhausted: Worker local
// total request limit reached (16/16)") while the classic snake_case
// RESOURCE_EXHAUSTED spelling covers Vertex/gRPC-JSON shapes; plain /i cannot
// bridge the underscore, so the old RESOURCE_EXHAUSTED token let a genuine
// capacity failure through to the fatal path with no rotation. "request
// limit reached" and the explicit 16/16 ratio catch the same NVIDIA worker
// message by its own words.
const CAPACITY_RE = /MidStreamFallbackError|ServiceUnavailableError|Service Unavailable|503|No deployments available|RateLimitError|RATE_LIMIT|rate_limit_exceeded|Service temporarily overloaded|APIConnectionError|ECONNREFUSED|Connection error|high demand|UNAVAILABLE|hook dispatch failed|operation timed out|timed out after|RESOURCE_?EXHAUSTED|quota exceeded|request limit reached|16\/16|429|410|404|413|Payload Too Large|rate limit|MODEL_NOT_FOUND/i;

const INVALID_MODEL_RE = /not a valid model|invalid model|model not found/i;

// 2026-10-24 (founder brief, "провайдер спит"): signature of a DAILY quota
// exhaustion inside a 429 body - distinct from a per-minute 429, which the
// cooldown retries in doWork can outwait. Real case, task 115 (runs
// 40120100601 / 40126610771): openrouter's 429 carries
// "X-RateLimit-Remaining":"0", "X-RateLimit-Reset":"<ms epoch>" and
// limit_source "openrouter_free_tier_daily" / "free-models-per-day".
// [^0-9]{0,5} bridges the JSON punctuation ("":"") between the header name
// and its value, and (?!\d) keeps "Remaining":"50" from matching as 0.
const DAILY_RATE_LIMIT_RE = /X-RateLimit-Remaining[^0-9]{0,5}0(?!\d)|Remaining:\s*0\b/i;
const DAILY_RATE_LIMIT_SOURCE_RE = /limit_source[^,}\n]{0,60}daily|free-models-per-day|per[_ -]day|daily\s+(?:reset|limit|quota)/i;
const RATE_LIMIT_RESET_RE = /X-RateLimit-Reset[^0-9]{0,5}(\d{10,})/i;

// QUEUE-RETRY-ON-FIX-d, 2026-11-26: the EXTERNAL conditions the executor can
// detect on its own, and the shape each one is reported in. The parent task
// (docs/BACKLOG.md QUEUE-RETRY-ON-FIX, founder's ask 2026-09-13: "по логике,
// если произошёл фикс чего-либо, то попытка должна быть автоматически") needs
// a task parked on such a condition to retry once the condition is fixed. That
// is two halves: "detect and park" lives here, and "notice it resolved and
// unblock" is already built in dispatcher.mjs by QUEUE-RETRY-ON-FIX-e
// (BLOCKED_ON_CHECKS / unblockResolvedConditions). Same names in both places,
// or a detector parks a task the resolver cannot ever see.
//
// /tmp/.qe_token is the GitHub Actions dispatch token queue.sh writes before
// handing a 'cloud' row to GitHub Actions (queue.sh:137-142 restores it from
// `gh`; queue.sh:4258-4260 logs "SKIP cloud ... no token in /tmp/.qe_token"
// when it is gone). It is a FILE, not a clock: nothing about time restores it,
// so a missing token is reported with paused_until: null - dispatchable again
// the moment the file is back, which is exactly what dispatcher.mjs tests with
// existsSync(QE_TOKEN_PATH).
const QE_TOKEN_PATH = "/tmp/.qe_token";

// A geo-block is a 403 or 451 whose BODY says the refusal is geographic. A
// bare status code is not evidence: 403/451 is also the honest answer for a bad
// OAuth scope, a missing repo, a revoked credential and a legal takedown, and
// parking a task on 'geo_block' for those would freeze the queue on a condition
// the dispatcher's resolver (api.github.com answering 200 from this runner) can
// never clear. Both halves must match for the detection to fire.
const GEO_BLOCK_STATUS_RE = /\b(?:403|451)\b/i;
const GEO_BLOCK_INDICATOR_RE = /geo[-_ ]?(?:block|restrict|limit|blocked)|country not allowed|not (?:available|accessible|allowed) in your (?:country|region|location)|region(?:al)? restriction|unsupported (?:country|region)|access denied from your (?:country|location)|blocked (?:in|by) (?:your )?(?:country|region)|forbidden in your region|unavailable for legal reasons|is not available in your country/i;

// One hour. A geo-block is a policy, not a quota: it carries no
// X-RateLimit-Reset and does not lift by itself, so the honest wait is a named
// bounded retry with a human-visible reason rather than a guessed reset time.
const GEO_BLOCK_PAUSE_MS = 60 * 60 * 1000;

// QUEUE-RETRY-ON-FIX-d: the task object's blocked_on field - the closed set of
// external condition names a task's metadata may carry. It is the same set
// dispatcher.mjs resolves (BLOCKED_ON_CHECKS there covers missing_token,
// repo_private, geo_block) plus 'rate_limit', the condition the daily-quota
// path above parks on - a set that differs between the two halves is how a
// task ends up parked on a name nobody probes for.
const BLOCKED_ON = Object.freeze({
  RATE_LIMIT: "rate_limit",
  MISSING_TOKEN: "missing_token",
  GEO_BLOCK: "geo_block",
  REPO_PRIVATE: "repo_private",
});
const BLOCKED_ON_VALUES = Object.freeze(Object.values(BLOCKED_ON));

/**
 * Preflight model check: validates each model in PROVIDER_CONFIG by making a
 * lightweight request to the provider's /models endpoint (or a cheap
 * completion with max_tokens=1). Models that return 400/404/410 with
 * "model not found" are pruned. Results are cached for the duration of the run.
 */
async function preflightCheckModels() {
  for (const provider of PROVIDER_ORDER) {
    const cfg = PROVIDER_CONFIG[provider];
    if (!cfg || !cfg.models || cfg.models.length === 0) continue;
    const baseURL = cfg.baseURL;
    const apiKey = process.env[cfg.apiKeyEnv];
    if (!apiKey) {
      console.log(`[${new Date().toISOString()}] PREFLIGHT: ${provider} missing API key, skipping`);
      continue;
    }
    const validModels = [];
    for (const model of cfg.models) {
      try {
        // Lightweight GET /models (most OpenAI-compatible providers support it)
        const resp = await fetch(`${baseURL.replace(/\/chat\/completions$/, '')}/models`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(5000),
        });
        let modelFound = false;
        if (resp.ok) {
          const data = await resp.json();
          const ids = new Set((data.data || []).map(m => m.id));
          if (ids.has(model)) {
            modelFound = true;
          }
        }
        if (!modelFound) {
          // Fallback cheap completion (max_tokens=1) to verify model exists
          const compResp = await fetch(`${baseURL}/chat/completions`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
            signal: AbortSignal.timeout(5000),
          });
          if (compResp.ok) {
            modelFound = true;
          } else if (compResp.status === 400 || compResp.status === 404 || compResp.status === 410) {
            const txt = await compResp.text().catch(() => '');
            if (INVALID_MODEL_RE.test(txt) || /model not found|does not exist|invalid model/i.test(txt)) {
              console.log(`[${new Date().toISOString()}] PRUNE: model ${model} removed from rotation for ${provider}`);
              continue; // prune
            }
            // other 400 errors -> keep model (could be transient)
            modelFound = true;
          } else {
            // other errors -> keep model
            modelFound = true;
          }
        }
        if (modelFound) {
          validModels.push(model);
        }
      } catch (e) {
        // network/timeout -> keep model to avoid false prune
        console.log(`[${new Date().toISOString()}] PREFLIGHT: error checking ${provider}/${model}: ${e.message}`);
        validModels.push(model);
      }
    }
    if (validModels.length === 0) {
      console.log(`[${new Date().toISOString()}] NO_VALID_MODELS for provider ${provider}`);
    } else {
      cfg.models = validModels;
      console.log(`[${new Date().toISOString()}] PREFLIGHT: ${provider} valid models: ${validModels.join(', ')}`);
    }
  }
}

/**
 * Detects a daily rate-limit signature in a (possibly JSON-embedded) error
 * message. Returns null when the message carries no daily-limit evidence.
 *
 * @param {string} msgText - raw (already redacted) error message
 * @returns {{remainingZero: boolean, dailySource: boolean, resetMs: number|null, resetIso: string|null}|null}
 */
function detectDailyRateLimit(msgText) {
  const text = String(msgText || "");
  const remainingZero = DAILY_RATE_LIMIT_RE.test(text);
  const dailySource = DAILY_RATE_LIMIT_SOURCE_RE.test(text);
  if (!remainingZero && !dailySource) return null;
  const resetMatch = text.match(RATE_LIMIT_RESET_RE);
  const resetMs = resetMatch ? Number(resetMatch[1]) : null;
  const resetOk = Number.isFinite(resetMs) && resetMs > 0 ? resetMs : null;
  return {
    remainingZero,
    dailySource,
    resetMs: resetOk,
    resetIso: resetOk ? new Date(resetOk).toISOString() : null,
  };
}

/**
 * QUEUE-RETRY-ON-FIX-d: pre-execution check for the /tmp/.qe_token file the
 * cloud dispatch path needs. Returns the parked shape when the file is absent,
 * and null when the token is there - the same "null means not blocked"
 * convention detectDailyRateLimit uses, so both detectors can be called the
 * same way by whoever parks the task.
 *
 * paused_until is deliberately null. The token is a file that a human or
 * queue.sh restores (queue.sh:137-142, `gh auth token`), not a quota that
 * refills, so there is no honest clock to wait for: the task must become
 * dispatchable again the moment the file exists, which is precisely what
 * dispatcher.mjs's missing_token probe tests with existsSync(QE_TOKEN_PATH).
 *
 * @param {string} [tokenPath=QE_TOKEN_PATH] - overridable purely for tests
 * @returns {{blocked: true, blocked_on: string, paused_until: null}|null}
 */
function detectMissingToken(tokenPath = QE_TOKEN_PATH) {
  if (existsSync(tokenPath)) return null;
  return {
    blocked: true,
    blocked_on: BLOCKED_ON.MISSING_TOKEN,
    paused_until: null,
  };
}

/**
 * QUEUE-RETRY-ON-FIX-d: detects a 403/451 whose body says the refusal is
 * geographic, and reports it as a bounded one-hour pause. Returns null when
 * the text carries no geo evidence - INCLUDING a bare 403/451 with no
 * indicator (see GEO_BLOCK_STATUS_RE / GEO_BLOCK_INDICATOR_RE for why both
 * halves are required).
 *
 * @param {string} msgText - raw (already redacted) provider/API error text
 * @returns {{blocked: true, blocked_on: string, paused_until: number}|null}
 */
function detectGeoBlock(msgText) {
  const text = String(msgText || "");
  if (!text) return null;
  // Both halves or neither: the status without the indicator is some other
  // 403 (bad scope, missing repo, revoked credential), and the indicator
  // without the status is prose about geography that no call ever returned.
  const hasIndicator = GEO_BLOCK_INDICATOR_RE.test(text);
  if (!hasIndicator) return null;
  if (!GEO_BLOCK_STATUS_RE.test(text)) return null;
  return {
    blocked: true,
    blocked_on: BLOCKED_ON.GEO_BLOCK,
    // Brief-specified shape: an epoch-ms timestamp one hour out. The outcome
    // writer of record stores paused_until as text (the UPDATE at
    // 'UPDATE tasks SET ... paused_until = ?' takes result.pausedUntil, and
    // the daily-quota path above hands it dailyLimit.resetIso, an ISO string),
    // so a caller that persists this value must convert it. detectGeoBlock
    // returns exactly what the brief names and does not silently reformat -
    // a reformat here would leave two shapes for one field and no way to see
    // which one a given call site got.
    paused_until: Date.now() + GEO_BLOCK_PAUSE_MS,
  };
}

/**
 * QUEUE-RETRY-ON-FIX-d: reads a task's blocked_on condition name, or null when
 * the row carries none - or carries one outside BLOCKED_ON_VALUES. An unknown
 * name must read as "not parked", not as a condition the resolver cannot
 * check: dispatcher.mjs fails closed on an unknown name, so accepting one here
 * would park a task nobody will ever unblock.
 *
 * @param {{metadata?: unknown}} task - a task row (metadata may be a JSON string)
 * @returns {string|null}
 */
function blockedOnOf(task) {
  const value = parseTaskMetadata(task).blocked_on;
  return BLOCKED_ON_VALUES.includes(value) ? value : null;
}

/**
 * QUEUE-RETRY-ON-FIX-d: the write side of the same field - merges a detector's
 * result into a task's metadata so the name written into the DB can only ever
 * be one of BLOCKED_ON_VALUES. Returns the input unchanged (same reference)
 * when the detection carries no block or an out-of-enum name, so a caller can
 * merge unconditionally without a null check.
 *
 * @param {Record<string, any>} metadata - existing parsed metadata
 * @param {{blocked?: boolean, blocked_on?: string, paused_until?: number|string|null}} detection
 * @returns {Record<string, any>}
 */
function withBlockedOn(metadata, detection) {
  if (!detection || detection.blocked !== true) return metadata;
  if (!BLOCKED_ON_VALUES.includes(detection.blocked_on)) return metadata;
  return {
    ...metadata,
    blocked_on: detection.blocked_on,
    paused_until: detection.paused_until ?? null,
  };
}

function nextProvider(current, tried) {
  const remaining = PROVIDER_ORDER.filter((p) => !tried.has(p));
  if (remaining.length === 0) return null;
  const idx = PROVIDER_ORDER.indexOf(current);
  for (let i = 1; i <= PROVIDER_ORDER.length; i++) {
    const candidate = PROVIDER_ORDER[(idx + i) % PROVIDER_ORDER.length];
    if (!tried.has(candidate)) return candidate;
  }
  return remaining[0];
}

// Telegram caps a message at 4096 characters; keep well under it.
const MAX_OUTPUT = 60000;

// 2026-10-24 (founder brief): single-attempt dsh window, in minutes.
// Raised 20 -> 40: task 115 was cut at the 20-min mark twice in a row with
// real forward progress both times (runs 40120100601 / 40126610771,
// timeout_progress avgSimilarity ~0.24 - working, not looping), so the
// task simply needs more than one 20-min window. One named constant for
// the timer, the error message and the error context so they cannot
// drift apart again.
// 2026-10-25 (founder brief, intra-provider rotation): lowered 40 -> 20.
// With models rotating inside a provider and providers rotating after
// that, 40 min for the FIRST attempt left no room for a second one inside
// the job cap. Now the job cap is JOB_CAP_MINUTES (180 min, executor.yml) and one attempt
// is 20 min, so a task can genuinely burn through several
// model/provider pairs before the runner itself is killed - the same
// reason the job cap was raised in the same change.
const ATTEMPT_TIMEOUT_MINUTES = 20;

function truncate(s) {
  return s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n… (обрезано)` : s;
}

// EXECUTOR-ERROR-TRUNCATION (2026-11-18): a provider error is NOT one line,
// and it is not self-explanatory either. Five places used to cut the real
// message to its first line via splitting on newline, so the log kept only
// `capacity-shaped failure on groq (dsh exited 1: dsh: reasoning:)` and the
// actual cause - HTTP 413, a mid-stream abort, a TPM sentence - was gone.
// The third observability defect in the same contour in one week (after
// CAPACITY_RE not matching RATE_LIMIT, and a report without usage), and all
// three are the same class: an error treated as if it were always one line.
//
// One helper now builds the same three pieces everywhere, so the
// grep-friendly first line survives AND the full text does:
//   errorFirstLine()       - the unchanged header line people already grep
//   errorContextLine()     - what used to be lost with the body: provider
//                            status code (when the output carries one), dsh
//                            exit code, provider/model pair
//   truncateErrorText()    - bounded by ERROR_MAX_LINES / ERROR_MAX_CHARS
//                            (whichever hits first) with an EXPLICIT
//                            `truncated, N lines total / M bytes` marker, so
//                            a cut is provable instead of a silent [0]
// Observability only: none of this feeds fallback/rotation decisions.
const ERROR_MAX_LINES = 20;
const ERROR_MAX_CHARS = 500;

// First line of a provider error, trimmed - the one that gets grepped.
function errorFirstLine(msg) {
  const text = String(msg ?? "");
  const nl = text.indexOf("\n");
  return (nl === -1 ? text : text.slice(0, nl)).trim();
}

// HTTP status a provider put in its own output, when it put one there.
// Deliberately label-anchored (`HTTP 413`, `status code: 429`, `413 Payload
// Too Large`): a bare 3-digit regex would happily read a token count or a
// port number as a status.
function providerHttpStatus(msgText) {
  const t = String(msgText ?? "");
  const named = t.match(/\b(4\d{2}|5\d{2})\s*(?:Payload Too Large|Too Many Requests|Service Unavailable|Internal Server Error|Bad Gateway|Gateway Timeout)/i);
  if (named) return named[1];
  const labelled = t.match(/\b(?:HTTP|status|status_?code|code|error|response)\s*(?:code)?\s*[:=]?\s*["']?\s*(4\d{2}|5\d{2})\b/i);
  if (labelled) return labelled[1];
  return null;
}

// dsh's exit code for the failed attempt, from the error object if it carries
// one, otherwise from the `dsh exited N:` prefix the message itself starts with.
function providerExitCode(err, msgText) {
  const candidates = [
    err?.context?.exitCode,
    err?.exitCode,
    err?.cause?.exitCode,
  ];
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c)) return c;
  }
  const m = String(msgText ?? "").match(/\bexited\s+(\d+)\b/);
  if (m) return Number(m[1]);
  return null;
}

// The one-line provenance record that used to be dropped with the body.
function errorContextLine({ err, msg, provider, model }) {
  const text = String(msg ?? "");
  const http = providerHttpStatus(text);
  const exit = providerExitCode(err, text);
  const target = provider ? `${provider}${model ? `/${model}` : ""}` : (model || "?");
  return `[error-context] provider=${target} exit=${exit === null ? "?" : exit} http=${http === null ? "?" : http}`;
}

// Bounded full text: first 20 lines OR first 500 chars (whichever comes
// first), closed with an explicit truncation marker naming the real size.
function truncateErrorText(msg) {
  const text = String(msg ?? "");
  if (text === "") return "(empty error text)";
  const allLines = text.split("\n");
  const totalLines = allLines.length;
  const totalBytes = Buffer.byteLength(text, "utf8");
  let kept = allLines.slice(0, ERROR_MAX_LINES).join("\n");
  let charCapped = false;
  if (kept.length > ERROR_MAX_CHARS) {
    kept = kept.slice(0, ERROR_MAX_CHARS);
    charCapped = true;
  }
  if (!charCapped && totalLines <= ERROR_MAX_LINES) return kept;
  return `${kept}\n… (truncated, ${totalLines} lines total / ${totalBytes} bytes)`;
}

// The whole three-part error record: line 1 is the header people already grep
// for (identical shape to the pre-fix `код X: <first line>`), line 2 is the
// provenance, line 3+ is the bounded full text.
function providerErrorLogLines({ code, err, msg, provider, model }) {
  const text = String(msg ?? "");
  return [
    `код ${code}: ${errorFirstLine(text)}`,
    errorContextLine({ err, msg: text, provider, model }),
    truncateErrorText(text),
  ].join("\n");
}

// Same guard as poller.mjs (2026-08-30): a raw HTML error page from a
// provider must not be forwarded as if it were model text.
function sanitizeModelText(text) {
  const t = (text || "").trim();
  if (!t) return t;
  const looksLikeHtmlPage = /^<!DOCTYPE html/i.test(t) || /^<html[\s>]/i.test(t);
  // An HTML error page or raw binary blob shows a huge unbroken token from
  // the very first characters. A long hash/minified line/a long URL buried
  // inside otherwise normal prose is a legitimate answer and must NOT be
  // condemned wholesale. So scope the unbroken-token check to the start of
  // the response only (0.5KB is far more than any honest prose prefix and
  // far less than the error-page/blob signal size): if a run of >=500
  // non-whitespace chars appears within the opening prefix, treat it as a
  // blob; otherwise leave the full text alone even if a long token appears
  // later. (CLOUD-EXECUTOR-LOOP-DETECTOR-FIX)
  const hasHugeUnbrokenToken = /^\S{500,}/.test(t);
  if (looksLikeHtmlPage || hasHugeUnbrokenToken) {
    return `[proxy/HTTP error, not a model answer - looks like ${looksLikeHtmlPage ? "an HTML error page" : "a raw binary/encoded blob"}]`;
  }
  return t;
}

// GHQ2-e, 2026-09-14: credential redaction guard.
// CLOUD-MAINT-c-e-progress-loop-distinction-b: comprehensive secret sanitization
// covering API keys, tokens, passwords, private keys, cloud service account credentials,
// and dynamic environment secrets before logging, printing, or storage.
function redactSecrets(text) {
  let out = String(text || "");
  let hit = false;

  // 1. GCP service-account JSON key - both markers together (preserves contract of test-chat-alerts)
  if (/"type"\s*:\s*"service_account"/.test(out) && /BEGIN PRIVATE KEY/.test(out)) {
    out = out.replace(/\{[^{}]*"type"\s*:\s*"service_account"[\s\S]*?\}/g, "[REDACTED: GCP service-account JSON key]");
    hit = true;
  }

  // 2. Standalone PEM private keys (RSA, EC, DSA, OPENSSH, or unlabelled)
  const pemKeyRe = /-----BEGIN (?:[A-Z0-9_-]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9_-]+ )?PRIVATE KEY-----/g;
  if (pemKeyRe.test(out)) {
    out = out.replace(pemKeyRe, "[REDACTED: private key]");
    hit = true;
  }

  // 3. LiteLLM / OpenAI / Anthropic sk-... style key
  if (/\bsk-[A-Za-z0-9_-]{20,}/.test(out)) {
    out = out.replace(/\bsk-[A-Za-z0-9_-]{20,}/g, "[REDACTED: sk-... key]");
    hit = true;
  }

  // 4. *MASTER_KEY* assigned a 64-char hex value (openssl rand -hex 32 shape)
  const masterKeyRe = /(MASTER_KEY|LITELLM_MASTER_KEY)([\s]*[:=][\s]*)(["']?)[a-f0-9]{64}\3/gi;
  if (masterKeyRe.test(out)) {
    out = out.replace(masterKeyRe, "$1$2$3[REDACTED: master key]$3");
    hit = true;
  }

  // 5. Provider-specific API keys & tokens
  // Groq API keys (gsk_...)
  if (/\bgsk_[A-Za-z0-9_-]{20,}\b/.test(out)) {
    out = out.replace(/\bgsk_[A-Za-z0-9_-]{20,}\b/g, "[REDACTED: groq key]");
    hit = true;
  }
  // NVIDIA API keys (nvapi-...)
  if (/\bnvapi-[A-Za-z0-9_-]{20,}\b/.test(out)) {
    out = out.replace(/\bnvapi-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED: nvidia key]");
    hit = true;
  }
  // Google / Gemini API keys (AIzaSy...)
  if (/\bAIzaSy[A-Za-z0-9_-]{20,}\b/.test(out)) {
    out = out.replace(/\bAIzaSy[A-Za-z0-9_-]{20,}\b/g, "[REDACTED: google key]");
    hit = true;
  }
  // Vertex AI OAuth2 access tokens (ya29....)
  if (/\bya29\.[A-Za-z0-9_-]{20,}\b/.test(out)) {
    out = out.replace(/\bya29\.[A-Za-z0-9_-]{20,}\b/g, "[REDACTED: vertex token]");
    hit = true;
  }
  // GitHub tokens (ghp_, gho_, ghu_, ghs_, ghr_, github_pat_)
  const ghTokenRe = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
  if (ghTokenRe.test(out)) {
    out = out.replace(ghTokenRe, "[REDACTED: GitHub token]");
    hit = true;
  }

  // 6. Telegram Bot tokens & URLs
  const tgUrlRe = /(https:\/\/api\.telegram\.org\/bot)[^\/\s]+(\/[^\s]*)?/gi;
  if (tgUrlRe.test(out)) {
    out = out.replace(tgUrlRe, "$1[REDACTED: Telegram bot token]$2");
    hit = true;
  }
  const tgTokenRe = /\b\d{8,12}:[A-Za-z0-9_-]{35}\b/g;
  if (tgTokenRe.test(out)) {
    out = out.replace(tgTokenRe, "[REDACTED: Telegram bot token]");
    hit = true;
  }

  // 7. Embedded basic authentication credentials in URLs (e.g. https://user:pass@host)
  const urlCredsRe = /(https?:\/\/)([^:\/\s@]+):([^@\/\s]+)@/g;
  if (urlCredsRe.test(out)) {
    out = out.replace(urlCredsRe, "$1$2:[REDACTED]@");
    hit = true;
  }

  // 8. Sensitive URL query parameters (authToken=..., token=..., password=...)
  const urlParamRe = /([?&](?:authToken|access_token|api[_-]?key|bot_token|token|password|passwd|secret)=)([^&\s]+)/gi;
  if (urlParamRe.test(out)) {
    out = out.replace(urlParamRe, "$1[REDACTED]");
    hit = true;
  }

  // 9. Bearer tokens
  const bearerRe = /(Bearer\s+)[A-Za-z0-9_\-\.+=]{16,}/gi;
  if (bearerRe.test(out)) {
    out = out.replace(bearerRe, "$1[REDACTED: token]");
    hit = true;
  }

  // 10. JWT tokens
  const jwtRe = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
  if (jwtRe.test(out)) {
    out = out.replace(jwtRe, "[REDACTED: JWT token]");
    hit = true;
  }

  // 11. Sensitive assignment lines (VAR=value, VAR: value) in configs/env-dumps/logs
  const assignRe = /\b([A-Za-z0-9_-]*(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|BOT_TOKEN|REPO_TOKEN|DISPATCH_TOKEN|TURSO_AUTH|ADMIN_BOT_TOKEN|TELEGRAM_BOT_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|SECRET|CLIENT_SECRET)[A-Za-z0-9_-]*)\s*([:=])\s*(["']?)([^"'\s\r\n]{4,})\3/gi;
  if (assignRe.test(out)) {
    out = out.replace(assignRe, "$1$2$3[REDACTED: $1]$3");
    hit = true;
  }

  // 12. JSON sensitive key-value pairs ("password": "...", "apiKey": "...")
  const jsonKeyRe = /(["'](?:[^"']*(?:api[_-]?key|auth[_-]?token|access[_-]?token|bot[_-]?token|repo[_-]?token|token|password|passwd|secret|private[_-]?key)[^"']*)["']\s*:\s*)(["'])([^"'\r\n]{4,})\2/gi;
  if (jsonKeyRe.test(out)) {
    out = out.replace(jsonKeyRe, "$1$2[REDACTED]$2");
    hit = true;
  }

  // 13. CLI command-line flags with secrets (--password=..., --token ...)
  const cliOptionRe = /(--(?:password|token|api[_-]?key|secret|auth|access[_-]?token)[=\s]+)(["']?)[^\s"']+\2/gi;
  if (cliOptionRe.test(out)) {
    out = out.replace(cliOptionRe, "$1$2[REDACTED]$2");
    hit = true;
  }

  // 14. Dynamic redaction of live environment secrets and loaded tokens
  const liveSecrets = getLiveSecrets();
  for (const s of liveSecrets) {
    if (out.includes(s.value)) {
      out = out.replaceAll(s.value, `[REDACTED: ${s.name}]`);
      hit = true;
    }
  }

  if (hit) {
    const logFn = typeof originalConsoleLog === "function" ? originalConsoleLog : console.log;
    logFn(`[${new Date().toISOString()}] secret-leak guard: redacted real credential shape(s) from task result before writing/notifying`);
  }
  return out;
}

// ============================================================================
// Structured Error Handling (CLOUD-MAINT-b-e)
// Machine-readable error codes, contextual metadata, and recovery hints.
// Ensures errors are structured objects rather than unstructured string blobs,
// maintaining backward compatibility with standard Error semantics.
// ============================================================================

/**
 * Standard machine-readable error codes.
 */
const ERROR_CODES = {
  QUOTA: "QUOTA",
  RATE_LIMIT: "ERR_RATE_LIMIT",
  CONTEXT_WINDOW_EXCEEDED: "CONTEXT_WINDOW_EXCEEDED",
  PAYLOAD_TOO_LARGE: "ERR_PAYLOAD_TOO_LARGE",
  SERVICE_UNAVAILABLE: "ERR_SERVICE_UNAVAILABLE",
  CAPACITY_EXHAUSTED: "ERR_CAPACITY_EXHAUSTED",
  AUTH_FAILURE: "ERR_AUTH_FAILURE",
  PERMISSION_DENIED: "ERR_PERMISSION_DENIED",
  TIMEOUT_PROGRESS: "ERR_TIMEOUT_PROGRESS",
  TIMEOUT_LOOP: "ERR_TIMEOUT_LOOP",
  PROCESS_EXIT: "ERR_PROCESS_EXIT",
  EMPTY_OUTPUT: "ERR_EMPTY_OUTPUT",
  COMMAND_FAILED: "ERR_COMMAND_FAILED",
  BOOTSTRAP_FAILURE: "ERR_BOOTSTRAP_FAILURE",
  UNKNOWN: "ERR_UNKNOWN",
};

/**
 * Standard recovery hints for structured failure remediation.
 */
const RECOVERY_HINTS = {
  ROTATE_PROVIDER: "rotate_provider",
  SPLIT_SUBTASKS: "split_subtasks",
  ESCALATE_FOUNDER: "escalate_founder",
  PERMANENT_BLOCKER: "permanent_blocker",
  CHECK_CREDENTIALS: "check_credentials",
  INSPECT_LOGS: "inspect_logs",
  RETRY: "retry",
  COOLDOWN: "cooldown",
  ROTATE: "rotate",
  FAIL: "fail",
};

/**
 * Parses dsh's structured JSON output and extracts error.code and metadata.
 * Implements the error code mapping:
 *   QUOTA                   -> rotate   (switch to next provider immediately)
 *   RATE_LIMIT              -> cooldown (pause per retryDelay or backoff, retry same provider)
 *   CONTEXT_WINDOW_EXCEEDED -> fail     (immediate failure, retries/rotations useless)
 *
 * @param {string} text - Raw stderr / stdout text from dsh execution
 * @returns {{errorCode: string, action: "rotate"|"cooldown"|"fail", retryDelay: number, errorMsg: string, rawErrorObj: object|null}|null}
 */
function parseDshStructuredError(text) {
  if (!text || typeof text !== "string") return null;

  // Strip ANSI escape codes
  const clean = text.replace(/\x1b\[[0-9;]*m/g, "");
  let errorCode = null;
  let action = null;
  let retryDelay = 0;
  let errorMsg = "";
  let rawErrorObj = null;

  function inspectObj(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;

    const err = data.error;
    let code = null;
    let status = null;
    let msg = "";
    let details = [];

    if (err && typeof err === "object" && !Array.isArray(err)) {
      code = err.code ?? null;
      status = err.status ?? null;
      msg = err.message ?? "";
      details = Array.isArray(err.details) ? err.details : [];
    } else if (typeof err === "string") {
      code = err;
    }

    let reason = null;
    if (data.event && typeof data.event === "object") {
      reason = data.event.data?.reason;
    }
    if (!reason && data.data && typeof data.data === "object") {
      reason = data.data.reason || data.data.chunk?.reason;
    }
    if (!reason && data.reason && typeof data.reason === "object") {
      reason = data.reason;
    }

    if (reason && typeof reason === "object" && reason.kind === "error") {
      const f = reason.error || reason.failure;
      if (f && typeof f === "object") {
        if (!code && f.code) code = f.code;
        if (!msg && f.message) msg = f.message;
        if (details.length === 0 && Array.isArray(f.details)) details = f.details;
      } else if (typeof f === "string" && !code) {
        code = f;
      }
    }

    if (details.length === 0 && Array.isArray(data.details)) {
      details = data.details;
    }

    if (!code && data.code) code = data.code;
    if (!code && data.error_code) code = data.error_code;
    if (!status && data.status) status = data.status;

    let hasPerMinute = false;
    if (Array.isArray(details)) {
      for (const d of details) {
        if (d && typeof d === "object") {
          if (d.retryDelay) {
            const dm = String(d.retryDelay).match(/(\d+)/);
            if (dm) retryDelay = parseInt(dm[1], 10);
          }
          const qid = String(d.quotaId || "");
          if (qid.includes("PerMinute")) {
            hasPerMinute = true;
          }
        }
      }
    }

    if (!code && status) {
      code = status;
    }

    if (code !== null && code !== undefined) {
      const cStr = String(code);
      let objCode = cStr;
      if (cStr === "429") {
        if ((status === "RESOURCE_EXHAUSTED" || status === "QUOTA_EXHAUSTED") && !hasPerMinute) {
          objCode = "QUOTA";
        } else {
          objCode = "RATE_LIMIT";
        }
      }

      if (!errorCode || ["SERVER", "API_ERROR", "ERROR"].includes(errorCode)) {
        errorCode = objCode;
      } else if (errorCode === "QUOTA" && objCode === "RATE_LIMIT" && !hasPerMinute) {
        // Keep QUOTA
      } else if (["QUOTA", "RATE_LIMIT", "CONTEXT_WINDOW_EXCEEDED"].includes(objCode)) {
        errorCode = objCode;
      }

      if (msg) {
        errorMsg = String(msg);
      }
      rawErrorObj = data;
      return true;
    }
    return false;
  }

  const stripped = clean.trim();
  const lines = stripped.split(/\r?\n/);

  // 1. Check lines in reverse
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;

    // Check dsh: <CODE>: <REST>
    const m = line.match(/^dsh:\s*([A-Z][A-Z0-9_]*):\s*(.*)$/);
    if (m) {
      const prefixCode = m[1];
      const rest = m[2].trim();
      errorCode = prefixCode;
      errorMsg = rest;
      const sIdx = rest.indexOf("{");
      const eIdx = rest.lastIndexOf("}");
      if (sIdx !== -1 && eIdx > sIdx) {
        try {
          const robj = JSON.parse(rest.slice(sIdx, eIdx + 1));
          inspectObj(robj);
        } catch {}
      }
      break;
    }

    // Check if line contains JSON object
    const startIdx = line.indexOf("{");
    const endIdx = line.lastIndexOf("}");
    if (startIdx !== -1 && endIdx > startIdx) {
      try {
        const obj = JSON.parse(line.slice(startIdx, endIdx + 1));
        if (inspectObj(obj)) break;
      } catch {}
    }
  }

  // 2. Try parsing full text as JSON or multiline JSON blocks if errorCode not found
  if (!errorCode && clean.includes("{") && clean.includes("}")) {
    try {
      const parsed = JSON.parse(stripped);
      if (typeof parsed === "object" && parsed !== null) {
        inspectObj(parsed);
      }
    } catch {}
  }

  if (!errorCode && clean.includes("{") && clean.includes("}")) {
    const jsonMatches = clean.match(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g);
    if (jsonMatches) {
      for (let i = jsonMatches.length - 1; i >= 0; i--) {
        try {
          const obj = JSON.parse(jsonMatches[i]);
          if (inspectObj(obj)) break;
        } catch {}
      }
    }
  }

  // Final code and action normalization
  if (errorCode) {
    const ecUpper = String(errorCode).toUpperCase();
    if (
      ecUpper.includes("CONTEXT_WINDOW") ||
      ecUpper.includes("CONTEXT_LENGTH") ||
      ecUpper === "REQUEST_TOO_LARGE" ||
      ecUpper === "MAX_TOKENS"
    ) {
      errorCode = "CONTEXT_WINDOW_EXCEEDED";
      action = "fail";
    } else if (
      ecUpper.includes("QUOTA") ||
      ecUpper === "RESOURCE_EXHAUSTED" ||
      ecUpper === "QUOTA_EXHAUSTED" ||
      ecUpper === "DAILY_QUOTA"
    ) {
      errorCode = "QUOTA";
      action = "rotate";
    } else if (
      ecUpper.includes("RATE_LIMIT") ||
      ecUpper === "429" ||
      ecUpper === "RATE_LIMIT_EXCEEDED"
    ) {
      errorCode = "RATE_LIMIT";
      action = "cooldown";
    }
  }

  if (!errorCode) return null;

  return {
    errorCode,
    action,
    retryDelay,
    errorMsg,
    rawErrorObj,
  };
}

/**
 * Standard task execution statuses for tracking progress vs loop and outcomes.
 */
const TASK_STATUSES = {
  PENDING: "ожидает",
  RUNNING: "выполняется",
  COMPLETED: "готова",
  FAILED: "провал",
  // RETRY-BUDGET, 2026-11-06: a task whose own brief is broken, or whose
  // retry budget is spent. Terminal for the SIB cascade, unretryable by
  // the dispatcher - and visibly distinct from a retryable 'провал'.
  FAILED_FATAL: "провал_фатальный",
  NEEDS_HELP: "нужна_помощь",
  PARTIAL: "partial",
  LOOP: "loop",
  PROGRESS: "progress",
  // EXECUTOR-CANCEL-COMMAND, 2026-11-XX: 'отменена' has been writable since
  // blockDependentSiblings (cascade), but it had no name here - one more
  // string literal scattered through the file. It is a DELIBERATE withdrawal
  // by a human, which is why it gets a constant and not a reuse of COMPLETED:
  // a cancelled task is neither done nor failed.
  CANCELLED: "отменена",
};

/**
 * EXECUTOR-CANCEL-COMMAND: the one status the cancel command and the cascade
 * both write, named once. Both writers put this value in the status column and
 * differ only in blocked_reason (cascade records the dead predecessor, a human
 * cancel clears it) - that difference is what sibling-parser.mjs reads.
 */
const CANCELLED_STATUS = TASK_STATUSES.CANCELLED;

/**
 * RETRY-BUDGET, 2026-11-06 (founder brief: transient vs fatal).
 *
 * The old queue had exactly one terminal failure verdict, 'провал'. That
 * was wrong in both directions: a provider hiccup (429, timeouts, a stale
 * key) buried the chain under a status nobody may retry, while a task whose
 * own brief is broken kept its retryable shape. Real case, run 41958012870
 * (task 156): nvidia timed out after 20 min -> openrouter looped -> groq
 * answered 401 Invalid API Key. One bad credential ended a task that needed
 * three attempts and a fixed key, not a verdict.
 *
 * Two verdicts now:
 *
 *   transient - provider-facing: 401, 429, 503, timeouts, ECONNRESET and
 *               friends. status 'провал' + retry_count incremented, and the
 *               dispatcher re-picks the task 5 minutes later while
 *               retry_count < MAX_TASK_RETRIES. The sibling chain is NOT
 *               cancelled here: the predecessor may still come back healthy,
 *               which is exactly what a correct key produces.
 *   fatal     - the task's own defect: invalid model, syntax, broken logic,
 *               or a founder-fixable block (no_address and friends, the
 *               pre-existing result.permanent path). status
 *               'провал_фатальный' immediately, and the SIB cascade fires -
 *               the chain is doomed for a reason the predecessor cannot
 *               change by being retried.
 *
 * A transient failure whose retry budget is exhausted ALSO becomes
 * 'провал_фатальный': three strikes is a terminal verdict, not a fourth
 * attempt, and the chain must be resolved rather than held open.
 *
 * The retry budget lives in metadata (JSON column) rather than a new
 * column, so no live ALTER TABLE on Turso is needed - the same pattern
 * escalateToFounder already uses for escalation_count.
 */
const MAX_TASK_RETRIES = 3;
const RETRY_AFTER_SECONDS = 300;
const RETRYABLE_CATEGORIES = new Set(["auth", "capacity", "timeout", "service"]);

// Network/provider transients that may not be named in a category, plus the
// 401/429/503 families the founder's brief calls out explicitly.
const TRANSIENT_ERROR_RE = /ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE|socket hang up|connection reset|connection refused|bad gateway|too many requests|rate limit|quota|overloaded|service unavailable|timed? out|timeout|HTTP Error 5\d\d|HTTP Error 40[19]|\b40[19]\b|\b4[23]9\b|invalid api key|invalid_api_key|unauthorized/i;

// The task's own defect - retrying cannot repair a brief.
const FATAL_ERROR_RE = /invalid model|not a valid model|unknown model|model not found|NO_ADAPTER|syntax error|unexpected token|unexpected end of|parse error|malformed|cannot find module|MODULE_NOT_FOUND|is not defined|impossible_as_written|file not found|does not exist|no such file|файл не найден|не существует|нет такого файла/i;

/**
 * Decides what a failed attempt MEANS: retryable, fatal, or no verdict.
 *
 * Order matters. A founder-fixable block (result.permanent, the diagnose
 * path's no_address/no_access/impossible_as_written) is fatal even though
 * its message may read like an ordinary failure - and it must never be
 * retried, because the fix is a human editing the brief. Likewise a
 * PERMANENT_BLOCKER recovery hint (403 permission denied) is a real
 * credential/permission wall, not a hiccup.
 *
 * @param {object} result - doWork()'s result object
 * @returns {{retryable: boolean, fatal: boolean, reason: string}}
 */
/**
 * Parses a task's metadata column into an object. Turso hands back JSON as
 * a string, and several call sites in this file already do the same dance
 * inline - this is the one place it is done safely (bad/absent JSON yields
 * {} rather than throwing or silently losing the field).
 *
 * @param {{metadata?: unknown}} task
 * @returns {Record<string, any>}
 */
function parseTaskMetadata(task) {
  const raw = task && task.metadata;
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try { const parsed = JSON.parse(raw); return (parsed && typeof parsed === "object") ? parsed : {}; }
  catch { return {}; }
}

/**
 * RETRY-BUDGET, 2026-11-06: is a task that reads 'провал' worth another
 * attempt? One rule, shared by BOTH contours - executor.mjs (which reads the
 * row again before claiming) and dispatcher.mjs (whose SELECT pulls the
 * candidates back into the queue). Keeping it here, next to
 * classifyFailure(), is what stops the two halves from disagreeing about
 * what "retryable" means - the Local-Cloud Parity rule applied to a single
 * file rather than two hand-synced copies (the CLOUD-MAINT-c-d mistake).
 *
 * Not retryable:
 *   - a founder-fixable block (blocked_reason set) - the fix is a human
 *     editing the brief, and no retry will make it appear;
 *   - a spent budget (retry_count >= MAX_TASK_RETRIES) - three strikes;
 *   - an explicit retryable: false.
 * Retryable by default:
 *   - a 'провал' row from BEFORE this change carried no marker at all, and
 *     stranding those would turn a hotfix into a queue freeze.
 *
 * @param {object} task - a task row (metadata may be a JSON string)
 * @returns {boolean}
 */
// B1 (2026-11-23, incident 193-202): a failure the HARNESS owns, not the task.
// The words below are the ones this codebase itself writes into a result when
// no result was produced: the artifact guard refused the run, the manifest
// preflight refused it before the agent ever started, the acceptance gate could
// not park the row, or the queue's own database/repo plumbing was unreachable.
// A 401 is deliberately NOT here: "your key is bad" is the provider talking
// about credentials, and the S14 cascade (task 155 -> 156/157) was built on it.
// Returns the matched reason, or null when the failure looks like the task's own.
// @param {string} message - the task result text
// @returns {string|null}
function isHarnessSideFailure(message) {
  const text = String(message || "");
  if (!text) return null;
  const codes = [
    ["ARTIFACT-GUARD", "artifact guard refused the run (no artifact)"],
    ["MISSING-MANIFEST", "manifest preflight refused the run"],
    ["MANIFEST-PREFLIGHT", "manifest preflight refused the run"],
    ["BRANCH-NOT-DECLARED", "branch preflight refused the run"],
    ["BRANCH-NOT-ON-ORIGIN", "checkout could not take the declared branch"],
    ["ACCEPTANCE-GATE", "the acceptance gate itself failed"],
    ["ACCEPTANCE-WINDOW", "acceptance window expired without a decision"],
    ["acceptance window", "acceptance window expired without a decision"],
    ["NO-TURSO-CREDENTIALS", "database credentials unavailable"],
    ["park", "the row could not be parked before the gate"],
  ];
  for (const [needle, reason] of codes) {
    if (text.includes(needle)) return reason;
  }
  return null;
}

function isRetryableFailureTask(task) {
  if (!task || task.status !== TASK_STATUSES.FAILED) return false;
  if (task.blocked_reason) return false;
  const meta = parseTaskMetadata(task);
  // The BUDGET is the authority, not the flag - the founder's rule is
  // literally "retry_count < 3". A row written while the count was 1 says
  // retryable: true forever, and trusting that flag is how a task reaches
  // attempt #5 and beyond (caught by tests/retry-budget.mjs).
  if (Number(meta.retry_count || 0) >= MAX_TASK_RETRIES) return false;
  if (meta.retryable !== undefined) return meta.retryable === true;

  // A row with NO failure timestamp is not retryable, and this is not a
  // detail - it is the founder's own gate read literally: "если с момента
  // падения прошло > 5 минут". A legacy 'провал' written before RETRY-BUDGET
  // carries no failed_at, so there is no "момент падения" to measure and the
  // gate cannot be satisfied.
  //
  // This also resolves a real conflict rather than choosing a side:
  // tests/cloud_queue_contract.mjs §3.3 seeds a legacy 'провал' and asserts
  // "Must not execute failed task" (status must stay 'провал'). Re-running
  // old unclassified failures wholesale would break that contract and burn
  // quota on three-month-old verdicts. The retry mechanism therefore applies
  // to failures it has itself classified - never retroactively to a queue
  // full of unmarked history.
  return Boolean(meta.failed_at);
}

function classifyFailure(result) {
  if (!result) return { retryable: false, fatal: false, reason: "no_failure" }; // SUCCESS-CLASSIFIER-b:
  const failureCheck = (result && typeof result.message === "string" && result.message.trim()) ? checkResultFailureMarkers(result.message) : { isFailure: false }; // SUCCESS-CLASSIFIER-b:
  if (result.success && !failureCheck.isFailure) return { retryable: false, fatal: false, reason: "no_failure" }; // SUCCESS-CLASSIFIER-b:
  // A founder-fixable block is NEITHER of my verdicts. It keeps its own
  // orthogonal signal (blocked_reason, "what must happen first") on a plain
  // 'провал', exactly as the blocked_reason refactor designed it - folding
  // it into 'провал_фатальный' would invent a third meaning for the same
  // thing and clash with a contract that already encodes the split.
  if (result.permanent) return { retryable: false, fatal: false, reason: "permanent_founder_fixable" };
  if (result.recoveryHint === RECOVERY_HINTS.PERMANENT_BLOCKER) {
    return { retryable: false, fatal: false, reason: "permanent_blocker_hint" };
  }
  const msg = String(result.message || "");
  if (result.failureReason || failureCheck.isFailure) {
    return { retryable: false, fatal: true, reason: result.failureReason || failureCheck.reason || "task_defect" };
  }
  // A task-defect signature outranks category: an unclassifiable-looking
  // error whose text names a syntax or model problem is not a hiccup.
  if (FATAL_ERROR_RE.test(msg)) return { retryable: false, fatal: true, reason: "task_defect" };
  if (TRANSIENT_ERROR_RE.test(msg) || RETRYABLE_CATEGORIES.has(result.category)) {
    return { retryable: true, fatal: false, reason: result.category || "transient_signature" };
  }
  // 'process'/'unknown' and anything unrecognized: not evidence of a
  // provider hiccup, and retrying an unknown failure three times is how a
  // quota gets burned for nothing.
  return { retryable: false, fatal: true, reason: "unclassified_failure" };
}

/**
 * Standard execution event types for telemetry, chat alerts, and stuck detection.
 */
// AUTO-LOWER-ON-STALE (cloud): automatic priority lowering for stale escalations
const ESCALATION_STALE_HOURS = Number(process.env.ESCALATION_STALE_HOURS) || 24;
const ESCALATION_MAX_LOWER = Number(process.env.ESCALATION_MAX_LOWER) || 3;

/**
 * Returns current configurable escalation parameters, reading environment
 * overrides on demand with defaults ESCALATION_STALE_HOURS=24 and ESCALATION_MAX_LOWER=3.
 */
function getEscalationConfig() {
  return {
    staleHours: Number(process.env.ESCALATION_STALE_HOURS) || ESCALATION_STALE_HOURS,
    maxLower: Number(process.env.ESCALATION_MAX_LOWER) || ESCALATION_MAX_LOWER,
  };
}

const EXECUTION_EVENTS = {
  PROGRESS: "progress",
  LOOP: "loop",
  TIMEOUT_PROGRESS: "timeout_progress",
  TIMEOUT_LOOP: "timeout_loop",
  STUCK_TASK: "stuck_task",
  RATE_LIMIT_PAUSE: "rate_limit_pause",
  AUTO_LOWER: "auto_lower",
  // CLOUD-SIB-FATAL, 2026-11-05: the sibling chain ahead of a task that died a
  // terminal death. Distinct from "failure" (which is the failed task itself)
  // and from "loop"/"stuck_task" (which describe ONE task going in circles) -
  // this records a whole chain waiting behind a dead predecessor.
  // 2026-11-24 (founder's brief, defect 1): "resolved" here means the waiting
  // siblings are NAMED and left in 'ожидает' (the order guard skips them) - it
  // no longer means they were cancelled. See blockDependentSiblings().
  SIB_CASCADE: "sib_cascade",
};

/**
 * StructuredError encapsulates an error code, context metadata, and recovery hint.
 * Inherits from standard Error to preserve message, stack, and instanceof Error checks.
 */
class StructuredError extends Error {
  /**
   * @param {string} message - Human-readable error message (redacted)
   * @param {object} [options]
   * @param {string} [options.code] - Machine-readable error code (from ERROR_CODES)
   * @param {string} [options.category] - Error category ('capacity', 'auth', 'timeout', 'process', 'bootstrap')
   * @param {object} [options.context] - Structured contextual metadata (provider, taskId, exitCode, snippets)
   * @param {string} [options.recoveryHint] - Actionable recovery hint (from RECOVERY_HINTS)
   * @param {string} [options.timestamp] - ISO timestamp
   * @param {Error} [options.cause] - Underlying causal error
   */
  constructor(message, options = {}) {
    const redactedMsg = redactSecrets(message || "An error occurred");
    super(redactedMsg);
    this.name = "StructuredError";
    this.code = options.code || ERROR_CODES.UNKNOWN;
    this.category = options.category || "unknown";
    this.context = options.context ? JSON.parse(redactSecrets(JSON.stringify(options.context))) : {};
    this.recoveryHint = options.recoveryHint || RECOVERY_HINTS.INSPECT_LOGS;
    this.timestamp = options.timestamp || new Date().toISOString();
    if (options.dshError) {
      this.dshError = options.dshError;
    }
    if (options.cause) {
      this.cause = options.cause;
    }
    // Backward-compatibility properties
    if (options.timeoutVerdict) this.timeoutVerdict = options.timeoutVerdict;
    if (options.isLoop !== undefined) this.isLoop = options.isLoop;
    if (options.isProgress !== undefined) this.isProgress = options.isProgress;
    if (options.avgSimilarity !== undefined) this.avgSimilarity = options.avgSimilarity;
    if (options.iterationCount !== undefined) this.iterationCount = options.iterationCount;
    if (options.failedPlugins) this.failedPlugins = options.failedPlugins;
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      category: this.category,
      message: this.message,
      context: this.context,
      recoveryHint: this.recoveryHint,
      timestamp: this.timestamp,
      ...(this.dshError ? { dshError: this.dshError } : {}),
    };
  }
}

/**
 * Maps raw error strings, exit codes, or Error instances into a StructuredError.
 *
 * @param {Error|string|unknown} rawError - Incoming error
 * @param {object} [context] - Contextual metadata (provider, taskId, exitCode, etc.)
 * @returns {StructuredError}
 */
function createStructuredError(rawError, context = {}) {
  if (rawError instanceof StructuredError) {
    if (context && Object.keys(context).length > 0) {
      rawError.context = { ...rawError.context, ...context };
      if (context.dshError) {
        rawError.dshError = context.dshError;
      }
    }
    return rawError;
  }

  const msg = redactSecrets(rawError?.message || String(rawError || ""));
  const exitCode = context.exitCode ?? rawError?.exitCode ?? (typeof rawError?.code === "number" ? rawError.code : null);

  const textToScan = [
    context.stderrSnippet,
    context.stdoutSnippet,
    rawError?.stderr,
    rawError?.stdout,
    rawError?.body,
    msg,
  ].filter(Boolean).join("\n");

  const dshError = context.dshError || parseDshStructuredError(textToScan);

  let code = ERROR_CODES.UNKNOWN;
  let category = "unknown";
  let recoveryHint = RECOVERY_HINTS.INSPECT_LOGS;

  if (dshError && dshError.errorCode) {
    code = dshError.errorCode;
    if (dshError.errorCode === "CONTEXT_WINDOW_EXCEEDED") {
      category = "capacity";
      recoveryHint = RECOVERY_HINTS.FAIL;
    } else if (dshError.errorCode === "QUOTA") {
      category = "capacity";
      recoveryHint = RECOVERY_HINTS.ROTATE_PROVIDER;
    } else if (dshError.errorCode === "RATE_LIMIT") {
      category = "capacity";
      recoveryHint = RECOVERY_HINTS.COOLDOWN;
    } else {
      if (dshError.action === "rotate") {
        category = "capacity";
        recoveryHint = RECOVERY_HINTS.ROTATE_PROVIDER;
      } else if (dshError.action === "cooldown") {
        category = "capacity";
        recoveryHint = RECOVERY_HINTS.COOLDOWN;
      } else if (dshError.action === "fail") {
        category = "auth";
        recoveryHint = RECOVERY_HINTS.PERMANENT_BLOCKER;
      }
    }
  } else if (/401|unauthorized|invalid api key|invalid_api_key/i.test(msg)) {
    code = ERROR_CODES.AUTH_FAILURE;
    category = "auth";
    recoveryHint = RECOVERY_HINTS.CHECK_CREDENTIALS;
  } else if (/403|forbidden|permission denied|access denied/i.test(msg)) {
    code = ERROR_CODES.PERMISSION_DENIED;
    category = "auth";
    recoveryHint = RECOVERY_HINTS.PERMANENT_BLOCKER;
  } else if (/413|payload too large|token limit.*exceeded/i.test(msg)) {
    code = ERROR_CODES.PAYLOAD_TOO_LARGE;
    category = "capacity";
    recoveryHint = RECOVERY_HINTS.SPLIT_SUBTASKS;
  } else if (/429|rate_limit|rate limit|quota exceeded|RESOURCE_EXHAUSTED/i.test(msg)) {
    code = ERROR_CODES.RATE_LIMIT;
    category = "capacity";
    recoveryHint = RECOVERY_HINTS.ROTATE_PROVIDER;
  } else if (/503|service unavailable|overloaded|connection refused|ECONNREFUSED/i.test(msg)) {
    code = ERROR_CODES.SERVICE_UNAVAILABLE;
    category = "capacity";
    recoveryHint = RECOVERY_HINTS.ROTATE_PROVIDER;
  } else if (CAPACITY_RE.test(msg)) {
    code = ERROR_CODES.CAPACITY_EXHAUSTED;
    category = "capacity";
    recoveryHint = RECOVERY_HINTS.ROTATE_PROVIDER;
  } else if (/timed out/i.test(msg)) {
    code = ERROR_CODES.TIMEOUT_LOOP;
    category = "timeout";
    recoveryHint = RECOVERY_HINTS.ROTATE_PROVIDER;
  } else if (exitCode !== null && exitCode !== 0) {
    code = ERROR_CODES.PROCESS_EXIT;
    category = "process";
    recoveryHint = RECOVERY_HINTS.INSPECT_LOGS;
  }

  const structured = new StructuredError(msg, {
    code,
    category,
    context: {
      ...context,
      exitCode,
      ...(dshError ? { dshError } : {}),
    },
    recoveryHint,
    dshError,
    cause: rawError instanceof Error ? rawError : undefined,
  });

  if (rawError?.timeoutVerdict) structured.timeoutVerdict = rawError.timeoutVerdict;
  if (rawError?.isLoop !== undefined) structured.isLoop = rawError.isLoop;
  if (rawError?.isProgress !== undefined) structured.isProgress = rawError.isProgress;
  if (rawError?.avgSimilarity !== undefined) structured.avgSimilarity = rawError.avgSimilarity;
  if (rawError?.iterationCount !== undefined) structured.iterationCount = rawError.iterationCount;
  if (rawError?.failedPlugins) structured.failedPlugins = rawError.failedPlugins;

  return structured;
}

// GHQ2-d / TIMECEIL-CLOUD, 2026-09-14: real progress-vs-loop
// classification, ported verbatim (same heuristic, same threshold, same
// <2-segments fallback to "loop") from the local queue's own
// classify_kill_progress() (queue.sh, built for TIMECEIL earlier
// tonight) - see docs/DECISIONS.md's TIMECEIL entry in the founder's own
// "Continue MODELS integration" project for the original. dsh's own
// transcript marks each turn with a literal "dsh: reasoning:" line;
// consecutive segments are compared by word-set overlap - real
// repetition restates nearly the same sentence (high overlap), real
// progress reads as different text turn to turn even about the same
// file (low overlap). Returns exactly "loop" or "progress" - matching
// the local version's own two-value taxonomy, no third state invented.

/**
 * Classifies whether task execution represents forward progress or a repeating loop / stuck state.
 *
 * Compares consecutive reasoning segments using Jaccard word-set similarity.
 *
 * @param {string|string[]} input - dsh reasoning text or array of reasoning segments
 * @param {object} [options]
 * @param {number} [options.threshold=0.5] - Similarity threshold. avgSimilarity >= threshold -> "loop"
 * @returns {{verdict: "progress"|"loop", avgSimilarity: number, segmentsCount: number, isLoop: boolean, isProgress: boolean}}
 */
function classifyProgressVsLoop(input, options = {}) {
  const threshold = options.threshold ?? 0.5;
  let segs = [];
  if (Array.isArray(input)) {
    segs = input.map((s) => String(s || "").trim()).filter(Boolean);
  } else {
    const clean = String(input || "").replace(/\x1b\[[0-9;]*m/g, "");
    segs = clean
      .split(/^dsh: reasoning:\s*$/m)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  // Fail-closed guard: if < 2 segments, cannot verify progression -> default to loop
  if (segs.length < 2) {
    return {
      verdict: "loop",
      avgSimilarity: 1.0,
      segmentsCount: segs.length,
      isLoop: true,
      isProgress: false,
    };
  }

  const words = (s) => new Set(s.toLowerCase().match(/[a-z0-9а-яё_./-]{3,}/gi) || []);
  let total = 0;
  let pairsCount = 0;

  for (let i = 1; i < segs.length; i++) {
    const wa = words(segs[i - 1]);
    const wb = words(segs[i]);
    // 2026-10-09 fix: if either segment has 0 recognizable words (e.g. non-Latin/non-Cyrillic,
    // raw binary/ANSI corruption), do NOT count it as 0 similarity (which would falsely pull avg down
    // and label verbatim repetition as "progress"). Skip the unreadable pair.
    if (wa.size === 0 || wb.size === 0) {
      continue;
    }
    let inter = 0;
    for (const w of wa) {
      if (wb.has(w)) inter++;
    }
    const union = new Set([...wa, ...wb]).size;
    total += union === 0 ? 0 : inter / union;
    pairsCount++;
  }

  // If no valid word pairs could be compared, fail closed to 1.0 (loop)
  const avg = pairsCount > 0 ? total / pairsCount : 1.0;
  const isLoop = avg >= threshold;
  const isProgress = !isLoop;
  const verdict = isProgress ? "progress" : "loop";

  return {
    verdict,
    avgSimilarity: avg,
    segmentsCount: segs.length,
    isLoop,
    isProgress,
  };
}

function classifyTimeoutKill(text) {
  return classifyProgressVsLoop(text).verdict;
}

function detectLoop(input, threshold = 0.5) {
  return classifyProgressVsLoop(input, { threshold }).isLoop;
}

/**
 * Detects whether a task or execution is stuck in a loop across attempts/iterations.
 *
 * @param {object} task - Task record
 * @param {object} [options]
 * @param {number} [options.maxIterations=3] - Maximum allowed retry/loop iterations
 * @returns {{stuck: boolean, reason?: string, iterationCount: number}}
 */
function detectStuckTask(task, options = {}) {
  const maxIterations = options.maxIterations || 3;
  let iterations = Number(
    task?.iteration_count ||
    task?.retry_count ||
    task?.attempts ||
    task?.iterations ||
    options?.currentIteration ||
    0
  );
  if (!iterations && typeof task?.text === "string") {
    const match = task.text.match(/\[(?:iteration|retry|attempt):\s*(\d+)\]/i) ||
                  task.text.match(/(?:iteration|retry|attempt)\s*#?\s*(\d+)/i);
    if (match) {
      iterations = parseInt(match[1], 10);
    }
  }
  // EXECUTOR-CANCEL-COMMAND-b, 2026-11-18 (критерий 2 - ретрай-статистика):
  // 'отменена' - намеренно снятая задача, а не ретрай и не цикл. Счётчики
  // выше (iteration_count / retry_count / attempts / текстовые маркеры)
  // описывают, сколько раз задача ПЫТАЛАСЬ работать; отменённая задача этих
  // попыток себе больше не стоит, и её старое число ничего не значит для
  // метрики застреваний. До этой правки строка в 'отменена' с retry_count 3+
  // читалась как stuck_task (alert в chat_alerts + пропуск диспетчера), то
  // есть отмена ЗАСЧИТЫВАЛАСЬ как повторный сбой - ровно то, чего критерий
  // требует не делать. Возврат stuck:false только для этого статуса: 'loop'/
  // 'stuck' и порог итераций работают как прежде.
  if (task?.status === CANCELLED_STATUS) {
    return { stuck: false, reason: `task is '${CANCELLED_STATUS}' - a deliberate withdrawal, not a retry/loop count`, iterationCount: iterations };
  }
  if (task?.status === "loop" || task?.status === "stuck") {
    return { stuck: true, reason: `Task marked with status ${task.status}`, iterationCount: iterations };
  }
  if (iterations >= maxIterations) {
    return { stuck: true, reason: `Exceeded max iterations (${iterations}/${maxIterations})`, iterationCount: iterations };
  }
  return { stuck: false, iterationCount: iterations };
}

/**
 * Runs one real dsh turn against WORKDIR, using the given direct provider.
 * dsh's --patch overlay selects the provider/model via the real, confirmed
 * agent-default-model mechanism (see docs/DECISIONS.md for how this was
 * verified). Real DSH_PERMISSION_MODE=danger-full-access matches every
 * other real dsh call this project has made tonight - a headless runner has
 * no human to approve tool calls interactively.
 */
async function runDshOnce(provider, text, model) {
  const cfg = PROVIDER_CONFIG[provider];
  // 2026-10-25 (intra-provider rotation): the model to run is now passed
  // in by the caller (doWork's model loop); fall back to the provider's
  // first model when no explicit one is given (smoke checks, direct calls).
  const modelToUse = model || cfg.models[0];
  // 2026-09-13: real bug found via plexus-doc-ce's Groq 413s on trivial
  // tasks after WORKDIR became the real plexus-doc repo (commit e84a572).
  // dsh's own "standard" preset (dsh-agent-presets/presets/standard/
  // agent.cordis.yml) sets agent-instructions' maxBytes: 65536 by
  // default - large enough to swallow plexus-doc's whole AGENTS.md/
  // CLAUDE.md unencoded on every single call, a fixed tax that alone can
  // exceed Groq's 8000 TPM budget before the real task prompt is even
  // considered.
  //
  // First attempt at this cap was 4096 bytes - founder correctly caught
  // that this would truncate plexus-doc's real AGENTS.md+CLAUDE.md
  // (27363 bytes even after plexus-doc-ce's own same-night router split,
  // confirmed via `gh api repos/.../contents`), risking real rule loss
  // (renderInstructionContext drops least-specific files then truncates
  // the most-specific remaining one - a genuine "incomplete brain" risk,
  // not just a token-count optimization). Set high enough here to hold
  // the current real file whole with real margin for growth (32768), not
  // tight enough to force truncation - the actual over-Groq-limit case
  // still relies on the already-working CAPACITY_RE rotation to NVIDIA
  // (no meaningful token limit there) rather than on truncating real
  // instructions to force-fit Groq specifically.
  // GHQ3, 2026-09-14 (built directly by Claude Code, founder's own
  // real-time call): CLAUDE.md's own content says it's a pointer for a
  // real interactive Claude Code session (canon/START-HERE.md), not
  // content dsh's headless calls need on top of the real AGENTS.md -
  // confirmed live tonight via a real `dsh --profile headless --patch
  // <file> --dump-config` run: instructionFileCandidates: ["AGENTS.md"]
  // against plexus-doc's real files produced full AGENTS.md content and
  // zero CLAUDE.md content, saving ~2.4KB/call with no loss.
  // 2026-10-11, PLEXUS-S13-UNBLOCK: для [NO-TRIAGE] не грузим
  // AGENTS.md вообще. 8K токенов инструкций репозитория перебивают
  // TPM-лимит 8000 у groq, задача не влезает. Leaf-level задача с
  // [NO-TRIAGE] не нуждается в repo-инструкциях. Для остальных —
  // как было (32768, ["AGENTS.md"]).
  const noTriage = typeof text === "string" && text.includes("[NO-TRIAGE]");
  const agentsBytes = noTriage ? 1024 : 32768;
  const agentsFileLine = noTriage ? "" : '\n    instructionFileCandidates: ["AGENTS.md"]';
  const patchContent = `- id: agent-default-model\n  config:\n    provider: ${provider}\n    model: ${modelToUse}\n- id: agent-instructions\n  config:\n    maxBytes: ${agentsBytes}${agentsFileLine}\n`;
  const patchFile = path.join(os.tmpdir(), `dsh-patch-${Date.now()}-${Math.random().toString(36).slice(2)}.yml`);
  await writeFile(patchFile, patchContent, "utf-8");
  // Calculate prompt length in bytes for fallback usage logging
  const promptBytes = Buffer.byteLength(text, "utf8");
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn("dsh", ["--profile", "headless", "--patch", patchFile, text], {
        cwd: WORKDIR,
        env: { ...process.env, DSH_PERMISSION_MODE: "danger-full-access", DSH_PROXY_DUMMY_KEY: "unused" },
      });
      let out = "";
      let err = "";
      // 2026-10-04: reasoning stream, held separately from `err` (which stays
      // small for error messages). dsh streams its reasoning under the
      // "dsh: reasoning:" heading to STDERR - verified in the installed
      // package (@deepseek-ai/dsh-headless 0.1.5-rc.3, lib/index.js:89
      // `stderr.write("dsh: reasoning:\n")`; its README: "streams each
      // non-empty provider reasoning delta to stderr under a `dsh: reasoning:`
      // heading, then prints the final answer on stdout"). Capped to the last
      // MAX_OUTPUT chars: the timeout classifier compares consecutive
      // segments, so it needs the recent tail, not the first bytes of a
      // 20-minute run.
      let reasoning = "";
      // Job-level cap in executor.yml is JOB_CAP_MINUTES (180 min total, 2026-11-10, was 90).
      // 2026-10-21 (task-110 chain, founder's call): single-attempt window
      // raised 8 -> 20 min so a real task can finish on one provider
      // instead of dying at the 8-min mark. 2026-10-24 (founder brief,
      // task 115 cut at 20 min twice with real progress): raised 20 -> 40
      // min via ATTEMPT_TIMEOUT_MINUTES. 2026-10-25 (intra-provider
      // rotation): returned to 20 min, because the job cap went 50 -> 90 -
      // at 20 min per attempt a task can now spend several attempts
      // alternating models and providers before Actions' own hard kill
      // would leave the task claimed with no result written at all; the
      // self-reported timeout below remains the only graceful exit.
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        // GHQ2-d, 2026-09-14 (built directly by Claude Code, founder's own
        // real-time call): the brief this task started from named a file
        // (worker/loop-detection.js) that does not exist anywhere in this
        // repo's real history - a genuine brief defect, not something to
        // port as described. Real, working loop-detection DOES exist on
        // the local queue's own queue.sh (classify_kill_progress, built
        // earlier tonight for TIMECEIL) - ported that real algorithm here
        // instead: dsh's own transcript marks each turn with a literal
        // "dsh: reasoning:" line, split the captured reasoning stream on
        // that marker and compare consecutive segments by word-set overlap.
        // Real repetition restates nearly the same sentence (high overlap);
        // real progress reads as different text turn to turn even about
        // the same file (low overlap).
        const classification = classifyProgressVsLoop(reasoning);
        const timeoutVerdict = classification.verdict;
        const isLoop = classification.isLoop;
        const isProgress = classification.isProgress;
        const avgSimilarity = classification.avgSimilarity;
        const code = isLoop ? ERROR_CODES.TIMEOUT_LOOP : ERROR_CODES.TIMEOUT_PROGRESS;
        const recoveryHint = isLoop ? RECOVERY_HINTS.ROTATE_PROVIDER : RECOVERY_HINTS.SPLIT_SUBTASKS;
        const timeoutErr = new StructuredError(`dsh timed out after ${ATTEMPT_TIMEOUT_MINUTES}min`, {
          code,
          category: "timeout",
          context: {
            provider,
            timeoutMinutes: ATTEMPT_TIMEOUT_MINUTES,
            timeoutVerdict,
            isLoop,
            isProgress,
            avgSimilarity,
            reasoningLength: reasoning.length,
          },
          recoveryHint,
          timeoutVerdict,
          isLoop,
          isProgress,
          avgSimilarity,
        });
        reject(timeoutErr);
      }, ATTEMPT_TIMEOUT_MINUTES * 60 * 1000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => (out += d));
      // 2026-09-12: was `child.stderr.resume()` (discard) - real bug found
      // this way needed the actual stderr content to diagnose, so it's
      // captured (bounded) instead of thrown away.
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d) => { if (err.length < 4000) err += d; });
      let fullStderr = "";
      child.stderr.on("data", (d) => {
        fullStderr += d;
        if (fullStderr.length > 100000) fullStderr = fullStderr.slice(-100000);
      });
      // 2026-10-04: the reasoning stream for the timeout classifier - see the
      // comment above the `reasoning` declaration. Tail-capped, not head-capped.
      child.stderr.on("data", (d) => {
        reasoning += d;
        if (reasoning.length > MAX_OUTPUT) reasoning = reasoning.slice(-MAX_OUTPUT);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const trimmed = out.trim();
        const dshError = parseDshStructuredError(fullStderr || err) || parseDshStructuredError(out);
        if (code === 0 && trimmed === "" && err.trim() !== "") {
          const structuredErr = new StructuredError(
            redactSecrets(`dsh exited 0 with empty stdout, stderr: ${err.slice(-1500)}`),
            {
              code: dshError?.errorCode || ERROR_CODES.EMPTY_OUTPUT,
              category: "process",
              context: {
                provider,
                exitCode: 0,
                stderrSnippet: redactSecrets(err.slice(-1500)),
                dshError,
              },
              recoveryHint: dshError?.action === "cooldown"
                ? RECOVERY_HINTS.COOLDOWN
                : (dshError?.action === "fail" ? RECOVERY_HINTS.FAIL : RECOVERY_HINTS.ROTATE_PROVIDER),
              dshError,
            }
          );
          reject(structuredErr);
        } else if (code === 0) {
          // Calculate response length in bytes for fallback usage logging
          const responseBytes = Buffer.byteLength(trimmed, "utf8");
          let usage = null;
          // Try to extract OpenAI-compatible usage from response (some providers/dsh configurations may include it)
          try {
            // Look for usage object in the output (may be in last line or embedded)
            const usageMatch = trimmed.match(/"usage"\s*:\s*\{[^}]*"prompt_tokens"\s*:\s*(\d+)[^}]*"completion_tokens"\s*:\s*(\d+)[^}]*"total_tokens"\s*:\s*(\d+)[^}]*\}/);
            if (usageMatch) {
              usage = {
                prompt_tokens: parseInt(usageMatch[1], 10),
                completion_tokens: parseInt(usageMatch[2], 10),
                total_tokens: parseInt(usageMatch[3], 10),
              };
            }
          } catch {}
          // Fallback: use prompt/response byte lengths
          if (!usage) {
            usage = {
              prompt_tokens: null,
              completion_tokens: null,
              total_tokens: null,
              prompt_bytes: promptBytes,
              response_bytes: responseBytes,
            };
          }
          resolve({ body: redactSecrets(trimmed), usage, provider, model: modelToUse });
        } else {
          // 2026-09-12: real bug found via plexus-doc-ce's captured output -
          // `out` can be a non-empty but USELESS string (a stray "\n", or
          // dsh's own verbose reasoning trace) - a bare `out || err` (or
          // even a "prefer non-empty out" rule) can pick that over the
          // real structured error sitting in `err`, discarding the actual
          // RATE_LIMIT/etc. message before CAPACITY_RE ever sees it, so
          // rotation silently never triggered. Confirmed against two real
          // ground-truth failures (Groq 413, Mistral 429) that the
          // authoritative error text is reliably in `err`, not `out` -
          // prefer `err` whenever it has real content, `out` only as a
          // last-resort fallback if `err` is genuinely empty too.
          const body = err.trim() !== "" ? err : out;
          const msg = redactSecrets(`dsh exited ${code}: ${body.slice(-1500)}`);
          const structuredErr = createStructuredError(msg, {
            provider,
            exitCode: code,
            stderrSnippet: redactSecrets(err.slice(-1500)),
            stdoutSnippet: redactSecrets(out.slice(-500)),
            dshError,
          });
          reject(structuredErr);
        }
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        const structuredErr = createStructuredError(err, { provider });
        reject(structuredErr);
      });
    });
  } finally {
    await unlink(patchFile).catch(() => {});
  }
}

/**
 * The task text becomes one dsh turn against WORKDIR - real capacity-shaped
 * failures rotate to the next real provider (Groq -> NVIDIA -> Mistral),
 * same real mechanism verified tonight in worker/rotation.js.
 */
async function doWork(text, task) {
  // CLOUD-DIAGNOSE (2026-11-28): the hint carried by metadata.diag_hint (the
  // playbook's answer for the class this task failed last time) is spent here,
  // in the text the model actually receives. One hint is written by the
  // diagnosis seam; diag_carry_count bounds it, so a task that fails twice on
  // the same class gets the answer once and not forever.
  const _diagMeta = parseTaskMetadata(task);
  const _diagHint = _diagMeta && _diagMeta.diag_hint ? String(_diagMeta.diag_hint) : "";
  if (_diagHint) {
    text = `${text}\n\n--- ПОДСКАЗКА ДИАГНОСТА (ответ playbook на класс предыдущего провала, даётся один раз) ---\n${_diagHint}\n`;
    console.log(`[${new Date().toISOString()}] cloud-diagnose: hint delivered to the attempt ` +
      `(carry_count=${Number(_diagMeta.diag_carry_count || 0)})`);
  }
  const isResume = isResumeJob(task, text);
  const isLongCompute = isLongComputeJob(task, text);
  const command = extractCommand(text, task);

  // Resume execution for long compute or resume jobs
  if (isResume && command !== null) {
    return await executeResume(command, task, text);
  }

  // Separate compute path for long compute jobs (exempt from 5-minute limit, respects job cap duration)
  if (isLongCompute && command !== null) {
    return await executeLongCompute(command, task, text);
  }

  // Direct shell command execution for regular jobs (bypasses LLM/dsh, standard 5-minute timeout)
  if (command !== null) {
    console.log(`[${new Date().toISOString()}] RUN_COMMAND: executing ${redactSecrets(command)} (standard 5-minute timeout)`);
    const cmdResult = await runCommand(command, { isLongCompute: false });
    const output = cmdResult.success
      ? `Команда выполнена успешно (exit ${cmdResult.exitCode}).\nSTDOUT: ${cmdResult.stdout || '(пусто)'}\nSTDERR: ${cmdResult.stderr || '(пусто)'}`
      : `Команда завершилась с ошибкой (exit ${cmdResult.exitCode}).\nSTDOUT: ${cmdResult.stdout || '(пусто)'}\nSTDERR: ${cmdResult.stderr}`;
    let failureMsg = cmdResult.stderr;
    if (cmdResult.stdout) {
      failureMsg = failureMsg ? `${failureMsg}\n[STDOUT]: ${cmdResult.stdout}` : cmdResult.stdout;
    }
    return {
      success: cmdResult.success,
      message: cmdResult.success ? (cmdResult.stdout || 'Command executed successfully') : (failureMsg || 'Command failed')
    };
  }
  // 2026-10-25 (intra-provider rotation): the rotation loop is two-level now
  // - an OUTER walk over PROVIDER_ORDER and an INNER walk over
  // PROVIDER_CONFIG[provider].models. A model that fails is replaced by the
  // NEXT MODEL OF THE SAME PROVIDER; only when that provider's whole model
  // list is exhausted does the walk move on to the next provider.
  // `tried` keeps its old meaning (PROVIDERS fully exhausted - it is what
  // nextProvider() consumes), `triedModels` tracks individual
  // `provider:model` pairs so one pair is never attempted twice in a run.
  const tried = new Set();
  const triedModels = new Set();
  let provider = PROVIDER_ORDER[0];
  let modelIdx = 0;
  let lastErr = null;
  let lastModel = null;
  let attemptLog = "";
  // Cooldown bookkeeping is per provider:model now - a per-minute 429 on one
  // model says nothing about the next model of the same provider.
  const cooldownCounts = {};
  // Bound of the whole two-level walk: each (provider, model) pair once.
  const totalModelAttempts = PROVIDER_ORDER.reduce(
    (n, p) => n + Math.max(1, (PROVIDER_CONFIG[p]?.models || []).length),
    0
  );
  for (let attempt = 0; attempt < totalModelAttempts; attempt++) {
    const providerModels = PROVIDER_CONFIG[provider]?.models || [];
    const model = providerModels[Math.min(modelIdx, Math.max(0, providerModels.length - 1))] || "";
    lastModel = model;
    triedModels.add(`${provider}:${model}`);
    // The single forward step of the walk: next model of THIS provider
    // first, and only then the next provider. Returns false when the whole
    // chain is exhausted. `tried` is mutated only on the provider step, so
    // nextProvider()/the exhaustion path keep seeing the same picture as
    // before this change.
    const advanceTarget = () => {
      const models = PROVIDER_CONFIG[provider]?.models || [];
      for (let mi = modelIdx + 1; mi < models.length; mi++) {
        if (!triedModels.has(`${provider}:${models[mi]}`)) {
          modelIdx = mi;
          return true;
        }
      }
      const next = nextProvider(provider, tried);
      // nextProvider() can return the CURRENT provider itself when every
      // other provider is already in `tried` but the current one is not
      // (it is added to `tried` only when the walk advances AWAY from it -
      // and on the last provider that never happens). That is not a step
      // forward but a silent cycle back to the provider's first model -
      // caught live by the 2026-10-25 smoke run, whose final rotation
      // logged "switching to openrouter/nvidia/...:free" while standing on
      // openrouter. Treat it as chain exhaustion.
      if (next === null || next === provider) return false;
      tried.add(provider);
      provider = next;
      modelIdx = 0;
      return true;
    };
    // What advanceTarget() WOULD pick, without applying it - used for the
    // `to:` field of chat_alerts, which is written before the step is taken.
    const peekNextTarget = () => {
      const models = PROVIDER_CONFIG[provider]?.models || [];
      for (let mi = modelIdx + 1; mi < models.length; mi++) {
        if (!triedModels.has(`${provider}:${models[mi]}`)) return `${provider}/${models[mi]}`;
      }
      const remaining = PROVIDER_ORDER.filter((p) => p !== provider && !tried.has(p));
      return remaining.length > 0 ? remaining[0] : null;
    };
    try {
      const result = await runDshOnce(provider, text, model);
      const rawBody = result.body;
      const usage = result.usage;
      // Log usage information
      const timestamp = new Date().toISOString();
      if (usage) {
        if (usage.prompt_tokens !== null && usage.completion_tokens !== null && usage.total_tokens !== null) {
          console.log(`[${timestamp}] usage: prompt_tokens=${usage.prompt_tokens} completion_tokens=${usage.completion_tokens} total_tokens=${usage.total_tokens}`);
        } else if (usage.prompt_bytes !== undefined && usage.response_bytes !== undefined) {
          console.log(`[${timestamp}] usage: prompt_bytes=${usage.prompt_bytes} response_bytes=${usage.response_bytes} (fallback: provider did not return token usage)`);
        }
      }
      const sanitized = rawBody ? sanitizeModelText(rawBody) : "";
      const isGarbage = rawBody !== "" && sanitized !== rawBody;
      const body = rawBody ? sanitized : "(агент ничего не ответил)";
      const failureCheck = checkResultFailureMarkers(body); // SUCCESS-CLASSIFIER-b:
      const ok = !isGarbage && rawBody !== "" && !failureCheck.isFailure; // SUCCESS-CLASSIFIER-b:
      if (!ok && failureCheck.isFailure) { // SUCCESS-CLASSIFIER-b:
        console.log(`[${timestamp}] SUCCESS-CLASSIFIER: model returned exit 0 but report contains failure markers (${failureCheck.reason}) - classifying as ${failureCheck.status}`); // SUCCESS-CLASSIFIER-b:
        return { // SUCCESS-CLASSIFIER-b:
          success: false, // SUCCESS-CLASSIFIER-b:
          message: truncate(body), // SUCCESS-CLASSIFIER-b:
          category: failureCheck.category || "task_defect", // SUCCESS-CLASSIFIER-b:
          failureReason: failureCheck.reason, // SUCCESS-CLASSIFIER-b:
          status: failureCheck.status || TASK_STATUSES.FAILED, // SUCCESS-CLASSIFIER-b:
        }; // SUCCESS-CLASSIFIER-b:
      } // SUCCESS-CLASSIFIER-b:
      return { success: ok, message: truncate(ok ? body : `empty: ${body}`) };
    } catch (err) {
      lastErr = err;
      // DEBUG ONLY (2026-10-18): capture raw 400 body from google before it is dropped upstream.
      if (provider === 'google') {
        const has400 = /400/.test(String(err?.message || err || "")) || /400/.test(String(err?.status || err?.code || ""));
        if (has400) {
          console.error(`[DEBUG RAW 400 BODY google] body=${String(err?.body || err?.response?.body || err?.response?.data || err?.context?.stderrSnippet || err?.message || err || "none")}`);
        }
      }
      const structuredErr = createStructuredError(err, { provider, model, attempt, taskId: task?.id });
      const msg = redactSecrets(String(err.message || err));
      attemptLog += `--- attempt on ${provider}/${model} ---\n${msg}\n\n`;
      // TIMECEIL-CLOUD, 2026-09-14 (built directly by Claude Code,
      // founder's own real-time call - ports the real fix already landed
      // in the local queue's queue.sh for TIMECEIL, not a new design).
      // A timeout that shows genuine, distinct progress (not real
      // repetition) is a task too large for one 20-minute window, not a
      // model problem - retrying it on a different provider just repeats
      // the same too-big-for-one-window failure. Real re-decomposition
      // via triageCheck()/triageSplit() instead, same machinery already
      // used before a task is ever first attempted.
      if (err.timeoutVerdict === "progress" && task) {
        await writeChatAlert({
          type: EXECUTION_EVENTS.TIMEOUT_PROGRESS,
          task: task?.id || "",
          from: provider,
          to: null,
          details: `Task execution showed forward progress before timeout (avgSimilarity: ${err.avgSimilarity ?? "n/a"})`,
        }).catch(() => {});
        const decision = await triageCheck(text).catch(() => ({ split: false }));
        if (decision.split) {
          const subtaskIds = await triageSplit(task, decision).catch(() => null);
          if (subtaskIds && subtaskIds.length > 0) {
            console.log(`[${new Date().toISOString()}] timeout showed real progress, not a loop - re-decomposed into ${subtaskIds.length} subtasks instead of retrying on a different provider`);
            return { decomposed: true, subtaskIds };
          }
        }
        // Judge disagreed there's anything left to split, or the split
        // itself failed - fall through to the ordinary failure path
        // below rather than silently dropping the real progress finding.
      }
      // GHQ2-d, 2026-09-14: a real loop-detected failure (genuine
      // repetition, not just a capacity-shaped one) escalates to the next
      // real provider the same way a capacity failure already does -
      // retrying the identical prompt on the identical provider that just
      // looped cannot help, a different model can.
      if (err.isLoop) {
        const fromLabel = `${provider}/${model}`;
        const toLabel = peekNextTarget();
        await writeChatAlert({
          type: EXECUTION_EVENTS.TIMEOUT_LOOP,
          task: task?.id || "",
          from: fromLabel,
          to: toLabel,
          error: "Loop detected: repetitive reasoning segments or stuck state",
          details: `Repetitive loop detected on ${fromLabel} (similarity: ${err.avgSimilarity ?? ">=0.5"})`,
        }).catch(() => {});
        // A different MODEL of the same provider is a genuinely different
        // attempt for a looped prompt, so the model step is taken first
        // here too - same order as a capacity failure.
        if (!advanceTarget()) break;
        console.log(`[${new Date().toISOString()}] loop-detected failure on ${fromLabel} - switching to ${provider}/${PROVIDER_CONFIG[provider]?.models?.[modelIdx] || "?"}`);
        continue;
      }

      // 2026-10-21 (QUEUE-FIX-STRUCTURED-ERRORS-d): parse structured JSON error from dsh output
      // and map error.code:
      //   QUOTA                   -> rotate   (switch provider immediately)
      //   RATE_LIMIT              -> cooldown (pause per retryDelay, retry same provider)
      //   CONTEXT_WINDOW_EXCEEDED -> fail     (immediate failure, do not rotate)
      const dshError = err.dshError || structuredErr.dshError || parseDshStructuredError(msg);

      if (dshError?.errorCode === "CONTEXT_WINDOW_EXCEEDED" || dshError?.action === "fail") {
        console.log(`[${new Date().toISOString()}] structured error.code=${dshError.errorCode} on ${provider} -> action: fail (immediate failure, no rotation)`);
        const diag = await diagnose(text, attemptLog).catch(() => null);
        // EXECUTOR-ERROR-TRUNCATION: full bounded error text, not its first line.
        const base = providerErrorLogLines({
          code: dshError.errorCode || err.code || structuredErr.code || "?",
          err, msg, provider, model,
        });
        return {
          success: false,
          message: truncate(diag ? `${base}\n\n${diag.line}` : base),
          permanent: diag ? diag.permanent : false,
          error: structuredErr.toJSON(),
        };
      }

      if (dshError?.errorCode === "RATE_LIMIT" || dshError?.action === "cooldown") {
        const delaySec = dshError.retryDelay > 0 ? (dshError.retryDelay + 5) : 15;
        const cappedDelaySec = Math.min(delaySec, 60);
        const cooldownKey = `${provider}:${model}`;
        const count = cooldownCounts[cooldownKey] || 0;
        if (count < 2) {
          cooldownCounts[cooldownKey] = count + 1;
          console.log(`[${new Date().toISOString()}] structured error.code=RATE_LIMIT on ${cooldownKey} (retryDelay: ${dshError.retryDelay}s) -> action: cooldown (pause ${cappedDelaySec}s, retry attempt ${count + 1}/2 on same model)`);
          await new Promise((r) => setTimeout(r, cappedDelaySec * 1000));
          attempt--;
          continue;
        } else {
          // A per-minute cooldown that did not clear: stop spending time on
          // this pair. Next model of the same provider first, next provider
          // only after that - the model rotation this change introduces.
          console.log(`[${new Date().toISOString()}] RATE_LIMIT persisted on ${cooldownKey} after ${count} cooldowns — rotating to next model/provider`);
          if (!advanceTarget()) break;
          continue;
        }
      }

      if (dshError?.errorCode === "QUOTA" || dshError?.action === "rotate") {
        const fromLabel = `${provider}/${model}`;
        if (!advanceTarget()) break;
        console.log(`[${new Date().toISOString()}] structured error.code=QUOTA on ${fromLabel} -> action: rotate (switching to ${provider}/${PROVIDER_CONFIG[provider]?.models?.[modelIdx] || "?"})`);
        continue;
      }

      // Invalid model (400 with "not a valid model" etc.) -> rotate to next model
      if (INVALID_MODEL_RE.test(msg)) {
        const fromLabel = `${provider}/${model}`;
        if (!advanceTarget()) break;
        console.log(`[${new Date().toISOString()}] invalid model error on ${fromLabel} -> rotating`);
        continue;
      }

      // Fallback for unparsed legacy output: text regex parsing (CAPACITY_RE)
      if (!CAPACITY_RE.test(msg)) {
        const diag = await diagnose(text, attemptLog).catch(() => null);
        // EXECUTOR-ERROR-TRUNCATION: full bounded error text, not its first line.
        const base = providerErrorLogLines({
          code: err.code ?? structuredErr.code ?? "?",
          err, msg, provider, model,
        });
        return {
          success: false,
          message: truncate(diag ? `${base}\n\n${diag.line}` : base),
          permanent: diag ? diag.permanent : false,
          error: structuredErr.toJSON(),
        };
      }
      const fromLabel = `${provider}/${model}`;
      if (!advanceTarget()) break;
      // EXECUTOR-ERROR-TRUNCATION: the greppable one-line header is unchanged;
      // the full bounded error text (plus exit code / http status / target)
      // now follows on its own lines instead of being cut away.
      console.log(`[${new Date().toISOString()}] capacity-shaped failure on ${fromLabel} (${errorFirstLine(msg)}) - switching to ${provider}/${PROVIDER_CONFIG[provider]?.models?.[modelIdx] || "?"}`);
      console.log(`[${new Date().toISOString()}] capacity-shaped failure on ${fromLabel} - full provider error (was cut to its first line until EXECUTOR-ERROR-TRUNCATION)\n${errorContextLine({ err, msg, provider, model })}\n${truncateErrorText(msg)}`);
    }
  }
  // Все провайдеры исчерпаны
  // CLOUD-MAINT-c-e-progress-loop-distinction-b--c, 2026-10-13: mask the
  // last provider error BEFORE it is reused below (CAPACITY_RE test +
  // failure-message construction) - the per-attempt path above already
  // builds its msg via redactSecrets before that same test; this copy was
  // the remaining spot forming logging/storage text from raw provider
  // output (run()'s sink-side redaction still applies on top).
  const msg = redactSecrets(String(lastErr?.message || lastErr || "unknown error"));
  const lastDshError = lastErr?.dshError || parseDshStructuredError(msg);
  const isCapacity = (lastDshError?.errorCode === "QUOTA" || lastDshError?.errorCode === "RATE_LIMIT" || lastDshError?.action === "rotate" || lastDshError?.action === "cooldown") || CAPACITY_RE.test(msg);
  // 2026-10-24 (founder brief, "провайдер спит"): when the provider chain is
  // exhausted AND the last error carries a DAILY rate-limit signature, this
  // is not a task failure - the provider is asleep until its quota resets
  // (real case: task 115, runs 40120100601/40126610771 - openrouter's 429
  // free-models-per-day was recorded as 'провал', parking every later SIB
  // behind the sibling guard). Return the task to 'ожидает' with the reason
  // (and reset time, when known) recorded in result: the queue then retries
  // it and the first awake provider picks it up. Deliberately BEFORE the
  // payload-decomposition block below - a sleeping provider says nothing
  // about the payload size - and BEFORE escalateToFounder/diagnose: a pause
  // is not an emergency and must not burn quota on a triage model.
  const rateLimitShaped = /\b429\b|RATE_LIMIT|rate limit/i.test(msg);
  const dailyLimit = rateLimitShaped ? detectDailyRateLimit(msg) : null;
  if (dailyLimit) {
    // 2026-10-25 (founder brief, "агрессивная пауза"): WHERE in the chain the
    // daily-limit 429 came from now decides how long the task sleeps.
    // Before this fix any daytime 429 parked the task until the reporting
    // provider's own X-RateLimit-Reset (typically midnight), so a 429 from
    // the LAST provider (openrouter) put the whole queue to sleep until
    // midnight even though the chain is retried from the TOP on the next
    // dispatch and the FIRST provider's quota has usually recovered by
    // then. Rules:
    //  - LAST provider of PROVIDER_ORDER: short pause (now + 15 min) - the
    //    head of the chain gets a fresh chance almost immediately.
    //  - FIRST provider of PROVIDER_ORDER: its reset time IS the chain's
    //    real wait - keep the X-RateLimit-Reset pause, as before.
    //  - Middle providers keep the reset-based pause too: the recorded
    //    reset is the honest signal available and this is not the reported
    //    bug. If first and last are the same provider (single-entry chain),
    //    the first-provider rule wins - the reset time is then the only
    //    honest wait.
    const isFirstProvider = provider === PROVIDER_ORDER[0];
    const isLastProvider = provider === PROVIDER_ORDER[PROVIDER_ORDER.length - 1];
    const SHORT_PAUSE_MINUTES = 15;
    const shortPause = isLastProvider && !isFirstProvider;
    const shortPauseIso = new Date(Date.now() + SHORT_PAUSE_MINUTES * 60 * 1000).toISOString();
    const pausedUntil = shortPause ? shortPauseIso : (dailyLimit.resetIso || null);
    const pauseReason = shortPause
      ? `короткая пауза ${SHORT_PAUSE_MINUTES} мин: 429 от последнего провайдера цепочки (${provider}), следующий диспатч начнёт цепочку заново с ${PROVIDER_ORDER[0]}`
      : `пауза до сброса квоты: 429 от ${isFirstProvider ? "первого" : "промежуточного"} провайдера цепочки (${provider}), быстрее сброса ждать нечего`;
    console.log(`[${new Date().toISOString()}] daily rate limit on ${provider}/${lastModel || "?"} (Remaining: 0${dailyLimit.resetIso ? `, сброс квоты ${dailyLimit.resetIso}` : ""}) - провайдер спит: задача возвращается в 'ожидает' вместо 'провал' (${pauseReason})`);
    return {
      success: false,
      paused: true,
      pausedUntil,
      provider,
      message: truncate(`ПАУЗА (провайдер спит): ${provider}${lastModel ? `/${lastModel}` : ""} исчерпал дневной лимит (429, X-RateLimit-Remaining: 0${dailyLimit.resetIso ? `, сброс квоты ${dailyLimit.resetIso}` : ""}). ${pauseReason}. Задача возвращена в 'ожидает' и будет повторена${pausedUntil ? ` не раньше ${pausedUntil}` : ""}. Последняя ошибка: ${errorFirstLine(msg)}\n${errorContextLine({ err: lastErr, msg, provider, model: lastModel })}\n${truncateErrorText(msg)}`),
      error: createStructuredError(lastErr, {
        provider,
        model: lastModel,
        allProvidersExhausted: true,
        dailyRateLimit: true,
        dailyRateLimitReset: dailyLimit.resetIso,
        pauseStrategy: shortPause ? "short" : "reset",
        pausedUntil,
        taskId: task?.id,
      }).toJSON(),
    };
  }
  // 2026-10-04: decompose on exhausted-provider capacity failure, not only on
  // timeout-progress. Real case, run 37214241683 / task 64: the payload
  // (12457 tokens) exceeds groq's on-demand TPM (8000) before the model even
  // reasons - every provider rejected it within seconds (groq 413, nvidia
  // rate-limit, mistral 429, google 400), no 8-minute timeout ever fired, so
  // the timeout-progress re-decomposition above was never reached and the
  // task was unexecutable: the problem is the payload size, not the provider.
  // Same machinery as the claim-time triage, on the original task text; the
  // payload fact now also states every provider already rejected it.
  // AUTH failures do not match CAPACITY_RE and keep the ordinary failure
  // path - no decomposition on auth.
  if (isCapacity && lastDshError?.errorCode !== "CONTEXT_WINDOW_EXCEEDED" && task) {
    // 2026-10-07: [NO-TRIAGE] marker (hasNoTriageMarker below) - never
    // decompose a self-declared leaf-level task even here; fall through to
    // the ordinary failure path below (provider rotation has already fully
    // run at this point, so this means: fail by payload, no decomposition).
    if (hasNoTriageMarker(text)) {
      console.log(`[${new Date().toISOString()}] no-triage marker present, skipping decomposition`);
    } else {
      const decision = await triageCheck(text, EXHAUSTED_PAYLOAD_FACT).catch(() => ({ split: false }));
      if (decision.split) {
        const subtaskIds = await triageSplit(task, decision).catch(() => null);
        if (subtaskIds && subtaskIds.length > 0) {
          console.log(`[${new Date().toISOString()}] re-decomposed into ${subtaskIds.length} subtasks because all providers rejected the payload`);
          return { decomposed: true, subtaskIds, decomposeReason: "capacity-exhausted" };
        }
      }
    }
  }
  const finalError = redactSecrets(String(lastErr?.message || lastErr || "unknown error"));
  await escalateToFounder(process.env.TASK_ID, finalError, provider).catch(() => {});
  const diag = await diagnose(text, attemptLog).catch(() => null);
  const structuredLastErr = createStructuredError(lastErr, {
    provider,
    allProvidersExhausted: true,
    taskId: task?.id,
  });
  // EXECUTOR-ERROR-TRUNCATION: full bounded error text, not its first line.
  const base = providerErrorLogLines({
    code: lastErr?.code ?? structuredLastErr.code ?? "?",
    err: lastErr, msg, provider, model: lastModel,
  });
  return {
    success: false,
    message: truncate(diag ? `${base}\n\n${diag.line}` : base),
    permanent: diag ? diag.permanent : false,
    error: structuredLastErr.toJSON(),
  };
}

// 2026-11-24 (founder's brief, defect 3): the cloud's escalations only ever
// reached Turso + the workflow log, so a founder who does not watch the
// workflow never learned that a task died. Recipient resolution is shared with
// the existing failure-notification step in executor.yml (TELEGRAM_ADMIN_CHAT_ID)
// and falls back to the same founder chat the LOCAL queue notifies
// (queue.sh notify_telegram(), CLAUDE.md). One bot, one recipient, one format.
function telegramRecipientChatId(alert = {}) {
  const fromEnv = process.env.TELEGRAM_ADMIN_CHAT_ID || process.env.TELEGRAM_CHAT_ID;
  if (fromEnv) return String(fromEnv);
  if (alert.chatId) return String(alert.chatId);
  return "1568126"; // founder's personal chat_id, same as queue.sh/CLAUDE.md
}

// Compact, single-line-per-fact escalation text. Telegram caps a message at
// 4096 characters; a full task result does not belong in a ping, so the header
// carries the verdict and the details carry the first lines of the cause.
function telegramEscalationText(alert = {}, ts) {
  const head = `🚨 Очередь (облако): ${alert.type || "alert"} · задача ${alert.task || "?"}`;
  const from = alert.from ? ` (${alert.from}` + (alert.to ? `→${alert.to})` : ")") : "";
  const firstLine = (text) => String(text || "").split("\n").filter(Boolean).slice(0, 4).join(" | ");
  const body = [alert.error ? `Причина: ${firstLine(alert.error)}` : "", alert.details ? `Детали: ${firstLine(alert.details)}` : ""].filter(Boolean).join("\n");
  const text = `${head}${from}\n${body}\nВремя: ${ts}`.trim();
  return text.length > 3500 ? `${text.slice(0, 3490)}\n…(обрезано, полный текст в chat_alerts Turso)` : text;
}

async function notifyTelegram(chatId, message) {
  const url = `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: redactSecrets(message) })
    });
  } catch (err) {
    console.error(`[${new Date().toISOString()}] notifyTelegram failed: ${redactSecrets(err?.message || err)}`);
  }
}

/**
 * Эскалация фаундеру при исчерпании лимитов/зацикливании.
 * Вызывается когда все провайдеры исчерпаны или обнаружен loop.
 * AUTO-LOWER-ON-STALE: сохраняет escalated_at и escalation_count в metadata задачи
 * (с фолбэком в поле result, если колонка metadata отсутствует).
 *
 * @param {string|number} taskId - ID задачи
 * @param {string|Error} error - Ошибка
 * @param {string} provider - Провайдер
 * @param {import("@libsql/client").Client|string} [dbOrChatId=client] - Клиент БД или custom chatId
 * @returns {Promise<{escalated_at: string, escalation_count: number}|null>}
 */
async function escalateToFounder(taskId, error, provider, dbOrChatId = client) {
  let db = client;
  let founderChatId = "1568126"; // founder's personal Telegram chat_id
  if (typeof dbOrChatId === "string") {
    founderChatId = dbOrChatId;
  } else if (dbOrChatId && typeof dbOrChatId.execute === "function") {
    db = dbOrChatId;
  }

  const msg = `🚨 ЭСКАЛЯЦИЯ: задача ${taskId} провалилась на ${provider}\nОшибка: ${error}\nВсе провайдеры исчерпаны или зациклены.`;
  await notifyTelegram(founderChatId, msg);

  if (!taskId) {
    return null;
  }

  // AUTO-LOWER-ON-STALE: record escalation timestamp and increment counter in task metadata
  // (or fallback into result field if metadata column does not exist).
  try {
    let metadata = {};
    let hasMetadataCol = true;
    try {
      const taskRes = await db.execute({ sql: "SELECT metadata FROM tasks WHERE id = ?", args: [taskId] });
      const task = taskRes.rows && taskRes.rows[0];
      if (task?.metadata) {
        try { metadata = JSON.parse(task.metadata); } catch {}
      }
    } catch {
      hasMetadataCol = false;
    }

    const now = new Date().toISOString();
    const escalationCount = (metadata.escalation_count || 0) + 1;
    metadata.escalated_at = now;
    metadata.escalation_count = escalationCount;

    if (hasMetadataCol) {
      await db.execute({
        sql: "UPDATE tasks SET metadata = ? WHERE id = ?",
        args: [JSON.stringify(metadata), taskId]
      });
    } else {
      await db.execute({
        sql: "UPDATE tasks SET result = coalesce(result, '') || ? WHERE id = ?",
        args: [`\n[ESCALATED_AT: ${now}] [ESCALATION_COUNT: ${escalationCount}]`, taskId]
      });
    }

    // Log the escalation to chat_alerts. escalation_count is accounting for
    // escalations only — the lowering budget is lower_count, capped by
    // ESCALATION_MAX_LOWER in dispatcher.mjs (2026-11-12, AUTO-LOWER-ON-STALE).
    const maxLower = Number(process.env.ESCALATION_MAX_LOWER) || ESCALATION_MAX_LOWER;
    // telegram:false - this path already sent its own richer Telegram message
    // above (same bot, same founder chat); writeChatAlert's generic escalation
    // must not duplicate it (founder's brief 2026-11-24, defect 3).
    await writeChatAlert({
      type: EXECUTION_EVENTS.AUTO_LOWER,
      task: taskId,
      from: provider,
      to: null,
      error: `Escalation #${escalationCount} recorded`,
      details: `Task ${taskId} escalated to founder at ${now}. Escalation count: ${escalationCount} (lowering budget lower_count is capped at ${maxLower}, see dispatcher.mjs)`,
      telegram: false
    }, db).catch(() => {});

    return { escalated_at: now, escalation_count: escalationCount };
  } catch (e) {
    console.log(`[${new Date().toISOString()}] AUTO-LOWER: failed to record escalation metadata for task ${taskId}: ${e.message}`);
    return null;
  }
}

/**
 * Initializes chat_alerts table in database if it does not exist.
 */
async function initChatAlertsTable(db = client) {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS chat_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      type TEXT NOT NULL,
      task TEXT NOT NULL,
      from_provider TEXT,
      to_provider TEXT,
      error TEXT,
      details TEXT
    )
  `);
}

/**
 * Writes a structured alert record to chat_alerts table and logs it.
 * Redacts secrets before persistence and output.
 */
async function writeChatAlert(alert, db = client) {
  const ts = alert.ts || new Date().toISOString();
  const type = String(alert.type || "failure");
  const task = String(alert.task || "");
  const from = alert.from ?? null;
  const to = alert.to ?? null;
  const error = alert.error ? redactSecrets(String(alert.error)) : null;
  const details = alert.details ? redactSecrets(String(alert.details)) : null;

  try {
    await initChatAlertsTable(db);
    await db.execute({
      sql: "INSERT INTO chat_alerts (ts, type, task, from_provider, to_provider, error, details) VALUES (?, ?, ?, ?, ?, ?, ?)",
      args: [ts, type, task, from, to, error, details],
    });
  } catch (err) {
    console.error(`[${ts}] writeChatAlert failed: ${redactSecrets(err?.message || err)}`);
  }

  const alertJson = { ts, type, task, from, to, error, details };
  console.log(`[${ts}] [chat_alert] ${JSON.stringify(alertJson)}`);

  // 2026-11-24 (founder's brief, defect 3): an escalation that only lives in
  // Turso is invisible to the human it exists for - the queue stopped being
  // quiet and became silent. Every alert now ALSO goes to Telegram: one bot
  // (TELEGRAM_BOT_TOKEN, the same token executor.yml already uses for its
  // failure ping), one recipient (telegramRecipientChatId, the same founder
  // chat the local queue notifies), one format (telegramEscalationText).
  // Callers that send their own richer Telegram message (escalateToFounder)
  // pass telegram:false so the founder gets one message per event, not two.
  // Never allowed to break the caller: no token -> no-op, send failure -> log.
  if (alert.telegram !== false) {
    try {
      const token = process.env.TELEGRAM_BOT_TOKEN;
      if (token) {
        const chatId = alert.chatId ? String(alert.chatId) : telegramRecipientChatId();
        await notifyTelegram(chatId, telegramEscalationText(alertJson, ts));
      }
    } catch (err) {
      console.error(`[${ts}] writeChatAlert: telegram escalation failed: ${redactSecrets(err?.message || err)}`);
    }
  }

  return { success: true, alert: alertJson };
}

/**
 * Extracts failed plugin names from dsh startup/container logs.
 */
function parseFailedPlugins(log) {
  const text = String(log || "");
  const plugins = new Set();
  const patterns = [
    /plugin\(s\)\s+failed to load:\s*(\S+)/g,
    /plugin tree failed to load:\s*(\S+)/g,
    /Failed to load plugin:\s*(\S+)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text)) !== null) {
      plugins.add(m[1].trim());
    }
  }
  return [...plugins];
}

/**
 * Smoke check of dsh headless profile initialization beyond `dsh --version`.
 * Spawns an actual dsh container with a patch to confirm plugin attachments.
 */
async function smokeCheckProfile(options = {}) {
  const provider = options.provider || "nvidia";
  const model = options.model || (PROVIDER_CONFIG[provider]?.models?.[0] || "default-model");
  const patchContent = `- id: agent-default-model\n  config:\n    provider: ${provider}\n    model: ${model}\n`;
  const patchFile = path.join(os.tmpdir(), `dsh-smoke-${Date.now()}-${Math.random().toString(36).slice(2)}.yml`);
  await writeFile(patchFile, patchContent, "utf-8");

  try {
    return await new Promise((resolve, reject) => {
      const child = spawn("dsh", ["--profile", "headless", "--patch", patchFile, "boot check"], {
        cwd: WORKDIR,
        env: {
          ...process.env,
          DSH_PERMISSION_MODE: "danger-full-access",
          DSH_PROXY_DUMMY_KEY: "unused",
        },
      });
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new StructuredError("smokeCheckProfile timed out", {
          code: ERROR_CODES.TIMEOUT_LOOP,
          category: "bootstrap",
          context: { provider, model, timeoutMs: 30000 },
          recoveryHint: RECOVERY_HINTS.INSPECT_LOGS,
        }));
      }, 30000);

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => (out += d));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d) => (err += d));

      child.on("close", (code) => {
        clearTimeout(timer);
        const combined = `${out}\n${err}`;
        const failedPlugins = parseFailedPlugins(combined);
        if (failedPlugins.length > 0) {
          const e = new StructuredError(`plugin(s) failed to load: ${failedPlugins.join(", ")}`, {
            code: ERROR_CODES.BOOTSTRAP_FAILURE,
            category: "bootstrap",
            context: { provider, failedPlugins, exitCode: code },
            recoveryHint: RECOVERY_HINTS.INSPECT_LOGS,
            failedPlugins,
          });
          e.failedPlugins = failedPlugins;
          return reject(e);
        }
        if (/Cordis startup failed/i.test(combined) || /Error initializing profile/i.test(combined)) {
          // CLOUD-MAINT-c-e-progress-loop-distinction-b--c, 2026-10-13: dsh
          // raw output is secret-capable (provider/config errors echo
          // request or auth details) - mask at capture time, same as
          // runDshOnce does for its own dsh output, before this Error
          // text can reach any logging or print.
          return reject(new StructuredError(`Cordis profile startup failed: ${redactSecrets(err || out)}`, {
            code: ERROR_CODES.BOOTSTRAP_FAILURE,
            category: "bootstrap",
            context: { provider, exitCode: code },
            recoveryHint: RECOVERY_HINTS.INSPECT_LOGS,
          }));
        }
        if (code === 0 || /AUTH|Unauthorized|401/i.test(combined)) {
          return resolve({ ok: true, status: "initialized" });
        }
        if (code !== 0) {
          // CLOUD-MAINT-c-e-progress-loop-distinction-b--c, 2026-10-13: same
          // capture-time masking as above - raw dsh stderr must not travel
          // into an Error that later gets logged or printed unmasked.
          const e = new StructuredError(`dsh smoke check exited ${code}: ${redactSecrets(err.slice(-500))}`, {
            code: ERROR_CODES.BOOTSTRAP_FAILURE,
            category: "bootstrap",
            context: { provider, exitCode: code, failedPlugins },
            recoveryHint: RECOVERY_HINTS.INSPECT_LOGS,
            failedPlugins,
          });
          e.failedPlugins = failedPlugins;
          return reject(e);
        }
        resolve({ ok: true, status: "initialized" });
      });

      child.on("error", (e) => {
        clearTimeout(timer);
        reject(createStructuredError(e, { provider, category: "bootstrap" }));
      });
    });
  } finally {
    await unlink(patchFile).catch(() => {});
  }
}

/**
 * Checks homogeneity of @deepseek-ai npm package versions to prevent task 64 regressions.
 */
function verifyDshTreeHomogeneity(rootPath) {
  const scopeDir = path.join(rootPath, "@deepseek-ai");
  if (!existsSync(scopeDir)) {
    return { ok: true, coreVersion: null, mismatches: [] };
  }
  const corePkgJson = path.join(scopeDir, "dsh", "package.json");
  if (!existsSync(corePkgJson)) {
    return { ok: true, coreVersion: null, mismatches: [] };
  }
  let coreVersion = null;
  try {
    const parsed = JSON.parse(readFileSync(corePkgJson, "utf-8"));
    coreVersion = parsed.version;
  } catch {
    return { ok: false, coreVersion: null, mismatches: ["unreadable core package.json"] };
  }

  const mismatches = [];
  try {
    const entries = readdirSync(scopeDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name === "dsh") continue;
      const pkgPath = path.join(scopeDir, ent.name, "package.json");
      if (existsSync(pkgPath)) {
        try {
          const pkgData = JSON.parse(readFileSync(pkgPath, "utf-8"));
          if (pkgData.version && pkgData.version !== coreVersion) {
            mismatches.push(`@deepseek-ai/${ent.name}@${pkgData.version}`);
          }
        } catch {}
      }
    }
  } catch {}

  return {
    ok: mismatches.length === 0,
    coreVersion,
    mismatches,
  };
}

/**
 * High-level bootstrap verification helper.
 */
async function verifyBootstrap(options = {}) {
  const smoke = await smokeCheckProfile(options);
  return {
    ok: smoke.ok,
    profileBooted: true,
    pluginsOk: true,
    status: smoke.status,
  };
}

// ============================================================================
// Triage/decomposition (2026-09-12, founder's own repeated instruction -
// provider rotation alone isn't an escalation path for a task that's
// genuinely too big for any single provider's context/TPM ceiling, e.g.
// real Groq 8000 TPM + Mistral 429 + a still-unclear NVIDIA failure all on
// the SAME oversized prompt, task 1, same day).
//
// This project already has a triageCheck()/triageSplit() pair
// (worker/triage-check.js, worker/triage.js) built and tested during
// tonight's GHQ-h-h work, but it targets a different, superseded
// architecture entirely (Cloud Run + Docker, a checked-out `plexus-doc`
// git repo, file-based `.md` task briefs matching the LOCAL queue.sh
// convention). This queue's own `tasks.text` column is plain, self-
// contained natural-language text with no file-path convention at all -
// dropping that code in as-is would create subtask rows whose `text` is
// a nonexistent file path, which dsh would receive as a literal (garbage)
// prompt. Reusing the real, tested CLASSIFICATION prompt/logic below, but
// writing a new, plain-text-only split function matching this queue's
// real shape.
// ============================================================================

// 2026-10-04: real gap found via task 64 (runs 37178108573, 37214241683) -
// the triage decision was made on the task TEXT alone (task 64: 2179 chars,
// ~550 tokens) while the real work prompt carries dsh's own AGENTS.md
// auto-load (maxBytes 32768, ~8K tokens) plus the agent tool schema - the
// part that actually blows the provider ceiling (groq on-demand TPM 8000;
// run 37214241683: groq 413, Requested 12457). The triage model could not
// see any of that, so a coherent-but-too-big brief was judged "one unit"
// (verified live: {"split": false}, HTTP 200, 1666 tokens) and never split.
// The facts below are passed into every triage call so the decision is made
// with the real numbers in view. Founder's own choice, 2026-10-04: amend the
// prompt and pass the fact, not a forced split.
const CLAIM_TIME_PAYLOAD_FACT = "Полный промпт работы - это НЕ только текст задачи ниже: dsh автозагружает AGENTS.md (maxBytes 32768, примерно 8K токенов) и добавляет схему инструментов агента; полный промпт примерно на 8-10K токенов больше самого текста задачи. Ориентир лимита: groq on-demand TPM 8000 токенов на запрос.";
const EXHAUSTED_PAYLOAD_FACT = CLAIM_TIME_PAYLOAD_FACT + "\nВСЕ провайдеры очереди уже отвергли полный payload этой задачи целиком: groq вернул 413 (payload too large), nvidia и mistral - rate limit, google - 400. Ни один бесплатный провайдер не примет этот payload одним вызовом. Дробление на подзадачи - единственный оставшийся путь выполнить задачу.";

// 2026-10-07, [NO-TRIAGE] marker: a task whose text carries "[NO-TRIAGE]"
// declares itself leaf-level and is NEVER decomposed - not at claim time,
// not on provider exhaustion. Fixes the real non-converging cascade (tasks
// 89-107 over 11 dispatches, 9 of them triage splits): single-step "read X,
// extract Y" tasks kept being split into 2-3 subtasks that were themselves
// split again. The marker is the task author's own declaration that the
// task is already one unit. Deliberately NOT gating the timeout-progress
// re-decomposition path - that is a different failure mode (real progress
// cut off by a timeout) and has not produced a cascade.
function hasNoTriageMarker(text) {
  return typeof text === "string" && text.includes("[NO-TRIAGE]");
}

// [JOINT], 2026-11-14: a task the founder must take part in. Same marker,
// same meaning as the local queue's queue.sh (Local-Cloud Parity, AGENTS.md
// 2026-11-03) - one vocabulary for both contours, not two.
// The marker must sit in a HEADING inside the first lines. Caught by this
// function's own first unit test (2026-11-14): a plain substring search
// paused an ordinary brief that merely *discussed* the [JOINT] mechanism in
// its opening prose. A marker the executor decides to apply is exactly the
// substitution-of-the-author's-decision the marker rules forbid, and a
// marker found in prose is that mistake made by accident.
function hasJointMarker(text) {
  if (typeof text !== "string") return false;
  return text.split("\n").slice(0, 5)
    .some((line) => /^\s*#{1,6}\s/.test(line) && line.includes("[JOINT]"));
}

const TRIAGE_PROMPT = `Задача ниже написана как ОДНА единица работы для агента, но выглядит большой или упоминает несколько разных файлов/шагов. Оцени честно: это реально одна связная единица, или несколько независимых шагов, каждый из которых можно сделать и проверить отдельно?

Целевой размер каждой подзадачи - то, что один вызов модели может реально выполнить без превышения лимита провайдера по токенам (ориентир - несколько тысяч токенов на весь промпт, не десятки тысяч).

Если ОДНА связная единица и её ПОЛНЫЙ промпт работы укладывается в лимит провайдера (см. ФАКТ О РАЗМЕРЕ PAYLOAD ниже, когда он есть) - ответь ровно: {"split": false}. Если ФАКТ О РАЗМЕРЕ PAYLOAD прямо говорит, что полный промпт НЕ укладывается в лимит (все провайдеры уже отвергли payload целиком) - дели, даже если текст задачи связный: связность текста не делает задачу выполнимой одним вызовом модели.

Если ниже приведён блок "ФАКТ О РАЗМЕРЕ PAYLOAD" - это проверенный факт, не оценка: реальные цифры полного промпта (текст задачи + автозагружаемый dsh AGENTS.md + схема инструментов) и реального лимита провайдера. Учитывай его наравне с текстом задачи.

Если НЕСКОЛЬКО - ответь JSON строго такой формы, без пояснений вокруг:
{"split": true, "subtasks": [{"title": "короткий заголовок", "text": "самодостаточный текст этой подзадачи - ВСЁ, что нужно агенту знать, включая любые конкретные пути/файлы/язык/метод из исходной задачи, повторённые ДОСЛОВНО как в исходном тексте, не только в первой подзадаче - не пересказывай своими словами и не заменяй методологию"}]}

КАЖДАЯ подзадача выполняется ОТДЕЛЬНЫМ процессом без общей памяти с другими подзадачами - если один шаг узнаёт путь к файлу, следующий шаг про этот же файл должен получить этот путь явно в своём собственном "text", а не полагаться на то, что предыдущий шаг его "запомнил".

ВАЖНО - реальный случай, пойманный 2026-09-12: если шаг Б реально нуждается в КОНКРЕТНОМ ВЫЧИСЛЕННОМ РЕЗУЛЬТАТЕ шага А (не просто в том же файле/контексте, а в конкретном числе/значении, которое шаг А должен сначала реально получить - например "число, которое найдёт предыдущий шаг"), НЕ дели такую задачу - подзадачи выполняются отдельными процессами без связи между собой, шаг Б физически не может получить настоящий результат шага А и либо провалится, либо ВЫДУМАЕТ значение вместо реального - это хуже, чем не делить вообще. В таком случае ответь {"split": false}, даже если задача большая.

ВАЖНО - реальный случай, пойманный 2026-09-13: твоя работа здесь - ТОЛЬКО резать исходную задачу на упорядоченные куски, а НЕ придумывать заново, КАК её делать. Если исходный текст уже называет конкретный язык/файлы/модуль для переиспользования/конвенцию (например "JS, переиспользуя site/engine/*.js", "фичи-окна {20,50,100} как в impulse.py", "разбиение по календарной середине на IS/OOS") - каждая подзадача должна повторить эти детали ДОСЛОВНО, как есть в исходном тексте. НЕЛЬЗЯ: менять язык реализации, придумывать новые имена файлов/модулей, ссылаться на несуществующие файлы (например "notes/...plan.txt"), заменять уже заданный метод на другой. Если исходная методология непонятна или противоречива - это повод ответить {"split": false} и оставить как есть, а не заменить её собственной придуманной версией.

---
`;

function extractTriageJson(text) {
  const trimmed = (text || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const m = trimmed.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      return JSON.parse(m[0]);
    } catch {
      return null;
    }
  }
}

// Cheap, plain chat-completion call for classification only - no dsh, no
// tool use, no provider rotation needed here (if the classifier call
// itself hits a real capacity failure, fail safe and just run the task
// as one unit rather than risk never processing it at all).
async function triageCheck(text, payloadFact) {
  const provider = PROVIDER_ORDER[0];
  const cfg = PROVIDER_CONFIG[provider];
  const apiKey = process.env[cfg.apiKeyEnv];
  if (!apiKey) return { split: false };
  try {
    const res = await fetch(`${cfg.baseURL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      // 2026-10-04: the payload fact (when given) sits between the prompt's
      // own instructions and the task text - the model decides with the real
      // numbers in view, not on the brief's size alone.
      body: JSON.stringify({ model: cfg.models[0], messages: [{ role: "user", content: TRIAGE_PROMPT + (payloadFact ? `ФАКТ О РАЗМЕРЕ PAYLOAD (проверен, не оценка):\n${payloadFact}\n\n---\n` : "") + text }] }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) return { split: false };
    const data = await res.json();
    const raw = (data?.choices?.[0]?.message?.content || "").trim();
    const parsed = extractTriageJson(raw);
    if (!parsed) return { split: false };
    if (parsed.split === true && Array.isArray(parsed.subtasks) && parsed.subtasks.length > 0) {
      const valid = parsed.subtasks.filter(
        (st) => st && typeof st.title === "string" && st.title.trim() && typeof st.text === "string" && st.text.trim()
      );
      if (valid.length > 0) return { split: true, subtasks: valid };
    }
    return { split: false };
  } catch (err) {
    console.log(`[${new Date().toISOString()}] triage check failed (${redactSecrets(err.message)}), proceeding as one unit (fail-safe)`);
    return { split: false };
  }
}

// Inserts each subtask as a real, independent plain-text row - no files,
// no separate repo, matching this queue's actual `tasks.text` shape.
// 
// GHQ2-c, 2026-09-14 (built directly by Claude Code, founder's own
// real-time call - the local queue's own automated attempts at this
// exhausted every model without converging). Real gap: subtasks are
// inserted with no ordering marker at all, so a later sibling's own
// dispatch could run before an earlier, still-unaccepted sibling - the
// exact class of bug the LOCAL queue.sh's sibling-order guard already
// exists to prevent. No schema change (parentTask.id/index would need a
// new column on `tasks`, a real migration, not done tonight) - instead
// the order is embedded directly in `text` as a `[SIB i/n parent:P]`
// marker, parsed back out by siblingOrderOk() below before a subtask is
// ever allowed to run.
// 2026-10-11, PLEXUS-S13-UNBLOCK: не дробить глубже 2 уровней.
// Ребёнок ребёнка редко становится leaf-level; цепочки растут, ни
// один лист не достигается (rope-asymmetry: 11 диспатчей → 9 сплитов
// → 1 результат). Если это ребёнок — не дробить, выполнять как есть.
async function triageSplit(parentTask, decision) {
  // Вычисляем глубину сплита: парсим [SIB i/n parent:P] из текста родителя
  // и рекурсивно считаем предков через БД.
  let depth = 0;
  const parentInfo = extractParentAndSiblingInfo(parentTask, parentTask.text);
  if (parentInfo && parentInfo.parentId) {
    let currentParentId = parentInfo.parentId;
    while (currentParentId) {
      depth++;
      if (depth >= 2) break;
      const res = await client.execute({
        sql: "SELECT text FROM tasks WHERE id = ?",
        args: [currentParentId],
      });
      if (!res.rows.length) break;
      const info = extractParentAndSiblingInfo(null, res.rows[0].text);
      if (!info || !info.parentId) break;
      currentParentId = info.parentId;
    }
  }
  if (depth >= 2) {
    console.log(`[${new Date().toISOString()}] TRIAGE: depth ${depth} reached, not splitting further`);
    return { split: false, ids: [] };
  }

  const ids = [];
  const total = decision.subtasks.length;
  for (let i = 0; i < total; i++) {
    const st = decision.subtasks[i];
    const sibMarker = `[SIB ${i + 1}/${total} parent:${parentTask.id}]`;
    const res = await client.execute({
      sql: "INSERT INTO tasks (text, status, creator_id, lane) VALUES (?, ?, ?, ?)",
      args: [`${sibMarker} [${st.title}] ${st.text}`, "ожидает", parentTask.creator_id, parentTask.lane || "architect"],
    });
    ids.push(Number(res.lastInsertRowid));
  }
  return ids;
}
// ============================================================================
// Diagnost (2026-09-13, ported from this project's own local queue.sh /
// queue-diagnose.py - founder's own instruction: a failed task should
// tell you WHY it failed, not just that it did, and the local queue
// already has exactly this real, tested mechanism. NOT reused as-is:
// the local script calls a LOCAL litellm proxy (127.0.0.1:4000) that
// doesn't exist on a GitHub Actions runner - ported the real prompt/
// verdict-list/parsing logic to JS, using the same direct-provider call
// as triageCheck() instead. Deliberately NOT ported: the local script's
// docs/queue-failure-playbook.md pattern-matching (a whole separate,
// project-local learned-patterns file this repo has no equivalent of
// yet) - this always reports "no known pattern", same as a fresh/empty
// playbook locally. Advisory only, same as the original: this only
// classifies and explains, it never changes what actually ran.
// ============================================================================

const DIAGNOSE_VERDICTS = {
  no_address: "бриф просит прочитать/использовать то, адрес чего в нём не назван",
  no_access: "нужный факт существует, но у модели нет доступа (нет ключа, нет CLI, нет прав)",
  impossible_as_written: "бриф просит действие, для которого нет механизма (не построено/не подключено)",
  provider_down: "провайдер действительно не ответил",
  model_looped: "модель действительно ходила по кругу, имея всё необходимое",
  brief_conflicts_rules: "бриф противоречит правилам стека, модель встала между двумя указаниями",
  unclear: "по логу причину назвать нельзя",
};

// GHQ2-b, 2026-09-14 (built directly by Claude Code, founder's own
// real-time call - the local queue's own automated attempts at this
// exhausted every model without converging). These four verdicts are the
// ones only a human can actually fix (missing address/access/mechanism, or
// a real conflict in the brief) - retrying the same brief on a different
// model cannot help any of them, mirroring queue.sh's own queue-blocked.txt
// semantics for exactly this class of verdict.
const PERMANENT_VERDICTS = new Set([
  "no_address",
  "no_access",
  "impossible_as_written",
  "brief_conflicts_rules",
]);

const DIAGNOSE_PROMPT = `Ниже лог провалившейся попытки выполнить задачу и сам бриф задачи (в этой очереди бриф - это просто текст задачи, без отдельного файла).

Ответь СТРОГО в этом формате, четыре строки, ничего больше:

VERDICT: <одна метка из списка>
FACT: <какого КОНКРЕТНОГО факта не хватило, одной строкой; или NONE>
EVIDENCE: <дословная цитата из лога, доказывающая вердикт, одной строкой>

Допустимые метки VERDICT и что каждая значит:
{verdicts}

Правила:
- VERDICT ровно одна метка и ровно из списка. Свои не придумывай.
- FACT - это недостающий факт (путь к файлу, имя модели, команда), а не пересказ задачи. Если ничего не не хватало - NONE.
- EVIDENCE - настоящая строка из лога, не твой пересказ.
- Не предлагай, что делать. Только диагноз.

БРИФ:
---
{brief}
---

ЛОГ ПРОВАЛИВШЕЙСЯ ПОПЫТКИ:
---
{log}
---
`;

function parseDiagnosis(answer) {
  const out = {};
  for (const key of ["VERDICT", "FACT", "EVIDENCE"]) {
    const m = new RegExp(`^${key}:\\s*(.+)$`, "m").exec(answer || "");
    out[key] = m ? m[1].trim() : "";
  }
  return out;
}

// Same direct-provider call as triageCheck() - a cheap classification
// call, not dsh/tool-use. Fails safe (returns null) on any error, same
// as the original script's exit-2 "не смог отработать" - never treated
// as a real verdict.
async function diagnose(brief, log) {
  const provider = PROVIDER_ORDER[0];
  const cfg = PROVIDER_CONFIG[provider];
  const apiKey = process.env[cfg.apiKeyEnv];
  if (!apiKey) return null;
  const verdictList = Object.entries(DIAGNOSE_VERDICTS)
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");
  const prompt = DIAGNOSE_PROMPT
    .replace("{verdicts}", verdictList)
    .replace("{brief}", brief.slice(0, 6000))
    .replace("{log}", log.slice(-8000));
  try {
    const res = await fetch(`${cfg.baseURL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: cfg.models[0], messages: [{ role: "user", content: prompt }] }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const answer = (data?.choices?.[0]?.message?.content || "").trim();
    const got = parseDiagnosis(answer);
    if (!(got.VERDICT in DIAGNOSE_VERDICTS)) return null;
    let line = `ДИАГНОЗ: ${got.VERDICT} - ${DIAGNOSE_VERDICTS[got.VERDICT]}`;
    if (got.FACT && got.FACT.toUpperCase() !== "NONE") line += `\n  не хватило: ${got.FACT.slice(0, 300)}`;
    if (got.EVIDENCE) line += `\n  из лога: ${got.EVIDENCE.slice(0, 300)}`;
    line += "\n  (диагност только предполагает; правку в бриф вносит человек)";
    return { line, permanent: PERMANENT_VERDICTS.has(got.VERDICT) };
  } catch {
    return null;
  }
}

export {
  runCommand,
  isLongComputeJob,
  isResumeJob,
  extractResumeFrom,
  extractCommand,
  parseDuration,
  extractJobCap,
  getEffectiveTimeout,
  savePartialArtifact,
  uploadTaskCheckpointsAndArtifacts,
  findLatestCheckpoint,
  executeResume,
  extractParentAndSiblingInfo,
  blockDependentSiblings,
  pushBranch,
  isRetryableFailureTask,
  classifyFailure,
  checkTreeCompletion,
  executeLongCompute,
  doWork,
  run,
  claimTask,
  loadTursoCredentials,
  redactSecrets,
  installSecretRedactionHook,
  notifyTelegram,
  escalateToFounder,
  checkoutTaskBranch,
  taskVerdictFromResult,
  getLastArtifactPushReason,
  getLastPendingBranchRef,
  releaseStuckTaskAfterCrash,
  // EXECUTOR-CANCEL-COMMAND: the human-facing cancel command (argv parsing,
  // the idempotent status write, the read-back confirmation).
  cancelTask,
  cancelCommand,
  parseCancelArgs,
  CANCELLED_STATUS,
  pushTaskArtifacts,
  pushFailureReason,
  stageTaskArtifacts,
  pushAcceptedArtifacts,
  briefManifest,
  briefDeclaresNoArtifact,
  briefDeclarationGaps,
  reportFileList,
  filesAddedSince,
  gateVerdict,
  pendingBranchName,
  pushPendingBranch,
  ACCEPT_OVERDUE_STATUS,
  JOB_CAP_MINUTES,
  ACCEPTANCE_WINDOW_MINUTES,
  waitForAcceptance,
  // TG-ACCEPTANCE-GATE: Telegram acceptance gate & rejection replies
  FOUNDER_CHAT_ID,
  pending_rejection,
  pendingRejections,
  setPendingRejection,
  clearPendingRejection,
  getPendingRejection,
  handleCallbackQuery,
  handleRejectReply,
  pollAcceptanceUpdates,
  rollbackLocalWork,
  readTaskStatus,
  briefTitle,
  artifactFileList,
  existingFilesIn,
  stageFilesFromManifest,
  commitReachedOrigin,
  triageSplit,
  triageCheck,
  hasNoTriageMarker,
  diagnose,
  parseDiagnosis,
  DIAGNOSE_VERDICTS,
  PERMANENT_VERDICTS,
  // Provider contracts
  PROVIDER_ORDER,
  PROVIDER_CONFIG,
  CAPACITY_RE,
  nextProvider,
  detectDailyRateLimit,
  // QUEUE-RETRY-ON-FIX-d: the external-condition detectors and the
  // blocked_on field they write. Exported so the integration pass (and the
  // tests) can call them instead of re-deriving the shapes - the detector and
  // its test must not be two copies of a rule.
  detectMissingToken,
  detectGeoBlock,
  blockedOnOf,
  withBlockedOn,
  BLOCKED_ON,
  BLOCKED_ON_VALUES,
  QE_TOKEN_PATH,
  GEO_BLOCK_PAUSE_MS,
  runDshOnce,
  parseDshStructuredError,
  resolveVertexBaseURL,
  client,
  // From sibling-parser.mjs (re-exported)
  parseSiblingMarker,
  buildSiblingMarker,
  makeSiblingOrderOk,
  siblingOrderOk,
  // Progress vs Loop & Stuck detection
  classifyProgressVsLoop,
  classifyTimeoutKill,
  detectLoop,
  detectStuckTask,
  TASK_STATUSES,
  EXECUTION_EVENTS,
  // Chat alerts
  initChatAlertsTable,
  writeChatAlert,
  // Structured error handling
  StructuredError,
  createStructuredError,
  ERROR_CODES,
  RECOVERY_HINTS,
  // Bootstrap & plugin verification
  parseFailedPlugins,
  smokeCheckProfile,
  verifyDshTreeHomogeneity,
  verifyBootstrap,
  // Escalation & Auto-lower config
  ESCALATION_STALE_HOURS,
  ESCALATION_MAX_LOWER,
  getEscalationConfig,
  // EXECUTOR-SUCCESS-CLASSIFIER failure markers and checks // SUCCESS-CLASSIFIER-b:
  FAILURE_MARKERS, // SUCCESS-CLASSIFIER-b:
  checkResultFailureMarkers, // SUCCESS-CLASSIFIER-b:
  isStubOnlyReport, // SUCCESS-CLASSIFIER-b:
  // EXECUTOR-ERROR-TRUNCATION helpers
  ERROR_MAX_LINES,
  ERROR_MAX_CHARS,
  errorFirstLine,
  errorContextLine,
  truncateErrorText,
  providerErrorLogLines,
  providerHttpStatus,
  providerExitCode,
};

/**
 * ZOMBIE-HOTFIX, 2026-11-08 (layer two of two): release a task that any
 * unhandled throw leaves stuck in 'выполняется'.
 *
 * Layer one guards the specific final write. This covers every OTHER way the
 * pass can die - and `run()` has ~100 lines of awaits before that write, each
 * of which would otherwise produce the exact same zombie by a different route.
 *
 * Same verdict and same reasoning as layer one: 'провал', the founder's
 * prescribed value, retryable because an infrastructure crash says nothing
 * about the brief. The write itself is minimal (id, status, result) for the
 * same reason as before: if the DB is the thing that is broken, a richer
 * statement fails identically and leaves the row stuck.
 */
async function releaseStuckTaskAfterCrash(taskId, err) {
  console.error(redactSecrets(err?.stack || err?.message || err));
  try {
    await client.execute({
      sql: `UPDATE tasks SET status = 'провал', result = ? WHERE id = ? AND status IN ('выполняется', 'ждёт_приёмки')`,
      args: [`CRASH-GUARD 2026-11-08: pass died before the verdict was written (${String(err?.message || err).split("\n")[0]}). Released from 'выполняется' or 'ждёт_приёмки' so the dispatcher can pick it up; no verdict was recorded, and nothing was pushed while the pass was waiting for acceptance.`, taskId],
    });
    console.error(`[${new Date().toISOString()}] CRASH_GUARD: task ${taskId} released from 'выполняется'/'ждёт_приёмки' to 'провал' after an unhandled throw`);
  } catch (releaseErr) {
    console.error(`[${new Date().toISOString()}] CRASH_GUARD_FAILED: could not release task ${taskId} (${redactSecrets(releaseErr?.message || releaseErr)}) - row remains in 'выполняется'/'ждёт_приёмки' and needs manual cleanup`);
  }
  process.exit(1);
}

/**
 * EXECUTOR-CANCEL-COMMAND, 2026-11-XX: the `cancel <id>` command.
 *
 * The status 'отменена' existed in this file since blockDependentSiblings
 * (a890396) started writing it for the order-blocked tail of a sibling chain,
 * but nothing could SET it on request - a task could only ever become
 * 'отменена' as a consequence of a predecessor dying. The founder (Plexus's
 * request, 2026-11-03: «нужна команда отмены задач») asked for the action
 * itself: a human names an id and the row becomes 'отменена'.
 *
 * Deliberate shape decisions, each with its reason:
 *
 * 1. IDEMPOTENT, NOT AN ERROR. A second `cancel` of an already-cancelled id
 *    prints "уже отменена" and exits 0. The alternative (a backfill error)
 *    would make the honest retry of a command whose effect is already true
 *    look like a failure, and a founder re-running a command because the
 *    first run's output scrolled away would get a non-zero exit for nothing.
 *    Exit 0 is safe here precisely because the command is a state setter:
 *    "the row is 'отменена'" is true after both runs.
 *
 * 2. blocked_reason IS CLEARED. The sibling-order guard distinguishes a
 *    deliberate withdrawal from a cascade cancellation by exactly this column
 *    (sibling-parser.mjs, makeSiblingOrderOk): a clean 'отменена' lets the
 *    successor run, while an 'отменена' that carries a blocked_reason naming a
 *    dead predecessor keeps the successor waiting (the chain is broken, not
 *    skipped). A human cancel is the first kind. Leaving a stale
 *    founder-fixable block on a withdrawn row would keep the successor parked
 *    for a reason that no longer exists - the row is withdrawn, so there is
 *    nothing left to fix.
 *
 * 3. READ BACK, DON'T ASSUME. Turso is the source of truth: after the UPDATE
 *    the row is SELECTed again and the command only reports success when that
 *    read really says 'отменена'. A rowsAffected>0 is not proof.
 *
 * 4. STATUS ONLY, NO DELETE. No row is removed, no text/result is rewritten
 *    (the earlier cloud attempt, task 168, appended "[CANCELLED]" to result -
 *    that is a second write this command does not need).
 *
 * @param {number|string} taskId - the task id to cancel
 * @param {object} [opts]
 * @param {import("@libsql/client").Client} [opts.db] - DB client (tests)
 * @returns {Promise<{ok: boolean, code: string, id: string, message: string,
 *   previousStatus?: string, verifiedStatus?: string}>}
 */
async function cancelTask(taskId, opts = {}) {
  const db = opts.db || client;
  const id = String(taskId);
  // Credentials first: without them the client silently falls back to
  // file::memory: (loadTursoCredentials), and "task not found" would then be
  // a lie about a database that was never opened.
  if (tursoCreds.url === "file::memory:") {
    return {
      ok: false,
      code: "NO-DATABASE",
      id,
      message: `CANCEL: задача ${id} не отменена - Turso credentials не заданы (TURSO_DATABASE_URL/TURSO_AUTH_TOKEN), команда не открывала реальную базу`,
    };
  }

  const before = await db.execute({
    sql: "SELECT id, status, blocked_reason FROM tasks WHERE id = ?",
    args: [id],
  });
  const row = before.rows && before.rows[0];
  if (!row) {
    return {
      ok: false,
      code: "NOT-FOUND",
      id,
      message: `CANCEL: задачи ${id} нет в Turso - отменять нечего (строка не удалена и не создана)`,
    };
  }

  // Idempotency (decision 1): the requested state already holds.
  if (String(row.status) === CANCELLED_STATUS) {
    return {
      ok: true,
      code: "ALREADY-CANCELLED",
      id,
      previousStatus: CANCELLED_STATUS,
      verifiedStatus: CANCELLED_STATUS,
      message: `CANCEL: задача ${id} уже '${CANCELLED_STATUS}' - повторный cancel не ошибка (выход 0)`,
    };
  }

  // A row currently owned by an in-flight pass will be overwritten by that
  // pass's own verdict write. The cancel still stands (the founder asked for
  // it), but silence here would be a lie about ordering.
  const runningWarning = String(row.status) === TASK_STATUSES.RUNNING
    ? `\nCANCEL: внимание - задача ${id} была в статусе 'выполняется': если проход ещё жив, его итоговая запись перезапишет этот статус`
    : "";

  const upd = await db.execute({
    sql: "UPDATE tasks SET status = ?, blocked_reason = NULL WHERE id = ?",
    args: [CANCELLED_STATUS, id],
  });
  if (!upd.rowsAffected || upd.rowsAffected < 1) {
    return {
      ok: false,
      code: "NOT-UPDATED",
      id,
      previousStatus: String(row.status),
      message: `CANCEL: задача ${id} не обновлена (UPDATE затронул 0 строк) - статус остаётся '${row.status}'`,
    };
  }

  // Read back (decision 3): Turso, not this process, decides the outcome.
  const after = await db.execute({
    sql: "SELECT id, status, blocked_reason FROM tasks WHERE id = ?",
    args: [id],
  });
  const confirmed = after.rows && after.rows[0];
  if (!confirmed || String(confirmed.status) !== CANCELLED_STATUS) {
    return {
      ok: false,
      code: "READBACK-MISMATCH",
      id,
      previousStatus: String(row.status),
      verifiedStatus: confirmed ? String(confirmed.status) : "",
      message: `CANCEL: задача ${id} - UPDATE прошёл, но обратное чтение дало '${confirmed ? confirmed.status : "<нет строки>"}' вместо '${CANCELLED_STATUS}': статус НЕ подтверждён`,
    };
  }

  return {
    ok: true,
    code: "CANCELLED",
    id,
    previousStatus: String(row.status),
    verifiedStatus: String(confirmed.status),
    message: `CANCEL: задача ${id}: '${row.status}' -> '${CANCELLED_STATUS}' (подтверждено обратным чтением строки из Turso, запись не удалена)${runningWarning}`,
  };
}

/** Usage line for the CLI entry, kept next to the parser it explains. */
const CANCEL_USAGE = [
  "использование:",
  "  node scripts/executor.mjs                 - один проход очереди (обычный путь воркфлоу, TASK_ID из окружения)",
  "  node scripts/executor.mjs cancel <id>     - перевести задачу <id> в статус 'отменена' (идемпотентно)",
  "  node scripts/executor.mjs help            - эта справка",
].join("\n");

/**
 * Pure argv parser for the cancel command, split out of cancelCommand so the
 * contract (exactly one positive-integer id, no flags, no extra words) is
 * testable without a database.
 *
 * @param {string[]} argv - everything after the word "cancel"
 * @returns {{ok: true, id: string} | {ok: false, reason: string}}
 */
function parseCancelArgs(argv) {
  if (argv.length !== 1) {
    return { ok: false, reason: `нужен ровно один аргумент - id задачи (получено ${argv.length})` };
  }
  const raw = String(argv[0]).trim();
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
    return { ok: false, reason: `'${raw}' не id задачи (ожидалось целое число > 0)` };
  }
  return { ok: true, id: raw };
}

/**
 * CLI front-end for cancelTask: parses argv, prints the result, sets the exit
 * code. Unknown arguments are rejected instead of being ignored, so a typo
 * ("cancel 12 34", "cancell 12") can never silently start a full queue pass.
 *
 * @param {string[]} argv - process.argv.slice(3), i.e. everything after "cancel"
 * @returns {Promise<void>}
 */
async function cancelCommand(argv) {
  const parsed = parseCancelArgs(argv);
  if (!parsed.ok) {
    console.log(`CANCEL: ${parsed.reason}\n${CANCEL_USAGE}`);
    process.exitCode = 2;
    return;
  }
  try {
    const res = await cancelTask(parsed.id);
    console.log(res.message);
    process.exitCode = res.ok ? 0 : 1;
  } catch (err) {
    // Errors go through redactSecrets: a libsql error string can carry the
    // database URL, and the URL is not a secret but the token never belongs
    // in a log (AGENTS.md, маскирование секретов).
    console.error(`CANCEL: задача ${parsed.id}: ошибка - ${redactSecrets(err?.message || String(err))}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && process.argv[1].endsWith('executor.mjs')) {
  // EXECUTOR-CANCEL-COMMAND, 2026-11-XX: a human/Plexus-facing subcommand,
  // parsed BEFORE the pass. The workflow invokes this script with no
  // arguments (`run: node scripts/executor.mjs` in .github/workflows/
  // executor.yml) and the dispatcher raises tasks through
  // `gh workflow run executor.yml -f taskId=<id>`, so argv is EMPTY on every
  // automated path: dispatching on it cannot change the queue's own behavior,
  // it only adds a door that was missing.
  const cliArgs = process.argv.slice(2);
  const first = String(cliArgs[0] || "").trim().toLowerCase();
  if (cliArgs.length === 0) {
    const crashGuardWrapped = async () => {
      // Re-read at throw time, not at call time: the guard is cleared the moment
      // a verdict is recorded, so a task whose outcome was already written is
      // never released a second time.
      try {
        return await run();
      } catch (err) {
        if (activeTaskIdForCrashGuard !== null) {
          await releaseStuckTaskAfterCrash(activeTaskIdForCrashGuard, err);
          return;
        }
        console.error(redactSecrets(err?.stack || err?.message || err));
        process.exit(1);
      }
    };
    crashGuardWrapped();
  } else if (first === "cancel") {
    cancelCommand(cliArgs.slice(1));
  } else if (first === "help" || first === "--help" || first === "-h") {
    console.log(CANCEL_USAGE);
  } else {
    console.log(`executor.mjs: неизвестная команда '${cliArgs[0]}'\n${CANCEL_USAGE}`);
    process.exitCode = 2;
  }
}
