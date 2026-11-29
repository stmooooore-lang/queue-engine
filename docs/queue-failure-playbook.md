# Queue failure playbook — for whoever is watching the queue

Started 2026-09-04, founder's own call: `docs/DECISIONS.md` is a
chronological, append-only history — the right place to prove something
happened, the wrong place to CONSULT before acting, since nobody reads
the whole thing before reacting to a stuck task. This file is the
opposite: a short, growing list of "if you see this failure shape, do
this" entries, kept small on purpose (see AGENT-RULES.md #16 — a
default-read/frequently-consulted file has a real cost every time,
condense in place rather than let it grow unbounded).

One shared file, not a personal one — "whoever is watching the queue" is
an interchangeable role (a different Claude Code session, or the founder
himself checking in), not a specific person with their own notes.

**How to use this**: before reacting to an exhausted escalation ladder
or a blocked "нужно уточнение" task, check whether its shape matches an
entry below. If it does, apply the same response instead of re-deriving
it. If it doesn't, work it per AGENT-RULES.md #20 and ADD an entry here
once resolved — that's the actual "self-learning" step, not just fixing
the one task.

## Entries

### Whole escalation ladder loops identically on an open-ended "write X from scratch" brief

**Symptom**: every model in the role's fallback ladder (weak to
strongest available) fails the SAME way — repeats the task's own plan
back in its reasoning, never calls a tool, gets killed by the 10-minute
ceiling (or finishes with nothing written). Diagnost verdict:
`model_looped`, with no fixable missing address.

**Not the cause**: model weakness. If the strongest model in the ladder
does it too, it's not a capability gap.

**Likely cause**: the brief asks for an unscoped "design and implement a
script/feature" deliverable rather than a bounded step, and something
about the shape encourages open-ended re-planning instead of action
(mechanism not fully understood as of 2026-09-04 - this is a treated
symptom, not a diagnosed root cause).

**Response**: don't burn a 5th+ attempt guessing at a brief rewrite. Do
this instead, in order:

1. Read the brief's "What to do" and "Acceptance" sections yourself -
   the acceptance check names the exact required deliverable (a file, a
   function, specific terms a report must contain). That's the real spec.
2. Check for existing partial work first (`git status`/`ls` on whatever
   the brief names) - a killed attempt may have already written a real,
   working piece. Read it before writing anything; extend it, don't
   overwrite it wholesale (a brief saying "create a new file" does not
   mean discard working content already there).
3. For anything the code needs to know about the environment (an exact
   file path, an event/data shape, a config value) - confirm it directly
   against the real thing on disk/in the repo, don't guess from the
   brief's prose alone. Example: STACK-17-b needed the real dsh session
   JSON event shape - found by decompressing an actual
   `session.jsonl.zstd` and inspecting one real tool-call event, not by
   assuming a shape.
4. Write the missing piece(s). Run the result for real against real
   data, not synthetic-only - a script that only passes hand-written
   unit tests hasn't proven it works against what it will actually see.
5. Write the report as its own file at
   `docs/decisions.d/<task-id>.md`, heading `<task-id> —`, matching
   exactly what the brief's "Report format" section asks for.
6. Merge it into `docs/DECISIONS.md` yourself, the same way `queue.sh`
   does it (see `queue.sh` around `_rep_file`/`_rep_dest`): append
   `\n---\n\n` + the report file's content + `\n` to `DECISIONS.md`, then
   move the `docs/decisions.d/` file into `queue-log/` as
   `merged-<task-id>-<timestamp>.md` so it isn't re-merged later.
7. Actually run the brief's own acceptance-check bash block against the
   result - don't assume it'll pass, run it and read the real output.
8. Append the task's exact `queue-tasks.txt` line to `queue-accepted.txt`
   (same three-field `workdir;filepath;model` format) so the queue skips
   it as already done and any sibling tasks blocked on it unblock.
9. Update this playbook entry (or add a new one) with anything learned
   that would change steps 1-8 next time - that's the step that makes
   this self-learning instead of a one-off.

Precedent for doing a queue item by hand at all: STACK-18-a, done by the
founder himself 2026-09-01 when the queue couldn't.

**First seen**: STACK-17-b (`dsh_loop_check.py`), 2026-09-04. Three
different models/providers (nemotron via two roles, then gemini-2.5-pro
on the strongest available lane) all failed identically.

### A resolved sibling doesn't auto-clear its own siblings' "predecessor not resolved" block

**Symptom**: task B was blocked ("предшественник по декомпозиции не
решён и уже исчерпан") because sibling A hadn't resolved yet. A gets
resolved later (escalation succeeds, or Claude Code does it directly per
the entry above) - B still shows blocked afterward, not picked up on the
next pass.

**Cause**: `is_blocked_now()` (`queue.sh`) only compares B's own brief
file's mtime against the mtime recorded at block time - it never
re-checks whether A is actually done now. The live "is my sibling done"
check (further down in `queue.sh`, the `_sog_blocker` logic) would
correctly find no blocker, but it's never reached, because the persisted
mtime-based block gates everything before it.

**Response**: once the real blocker (A) is confirmed resolved (in
`queue-accepted.txt`), touch B's own brief file (a trivial edit - e.g.
`printf '\n' >>` its `.md` file) to bump its mtime and clear the stale
`is_blocked_now` gate. Don't wait for it to clear itself - it won't.

**First seen**: STACK-17-c, 2026-09-04, after STACK-17-b was resolved
directly per the entry above.

### Your own direct-completion report can fail its own acceptance check - a required literal phrase split by word-wrap

**Symptom**: wrote a report by hand (per the entry above), acceptance
still fails even though the required term is clearly in the text when
read normally.

**Cause**: an acceptance check that does a plain substring match (e.g.
`"no loop detected" in chunk.lower()`) needs the exact phrase on one
line - if it's written wrapped across a line break (`no loop\ndetected`),
the substring literally isn't there, even though it reads fine to a
human and even though the same text would look identical rendered as
markdown.

**Response**: before calling a hand-written report done, actually run
the brief's own acceptance bash block against it (step 7 in the entry
above) - don't just proofread by eye. If it fails on a "missing
expected terms" message that names a phrase you know you wrote, check
for exactly this: a line-wrap or other formatting splitting it.

**First seen**: STACK-17-c, 2026-09-04 - own report used "no loop
detected" but wrapped it as "no loop\ndetected", so the queue's own
concurrent attempt (which merged the file and ran acceptance itself,
racing my hand-write) saw it fail and blocked the task with
`no_address` before I'd finished. Found and fixed on the actual acceptance
re-run, not assumed correct.

### `no_access` verdict — the fix isn't a technical decision, it's a scope question for the founder

**Symptom**: diagnost verdict `no_access` - the missing fact exists
somewhere real, but the agent running in this workdir's sandbox has no
key/CLI/permission to reach it (typically: work needed in a different
repo the local queue's dsh sandbox can't touch, e.g. `queue-engine`).

**Not the same as the other exhausted-ladder classes above.** Those get
resolved by Claude Code deciding and acting directly - a technical call.
`no_access` is different: whether to WIDEN what a role/worker can touch
(cross-repo access, a new credential, broader scope) is a security/scope
decision, not a technical one - it is the founder's call, every time,
not something to default into granting.

**Response**: Claude Code can still often do the underlying work itself
(it already has broader access than a sandboxed queue worker - see
CLOUD-STACK1-a-c, AUDIT-04-b/pre-commit-secret-scan.sh, both done this
way 2026-09-04). But if the real fix is actually GIVING a role/worker
new standing access (not a one-off "I'll do this one myself"), that's a
proposal to the founder, not a decision to make unilaterally.

**First seen as its own class**: 2026-09-04, founder's own distinction,
prompted by CLOUD-STACK1-a-c and AUDIT-04-b both hitting `no_access`.

### An auto-decomposed brief names two different report file paths in different sections (`brief_conflicts_rules`)

**Symptom**: The queue's own triage decomposition writes a subtask brief
where "Context"/"What to do" names one `docs/decisions.d/<name>.md` path
(often copied from the wrong sibling subtask during decomposition) while
the standard "Report format" boilerplate section names the correct one -
`docs/decisions.d/<this task's own file name>.md`. The model burns the
whole attempt reasoning in circles about which path is authoritative,
correctly diagnosed by the diagnost as `brief_conflicts_rules`.

**Response**: There is only one correct path, always - the one
`queue.sh`'s own merge step actually reads, built from the task's own
file name (`_rep_file="$workdir/docs/decisions.d/$_rep_id.md"`, see
`queue.sh` near "ОТЧЁТ: перенесён"). Any other path named elsewhere in
the brief is a copy-paste defect from decomposition, not a real choice.
Fix: edit the brief's "What to do"/"Context" section to stop naming a
literal path at all (point to "Report format below" instead), so there
is only ever one authoritative filename in the whole brief. The mtime
edit clears the block; no need to touch "Report format" itself.

**First seen**: 2026-09-05, `CLOUD-STACK2-b-d-document-decision` (blocked
its own decomposition siblings `CLOUD-STACK2-c/d/e` in a chain until
fixed).

**Seen again same day**: `CLOUD-STACK1-a-f-d-docker` - "What to do" named
the PARENT `CLOUD-STACK1-a-f`'s own report path instead of its own;
looped identically on three different models before the mismatch was
found. Confirms this is a real, recurring triage-decomposition pattern,
not a one-off - worth checking on-sight in any new decomposed brief that
loops with `brief_conflicts_rules`.

### A single-line grep exclusion silently fails when the excluded phrase wraps (real newline OR literal `\n`)

**Symptom**: a mechanical text-matching check inside `queue.sh` itself
(not a task's own acceptance check - the queue's own internals, e.g.
`classify_failure`'s spec_defect detector) is meant to exclude one known
boilerplate phrase before searching for a real signal, using a single
`grep -v` regex with one literal space between words. The excluded
phrase happens to wrap onto a second line somewhere in a real log -
sometimes as a genuine newline (grep can never match across lines),
sometimes as a literal `\n` two-character JSON escape (breaks a
single-space regex expecting one space character). The exclusion quietly
does nothing in either case, and the boilerplate re-triggers the exact
false positive the exclusion was built to prevent.

**Response**: don't try to patch the grep regex with more alternation -
both wrap forms recur and a new one will appear again. Normalize first:
read the whole file, collapse literal `\n` AND real whitespace runs to a
single space (Python `re.sub`, not shell), THEN do one substring removal
of the known phrase, THEN search what remains for the real signal. Test
against the real log that exposed the bug AND the original real log the
exclusion was first built for (regression) AND a synthetic case where the
real signal is genuinely present elsewhere.

**First seen**: 2026-09-05, `CLOUD-STACK2-b-d` (real task, passed by the
diagnost's own `model_looped` verdict, misclassified `spec_defect` by
`classify_failure`) - second occurrence of this exclusion breaking
(first: 2026-09-03, `AUDIT-03-a`, fixed with a plain-space regex that
itself later broke on this new wrap form).

### Whole escalation ladder loops identically on a bounded task with an exact multi-line shell command to run

**Symptom**: every model in the role's fallback ladder fails the SAME way
- `model_looped` - but unlike the open-ended "design/implement" version
of this symptom, the brief here is already fully bounded (a literal,
ready-to-run multi-line shell snippet, e.g. `VAR=$(sed ...); curl ...`).
Real cause found by reading the actual reasoning trace (STACK-11-a,
2026-09-05): the model re-derives the exact same correct plan over and
over, stuck re-analyzing how to escape/nest quotes to cram a multi-line
command into ONE tool-call string - it never actually calls the tool.

**Not the cause**: an unscoped/open-ended brief (that's the OTHER
whole-ladder-loop entry above) - here the command itself was already
fully specified, character for character.

**Response**: don't rewrite the brief - the command was already correct.
Either run the exact command directly yourself (same self-triage as any
exhausted-ladder case) and report the real result, or, if handing back to
the queue, split the snippet into two separate tool calls (set the env
var, THEN run curl referencing it) instead of one nested-quoted one-liner
- avoids the quoting-paralysis loop entirely.

**First seen**: 2026-09-05, `STACK-11-a-check-cohere-completion-call`.
Diagnost's own PATTERN match did not catch this as the same class as the
open-ended-brief entry above (correctly - the root cause differs), so it
reached a real block; resolved directly per AGENT-RULES.md #20.

### A parent task's acceptance regex collides with its own children's headings (`matches[-1]` picks the wrong entry)

**Symptom**: a parent research/planning task (e.g. `CLOUD-STACK1-a`) was
marked accepted long ago, but its acceptance check - `re.finditer(r"^...
PARENT-ID\s*[—-].{0,N}")` then `matches[-1]` - has no boundary after
`PARENT-ID`, so it also matches any child heading that starts with the
same prefix followed by a hyphen (`PARENT-ID-a`, `PARENT-ID-b`, ...).
Every time a NEW child gets its own report merged into `docs/DECISIONS.md`
later in the file, `matches[-1]` silently starts pointing at the newest
CHILD's content instead of the parent's own - the parent's regression
check then fails with "missing expected terms" that were never in the
child's content to begin with. First found 2026-09-05 auditing a real
regression on `CLOUD-STACK1-a` (broken by `CLOUD-STACK1-a-f-a`'s new
entry) - and tracing it further showed the PARENT never actually had its
own write-up at all; its original "acceptance" had already been a false
positive matching some earlier sibling.

**Response**: (1) fix the acceptance regex with a boundary so it can't
match a child - `PARENT-ID(?!-[a-zA-Z0-9])\s*[—-]` instead of
`PARENT-ID\s*[—-]`. (2) Check whether the parent ever actually got its
own genuine entry (grep for its real title, not just the ID prefix,
across `docs/DECISIONS.md`) - if not, synthesize one honestly from the
already-real children's reports (cite each, don't invent new findings)
rather than leaving the regex permanently failing or reverting to the
collision-prone version.

**Not yet systematically audited**: several other parent briefs use the
same unbounded pattern (`AUDIT-06`, `AUDIT-07`, `AUDIT-09`, `AUDIT-11`,
`AUDIT-12`, `CLOUD-STACK2-a` at least, found by grep 2026-09-05) - only
`CLOUD-STACK1-a` has been fixed so far. Treat this as a real, standing
risk for any parent with lettered children until each is checked.

**First seen**: 2026-09-05, `CLOUD-STACK1-a` (regression triggered by
`CLOUD-STACK1-a-f-a`'s new entry).

### A brief names a bare filename that actually lives in a different repo

**Symptom**: diagnost verdict `model_looped` (not `no_address`, not
`no_access`) on a task whose "What to do" names files by bare relative
path (e.g. `worker/index.js`, `poller.mjs`) with no repo prefix. The
model correctly avoids broad exploration per its own "What NOT to do"
rule, tries the one permitted targeted `find`/`glob` (the STACK-17-c
exception), finds nothing (the file genuinely does not exist inside this
repo's working directory), and then loops instead of concluding "brief
defect, stop" - because the STACK-17-c exception text only anticipates
a same-repo missing-path case, not a file that lives in an entirely
different, unmounted repo.

**Response**: this is a mechanical fix Claude Code can make directly
(not a founder scope decision - the file IS reachable, filesystem read
access already exists, only the correct path was missing). Locate the
real file with a one-off `find` from Claude Code's own broader access
(not the task's sandboxed one-shot), add the exact absolute path(s) to
the brief's Context/What-to-do sections, and note in the brief that no
search is needed - the path is already given. Editing the brief's mtime
is itself the unblock.

**First seen**: `CLOUD-STACK2-d-a`, 2026-09-05 - brief said
`worker/index.js` and `poller.mjs`, both actually at
`~/my work/plexus/queue-engine/worker/index.js` and
`~/my work/plexus/queue-engine/scripts/poller.mjs` (a sibling repo, and
`poller.mjs` also one directory deeper than a bare-name guess would
find). Looped through 3 full model escalations (plexus-act → plexus-pro
→ plexus-architect) before exhausting the ladder and escalating here.

### Model loops trying to be clever about NOT reading a large file in full

**Symptom**: diagnost verdict `model_looped` on a task whose "What to
do" points at a specific section of a large, known file (e.g.
`docs/DECISIONS.md`, thousands of lines) and whose "What NOT to do"
forbids broad repo exploration. The model correctly avoids reading the
whole file, but instead of a simple grep-then-read-the-section approach
it spirals planning increasingly elaborate ways to extract "just" the
needed lines without ever settling on one and reading them - the
reasoning trace shows repeated "we must not read the whole file... let's
use grep... then read the relevant lines... let's write a command to
do that" without ever executing a final read.

**Response**: a mechanical fix, same shape as the "bare filename in a
different repo" entry above - Claude Code finds the exact line
number(s) of the target heading(s) directly (`grep -n`), and adds them
to the brief so the model has a direct `Read` target with offset/limit,
no search step of its own required. If the source file is itself
append-only (like `docs/DECISIONS.md`), note that in the brief too -
line numbers for existing content stay stable as more gets appended, so
this fix does not go stale from later appends.

**First seen**: `CLOUD-STACK2-e-a`, 2026-09-05 - target was 3 named
sections (`PLEXUS-LC-c`, `-d`, `-e`) inside `docs/DECISIONS.md` (3400+
lines at the time). Diagnost verdict on the first failure was
`no_address` (unknown class, one extra attempt granted per diag-solve);
second failure confirmed `model_looped` with the reasoning trace
matching this pattern exactly.

### A brief asks to model a file's structure off a file containing real secrets, without requiring templating

**Symptom**: no diagnost verdict at all - the task PASSES acceptance
cleanly, because acceptance only checks structure/text, never checks
whether real secret values leaked into the new file. Found by direct
founder question, not by the queue's own mechanisms - a real blind spot
in this project's QA (`queue-qa.py` does cheap textual verification,
never scans for literal API-key-shaped strings).

**Response**: any brief that says "read <file with real credentials> to
understand its structure, create <new file>" MUST also say "template
every credential field as `os.environ/<PROVIDER>_API_KEY` (or the
project's existing equivalent), never copy the literal value" - do not
assume this is implied. If an existing safe-generation tool already
solves this exact problem (this project's own `make-cloud-config.py`,
which asserts no literal key patterns leak into its output), the brief
should say to reuse or match that pattern explicitly, not just "look at
the structure."

**First seen**: `CLOUD-STACK2-b-b`, 2026-09-05 - brief said "Read the
local config.yaml to understand the model_list structure... Create
cloud-stack2/cloud-config.yaml" with no mention of templating. The model
did exactly what was asked and copied real NVIDIA/Gemini/Groq/Mistral
keys plus a real GCP service-account file path directly into the new
file, undetected until the founder asked why key-separation (already
solved for the old VM/GitHub-Actions stack via `make-cloud-config.py`)
didn't carry over to this one.

### A brief names real providers/services to configure without their real base URLs or key-env-var names

**Symptom**: diagnost verdict `no_address` on a task whose "What to do"
names real external providers/services by name (e.g. "Groq, Mistral,
NVIDIA, Gemini") and asks for a real config file referencing each
(base URL + API key), but never states the actual base URLs, nor how the
key field should be named. This differs from the "bare filename in a
different repo" entry above - there is no local file to find at all,
the missing facts are external service addresses and a naming
convention, not a path.

**Response**: same self-triage as the other mechanical classes - find
the real base URLs directly (public, stable API docs/existing config in
this repo already using them, e.g. `config.yaml`'s own real provider
deployments) and add them to the brief. For a key field: it names an
ENV VAR, not a literal value - pick clear names (`<PROVIDER>_API_KEY`)
and say explicitly in the brief that only the name goes in the file,
the real value stays wherever this project already keeps secrets
(`keys.txt`, git-ignored) and gets wired in as a deployment secret
later, as a separate step. Never let a brief imply printing a real key
value is fine "for now."

**First seen**: `GHQ-b-b-create-dsh-settings-yaml-for-github-work`,
2026-09-11 - brief said "Groq, Mistral, NVIDIA, Gemini... real base
URLs and apiKeyEnv" with none of those actually given anywhere in the
brief or its parent `GHQ-b`.

### A brief asks to inspect an installed package/file that lives outside the task's own project tree, not just a different repo

**Symptom**: a diagnost verdict that doesn't fit any known class (seen as
`provider_down` here, could plausibly show as `no_address` or
`no_access` too - the diagnost's own pattern match isn't reliable for
this shape yet) on a task whose "What to do" asks to check an installed
dependency's real behavior (e.g. "confirm whether `dsh-llm-retry`
switches providers on failure") without naming where that package
actually lives on disk. Close cousin of the "bare filename in a
different repo" entry above, but the target here is a NODE MODULE under
a machine-level path (`~/.dsh/profiles/node_modules/...`), not another
project repo - a plain `find`/`glob` from inside the task's own workdir
may not reach it at all.

**Response**: same mechanical fix as the sibling entries - Claude Code
locates the real package path directly (`find / -path "*/node_modules/
@scope/pkg*"`) and reads its own README/source for the real, documented
behavior, then bakes the CONFIRMED FACT directly into the brief (not
just the path - the actual finding), removing the "go check" step
entirely so the executor never needs that reach again. Record the fact
in `docs/DECISIONS.md` too, since it's a real, durable finding about a
third-party package, not just a brief-editing note.

**First seen**: `GHQ-c-port-rotation-escalation-logic`, 2026-09-11 -
brief asked to confirm `@deepseek-ai/dsh-llm-retry`'s cross-provider
scope; real answer (same-target-only, no fallback) found directly in
the package's own installed README.

### Whole escalation ladder loops identically on a bounded "decide between two options and document the tradeoff" brief

**Confirms the existing open-ended-brief entry above generalizes to
DECISION tasks, not just "build X from scratch" ones** - two different
models (`plexus-act`, then `plexus-pro`) failed identically (a real
timeout/loop kill, then `model_looped`) on a task that was already
narrowly scoped (pick same-repo-vs-separate-repo, write one report file)
but still open-ended in the sense that reaching the decision itself
required weighing a real tradeoff, not looking up a fact.

**Response**: identical to the existing entry - don't wait for a third
model. Read the brief's own acceptance section for the required
deliverable shape, make the actual call yourself with the context
already in hand (no new research needed if the option space is already
understood), write the report, mark it accepted.

**First seen**: `CHAT-a-a-decide-and-document-clone-shape-for-chat`,
2026-09-11.

### A triage-decomposed child brief says "using the decision from the previous step" without resolving it to real paths

**Symptom**: `no_address` on a child brief generated by triage
decomposition, whose "What to do" refers back to an earlier sibling's
decision/output in the abstract ("using the decision from the previous
step", "the file" for an existing-content caveat) without ever stating
the concrete repo/file paths that decision actually produced. Different
from the sibling entries above - there's no external package or
different-repo file to find; the missing address is the PARENT
task's own already-decided answer, just never copied forward into this
child's brief text.

**Response**: read the actual decision (the earlier sibling's real
`docs/DECISIONS.md` entry, e.g. `CHAT-a-a`'s), extract the concrete
paths/names it settled on, and write them directly into this child's
brief - don't leave the model to re-derive or guess the parent's
decision from scratch. Also drop or resolve any "if it already has
content" caveat that names nothing.

**First seen**: `CHAT-a-b-implement-telegram-webhook-and-turso-rea`,
2026-09-11 - referred to "the decision from the previous step"
(`CHAT-a-a`'s real-repo-and-directory-layout choice) without stating
the repo path or file names at all.

### The brief was rejected before any model ran — the acceptance unit is not a runnable fenced block

**Symptom**: the task never reached a model at all: the escalation reason is
"чеклист отклонил бриф до попытки" (mechanical checklist, or the AI checker
with the reasoner's verdict) and the stuck-context line names the acceptance
unit itself — `acceptance: ## Acceptance has no real bash/python code
block`, a truncated or empty fenced block, or a heredoc/quoting bug inside
it. The diagnost's `не хватило` wording is about the block, never about work,
paths, capacity or a model. 60 of the 60 escalations 25/11 15:00 → 26/11 were
this class (43 mechanical, 17 AI-checklist).

**Not the cause**: model weakness, provider capacity, a missing address, or
`brief_conflicts_rules` meaning two conflicting report paths. Nothing ran — no
model, no agent, no artifact — so nothing about the executor applies. The
class is also NOT the "two different report paths" entry that the verdict
label resolves to: that entry's hint tells the retry to unify two report
paths, which cannot fix this brief, and the retry then fails the same way.

**Likely cause**: the brief's `## Acceptance` is prose, or a fenced block that
is not falsifiable (`grep … | head -5 || FAIL` cannot fail — `head` exits 0 on
empty input), or a grep of `docs/DECISIONS.md` instead of the artifact itself.
The defect is in the brief, and every retry of the same row fails identically
until the brief is fixed — it is not a model failure and must not count as one
in provider/rotation statistics.

**Response**: fix the brief, not the task. The acceptance unit must be a fenced (three-backtick) block that actually runs and exits nonzero when its condition is false; it must name the real file or command; and the author must run it before setting the task. Then re-queue the row. A retry with the SAME brief is wasted
attempt — do not burn the escalation ladder on it.

**First seen**: 60 escalations 25/11 15:00 → 26/11 (44 of them from the live
queue in one day, "Где встала" naming the acceptance block), recorded in
`docs/decisions.d/PARITY-FIRST-IMPLEMENT.md`; entry written 2026-11-27 on the
founder's word ("делай"), after the baseline run showed the class resolving to
the wrong entry's response.

### Провайдер умер: квота / авторизация / отказ провайдера — это не вина задачи

**Symptom**: прогон встал на 429 (дневная квота бесплатного тарифа), 401
(токен или ключ), отказе или недоступности провайдера; смерть случилась на
стороне провайдера, сам прогон называет причину `provider_down`.
**Not the cause**: бриф, задача, приёмка, исполнитель, модель — они ни при чём.
**Provider side**: yes
**Likely cause**: ёмкость/квота стороне провайдера, либо истёкший ключ.
**Response**: задача возвращается в очередь с причиной (статус `ожидает`, не
`провал_фатальный`); цепочку соседей не замораживать; повтор — после сброса
квоты или замены ключа. Смерть провайдера пишется в историю задачи с причиной,
а не в терминальный вердикт.
**First seen**: 2026-11-27 (отчёт Плексуса, пункт 5: прогон умер на дневной
квоте, строка оказалась `провал_фатальный` и задача больше не выбиралась).
