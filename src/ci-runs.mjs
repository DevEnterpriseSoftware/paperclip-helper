// GitHub Actions runs an agent is waiting on (watchdog, 11).
//
// An agent that pushes and waits for CI usually says so ("waiting on run
// 1234567890", a link to the run) and stops, or schedules a Paperclip monitor
// to look again later. Monitors give up after a timeout or a number of attempts,
// and a run that queues behind others (one self-hosted runner, a busy org) can
// finish long after that. Nothing then wakes the agent: the issue sits blocked
// or in progress with CI long since green or red. The watchdog reads the run
// the agent named, and once it has finished, and the agent hasn't run on the
// issue since, comments with the result, which wakes the agent.
//
// Optionally (WATCHDOG_CI_RERUN_JOBS) a failed run whose failed jobs all match a
// pattern you know to be flaky is re-run first, a few times per run, and only
// reported once an attempt passes or the re-runs are used up.
//
// The backstop (WATCHDOG_CI_BACKSTOP_MIN). An issue left in progress, owned by an
// agent, with no run and no monitor, has no live path for Paperclip's disposition
// guard: when the agent's run ends that way, Paperclip wakes it to "repair" the
// disposition, twice, then blocks the issue for the board ("unchanged_source_state_
// exhausted"). A comment naming a run isn't a live path; a scheduled monitor is. So
// while the run an agent waits on is still going, the watchdog gives its issue a
// Paperclip monitor of its own: one check, hours out (the run's worst case), whose
// notes name the run (an issue the agent left in todo, where Paperclip keeps no monitor,
// is moved to in progress for it: raiseFromTodo). The watchdog still reports the run
// when it finishes; the monitor fires only if that report never comes. It is cleared once the agent's run for the
// report has started, not with the report: cleared with it, the issue would have no live
// path while the report's wake waits to start, Paperclip's guard would take the agent's
// previous run as one that ended without a disposition again, and the report's wake would
// start as that run's disposition repair, one attempt from the board (settleReports). A
// report's wake that ended in that recovery anyway is restored once (checkReportLoops), and
// so is any issue Paperclip blocked when its repairs ran out (restoreEscalation).
//
// A hold keeps it, and is kept while the run goes. Paperclip can hold the issue for
// reconciliation while the backstop stands (a disposition repair the monitor made
// unnecessary, suppressed before it started: the very monitor causes the hold), and
// sets it blocked with the monitor in place. Any release wakes the agent (the move to
// todo, the saved messages, Paperclip's continuation), and the agent has nothing to do
// but say it is still waiting; a run that ends a moment before the backstop is back is
// the next repair, the next suppression and the next hold. So watchdogs 7 and 22 ask
// heldWait before they release one: while the run goes, 7 keeps its hold, and 22 (whose
// runs did nothing) releases it with the backstop put back on the issue in progress
// before anything is delivered, so that one wake ends with the wait in place (with
// WATCHDOG_KEEP_HOLDS_FOR_CI, 22 keeps it too); once the run has finished the report is
// posted behind the hold and the release delivers it (reportHeld): one wake, with the result. The record of the backstop outlives a move
// of the held issue to todo (a comment reopens it, and Paperclip clears the monitor),
// so the wait is still known then.
//
// A long wait. A run can queue for a day behind others, so while GitHub says it is queued or
// running (stillGoing) nothing here ends the wait early: the backstop is moved out before it
// comes due, any number of times, the issue is looked at however long ago it was touched
// (ciGoing, its record), and a hold is kept past the backstop's own timeout. A run that ended
// cancelled with nothing newer to replace it (GitHub cancels a job after 24 hours in the queue)
// is reported as that: nobody else will tell the agent.
//
// A second gate (CI_SECOND_GATES, second-gate.mjs). In a repository whose slow lanes run in a
// second workflow that reports through a commit status, a run that passed is only half the
// verdict. lookupRun reads the other half, so every check here sees one run: going while the
// gate is open, then finished, green or red. The wait is the same whichever half is open. Such
// a run is never re-run: a new attempt may not be one the second workflow takes.

import { listIssues } from "./paperclip.mjs";
import { ACTIVE_RUN, activeOn, agentMention, approvalWaitingOn, asleep, mapLimit, onIssue, pausedRefusal, ts, WATCHDOG_SIGNATURE } from "./util.mjs";
import { pendingCards } from "./questions.mjs";
import { prRefs } from "./stages.mjs";
import { notesText } from "./quiet-notes.mjs";
import { createSecondGate, finishedAtOf, gateReason, verdictOf } from "./second-gate.mjs";

// Runs are referred to by id (11 digits today) or by URL. A bare number needs at
// least 9 digits and a word that says it's a run, so a PR or issue number never
// matches.
const RUN_URL = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)/gi;
// "check run 4123…" is a check run (another id space), not a workflow run.
const RUN_WORD = /(?<!check[\s-])\b(?:workflow\s+run|CI\s+run|run(?:\s+id)?|runs)\s*[#:/]?\s*(\d{9,})\b/gi;
const MAX_REFS = 3;

// The runs a piece of text names, newest first (run ids only grow), as
// { repo, id }: repo is "owner/name" (lower case) for a URL, null for a bare id.
// "The failure in run A is fixed; waiting on run B": B is the one waited on.
export function runRefs(text) {
  const out = [];
  const seen = new Set();
  const s = String(text ?? "");
  const add = (repo, id) => {
    if (seen.has(id) || out.length >= MAX_REFS) return;
    seen.add(id);
    out.push({ repo, id });
  };
  const found = [];
  for (const m of s.matchAll(RUN_URL)) found.push([m[1].toLowerCase(), m[2]]);
  for (const m of s.matchAll(RUN_WORD)) found.push([null, m[1]]);
  found.sort((a, b) => (BigInt(b[1]) > BigInt(a[1]) ? 1 : BigInt(b[1]) < BigInt(a[1]) ? -1 : 0));
  for (const [repo, id] of found) add(repo, id);
  return out;
}

// The text an agent wrote about what it waits on: its latest comment on the issue
// and the notes of a Paperclip monitor it scheduled (the monitor's externalRef is
// redacted when read, its notes aren't). `comments` are newest first.
export function waitingText(comments, agentId, monitor) {
  return waitingOn(comments, agentId, monitor).text;
}

// The same, with when the agent said it: a comment written after the run finished
// means the agent saw the result (it watched the run within its own run).
//
// An agent often names the run once and follows up without repeating it
// ("blocked on run X", then "cleared a dependency; still waiting on CI"). When
// its latest comment names no run, its most recent one that does counts. When it
// spoke is still its latest comment, so a run that finished before the agent last
// spoke is never reported: it may have seen the result.
export function waitingOn(comments, agentId, monitor) {
  const mine = (Array.isArray(comments) ? comments : []).filter((c) => c?.authorAgentId === agentId);
  const named = mine.find((c) => runRefs(c.body).length > 0) ?? mine[0];
  return { text: [named?.body ?? "", monitor?.notes ?? ""].join("\n"), saidAt: mine[0]?.createdAt ?? null };
}

// Does this comment say the agent is still waiting on the run? A comment written
// after the run finished usually means the agent saw the result, but not one that
// still waits on it: Paperclip's recovery and disposition runs have agents post
// "still waiting on run X" lines without ever reading CI. It waits on the run when it
// says it waits ("waiting on", "waiting for", "awaiting", "blocked on") and the newest
// run it names is this one, or it names no run and speaks of CI ("still waiting on
// CI"). "No longer waiting" doesn't count. `run.replaced`: the id of an older run on the same
// commit that this one replaced (second-gate.mjs), which the agent may still name.
const WAITING = /\b(?:wait(?:s|ing)?\s+(?:on|for|until)|awaiting|blocked\s+on)\b/i;
const NOT_WAITING = /\b(?:no\s+longer|not|stopped|done|finished)\s+(?:wait(?:s|ing)?|blocked)\b/i;
const CI_WORD = /\b(?:CI|checks?|builds?|pipelines?|workflows?|actions)\b/i;
export function stillWaitsOn(text, run) {
  const s = String(text ?? "");
  if (!WAITING.test(s) || NOT_WAITING.test(s)) return false;
  const refs = runRefs(s);
  if (refs.length) return [run.id, run.replaced].some((id) => id != null && String(refs[0].id) === String(id));
  return CI_WORD.test(s);
}

// Has the agent seen the finished run? It has when it started a run on the issue after
// the run finished, or commented after the run finished (it watched the run within its
// own run), unless everything it said since (since that run started, if it did) still
// waits on the run: then it never read the result. `comments` are the assignee's, as
// { at, body }; `lastStart` is when its latest run since the finish started, or null.
// "ran" or "commented" when it has, else null.
export function sawRun(comments, run, finishedAt, lastStart) {
  const after = (Array.isArray(comments) ? comments : []).filter((c) => c.at >= (lastStart ?? finishedAt));
  const waits = after.length > 0 && after.every((c) => stillWaitsOn(c.body, run));
  if (waits) return null;
  if (lastStart != null) return "ran";
  return after.length ? "commented" : null;
}

// Conclusions that say nothing about the change: a run cancelled (often by a newer
// push), skipped, or waiting on someone's approval. Not reported.
export const UNINFORMATIVE = new Set(["cancelled", "skipped", "neutral", "action_required", "stale"]);

// A Paperclip monitor that will still wake the agent by itself: leave it to that.
// Only a scheduled monitor fires. A triggered one has fired and waits for the
// agent to schedule it again, and a cleared one is done, so neither wakes anyone
// by itself. A scheduled one acts when its next check comes (or only just came:
// Paperclip's scheduler looks every 30 seconds by default). Past its timeout or
// out of attempts, it is cleared then instead of fired, and wakes the agent only
// under the default recovery policy, wake_owner (issue_monitor_recovery); the
// others tell the board instead. (dispatchClaimedIssueMonitor and
// issueMonitorLimitClearReason, server/src/services/heartbeat/scheduling.ts)
const MONITOR_GRACE_MS = 2 * 60_000;
export function monitorPending(monitor, now) {
  if (monitor?.status !== "scheduled") return false;
  const next = ts(monitor.nextCheckAt);
  if (!next || next + MONITOR_GRACE_MS <= now) return false;
  const timeout = ts(monitor.timeoutAt);
  const max = Number(monitor.maxAttempts);
  const spent = Boolean(timeout && timeout <= next) || (max > 0 && Number(monitor.attemptCount ?? 0) + 1 > max);
  return !spent || (monitor.recoveryPolicy ?? "wake_owner") === "wake_owner";
}

// ---------------------------------------------------------------- the backstop monitor

// The watchdog's own monitor is told apart by its notes, which start with this
// (Paperclip stores a monitor's externalRef as "[redacted]", so the notes are also
// where the run is named), and by who scheduled it: a board key's monitor is
// scheduledBy "board".
export const BACKSTOP_MARK = "Paperclip Helper CI backstop";
export const isBackstop = (monitor) =>
  String(monitor?.notes ?? "").startsWith(BACKSTOP_MARK) && (monitor.scheduledBy == null || monitor.scheduledBy === "board");

// Paperclip's limits on a monitor: maxAttempts 1–100, notes up to 500 characters.
const MAX_MONITOR_ATTEMPTS = 100;
// Past nextCheckAt, a monitor whose timeoutAt has also passed is cleared instead of
// fired; the scheduler looks every 30 seconds, so this leaves it ample time to fire.
const BACKSTOP_TIMEOUT_MARGIN_MS = 30 * 60_000;

export function backstopNotes(run, { replaced = false } = {}) {
  const ref = run.html_url ?? `run ${run.id}`;
  return (
    `${BACKSTOP_MARK} for CI run ${ref}. It wakes the assignee once, at this check, only if the Helper misses the run finishing; ` +
    `the Helper reports the run when it finishes, and clears this monitor once the assignee's run for that report has started.${replaced ? " It replaced the assignee's own monitor polling this run." : ""}`
  ).slice(0, 500);
}

// The monitor the watchdog schedules for a run (PATCH /api/issues/:id
// executionPolicy.monitor). One check: Paperclip strips a monitor from the policy
// when it fires. Its attempt count is the issue's, kept across every monitor ever
// scheduled on it, and a monitor whose maxAttempts that count already reaches is
// refused ("Monitor bounds are already exhausted"): maxAttempts is one more than the
// issue has used, or none past Paperclip's cap of 100 (the timeout still bounds it).
export function backstopMonitor({ run, now, backstopMs, attemptCount = 0, replaced = false }) {
  const next = now + backstopMs;
  const used = Math.max(0, Number(attemptCount) || 0);
  return {
    kind: "external_service",
    serviceName: "github",
    externalRef: run.html_url ?? String(run.id),
    nextCheckAt: new Date(next).toISOString(),
    timeoutAt: new Date(next + BACKSTOP_TIMEOUT_MARGIN_MS).toISOString(),
    ...(used + 1 <= MAX_MONITOR_ATTEMPTS ? { maxAttempts: used + 1 } : {}),
    recoveryPolicy: "wake_owner",
    notes: backstopNotes(run, { replaced }),
  };
}

// The restore guard. A restore of normal execution (restoreEscalation, checkReportLoop)
// moves the issue out of blocked with a comment that wakes its agent. Paperclip's recovery
// looks at the issue as soon as its status changes, before the comment's wake is queued.
// When the agent's last run was a disposition repair whose attempts are spent, it finds no
// live path and blocks the issue again within the same second (2026.1117.0 counts the
// attempts of a legacy run's repair on that run, its "episode", not on the issue state, so
// a status change doesn't reset them). A scheduled monitor is a wait Paperclip's recovery
// leaves alone, so the restore carries one in the same PATCH, to in progress (Paperclip
// keeps no monitor in todo). One check, an hour out: if the agent's run hasn't started by
// then (it waits for a slot), Paperclip wakes it once more. Cleared once that run has
// started (settleGuards), so its own end is judged as any run's.
export const RESTORE_GUARD_MARK = "Paperclip Helper restore guard";
export const RESTORE_GUARD_MS = 60 * 60_000;
export const isRestoreGuard = (monitor) =>
  String(monitor?.notes ?? "").startsWith(RESTORE_GUARD_MARK) && (monitor.scheduledBy == null || monitor.scheduledBy === "board");

export function restoreGuardMonitor({ now, attemptCount = 0, ms = RESTORE_GUARD_MS }) {
  const next = now + ms;
  const used = Math.max(0, Number(attemptCount) || 0);
  return {
    nextCheckAt: new Date(next).toISOString(),
    timeoutAt: new Date(next + BACKSTOP_TIMEOUT_MARGIN_MS).toISOString(),
    ...(used + 1 <= MAX_MONITOR_ATTEMPTS ? { maxAttempts: used + 1 } : {}),
    recoveryPolicy: "wake_owner",
    notes:
      `${RESTORE_GUARD_MARK}: the watchdog restored normal execution and woke the assignee. This keeps Paperclip's recovery ` +
      "from blocking the issue again before that run starts, and the Helper clears it once the run has started.",
  };
}

// The attempts the issue's monitors have used, as Paperclip counts them.
export const monitorAttempts = (issue) =>
  Math.max(Number(issue?.monitorAttemptCount) || 0, Number(issue?.executionState?.monitor?.attemptCount) || 0);

// Does the monitor watch this run and nothing else? Every run its notes name is it.
export function watchesOnly(monitor, run) {
  const refs = runRefs(monitor?.notes);
  return refs.length > 0 && refs.every((r) => String(r.id) === String(run.id));
}

// An agent's own monitor on the run it waits on: its notes name that run and no
// other, or name no run at all on a GitHub service ("github", "GitHub Actions", "CI")
// while the agent's comment names the run.
const CI_SERVICE = /git\s*hub|actions|\bci\b/i;
export function agentCiMonitor(monitor, run) {
  if (!monitor || isBackstop(monitor)) return false;
  if (watchesOnly(monitor, run)) return true;
  return runRefs(monitor.notes).length === 0 && CI_SERVICE.test(String(monitor.serviceName ?? ""));
}

// It polls: its next check comes sooner than half the backstop would. Each check is
// a full run that finds the CI still going. One set as far out as the backstop is
// the agent's own backstop, and is left to stand for the watchdog's.
export const polls = (monitor, now, backstopMs) => ts(monitor?.nextCheckAt) - now < backstopMs / 2;

const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
export const failedJobs = (jobs) => (Array.isArray(jobs) ? jobs : []).filter((j) => FAILED.has(j?.conclusion));

// Only the flaky jobs failed, so a re-run may pass: every failed job's name
// matches the pattern, and there is at least one.
export function onlyFlaky(jobs, pattern) {
  const failed = failedJobs(jobs);
  return Boolean(pattern) && failed.length > 0 && failed.every((j) => pattern.test(String(j.name ?? "")));
}

// What the comment says about the run. Plain text plus the run's own link (an
// Actions URL, which Paperclip doesn't take for a pull request).
// `gate` is its second gate's verdict, when it has one (second-gate.mjs), and `jobs` are then
// the second run's: the first has no failed job, so its link doesn't help. `replaced`: the id
// of the older run on the same commit that the agent named.
export function ciMessage({ run, jobs, reruns = 0, gate = null, replaced = null }) {
  const name = run.name ?? run.display_title ?? "CI";
  const attempt = Number(run.run_attempt ?? 1);
  const label = `${name} run ${run.id}${attempt > 1 ? ` (attempt ${attempt})` : ""}`;
  const where = [run.head_branch ? `\`${run.head_branch}\`` : null, run.head_sha ? `\`${String(run.head_sha).slice(0, 9)}\`` : null]
    .filter(Boolean)
    .join(" at ");
  const conclusion = verdictOf({ run, gate }) ?? "finished";
  const noVerdict = UNINFORMATIVE.has(conclusion);
  const when = (at) => new Date(at).toISOString().replace(/\.\d+Z$/, "Z");
  const red = gate?.state === "failure";
  const cancelled = conclusion === "cancelled";
  const verdict = red
    ? `passed, but its second gate, \`${gate.context}\`, ${gate.missing ? "counts as" : `finished ${when(gate.at)} with`} **${gate.reported}**${gateReason(gate) ? `: ${gateReason(gate)}` : ""}. ${gate.url ?? ""}`
    : `finished ${when(finishedAtOf({ run, gate }))} with **${conclusion}**${gate ? `, and so did its second gate, \`${gate.context}\`` : ""}. ${run.html_url ?? ""}`;
  const lines = [
    `the CI run you were waiting on ${cancelled ? "was cancelled without a verdict" : "has finished"}, and you haven't run on this issue since: ${label}${where ? ` on ${where}` : ""} ${verdict}`.trim(),
  ];
  if (replaced != null) lines.push("", `It replaced run ${replaced}, the one you named, on the same commit.`);
  const failed = failedJobs(jobs);
  if (failed.length) {
    const names = failed.slice(0, 10).map((j) => `\`${j.name}\``).join(", ");
    lines.push("", `Failed jobs: ${names}${failed.length > 10 ? `, and ${failed.length - 10} more` : ""}.`);
  }
  if (reruns) lines.push("", `The watchdog re-ran its failed jobs ${reruns === 1 ? "once" : `${reruns} times`} first, as jobs known to be flaky.`);
  lines.push(
    "",
    conclusion === "success"
      ? "Please continue from where you were waiting on it (resubmit, or carry on with the next step)."
      : noVerdict
        ? `It gave no verdict on the change${cancelled ? " (GitHub cancels a job that has queued for 24 hours, for one)" : ""}. If you still need one, start it again (or a new run), and say which run you wait on; otherwise continue.`
        : gate?.missing
          ? "The change has no verdict from its slow part, and none is coming for this run. Please look at that run, and get one (a new push starts both), or say why it isn't yours."
          : "Please look at the failed jobs and continue: fix what your change broke, or say why it isn't yours.",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------- runner problems

// A job that failed setting up its runner, before checkout: GitHub's own "Set up
// runner" or "Set up job" step failed (a self-hosted runner's job-started hook that
// quarantines the machine, say, or a runner that can't start the job), so none of
// the PR's code ran. Every failed job of the run must look like that, on a known runner.
const SETUP_STEP = /^set up (runner|job)$/i;
export function failedBeforeCheckout(job) {
  const steps = Array.isArray(job?.steps) ? job.steps : [];
  const failed = steps.find((st) => FAILED.has(st?.conclusion));
  if (!failed || !SETUP_STEP.test(String(failed.name ?? "").trim()) || !job.runner_name) return false;
  return !steps.some((st) => /checkout/i.test(String(st?.name ?? "")) && st.conclusion === "success");
}

// The runner a run's failed jobs all failed to set up on, or null.
export function setupFailureRunner(jobs) {
  const failed = failedJobs(jobs);
  if (!failed.length || !failed.every(failedBeforeCheckout)) return null;
  const runners = new Set(failed.map((j) => j.runner_name));
  return runners.size === 1 ? failed[0].runner_name : null;
}

// What the agent is told instead of the usual report: the run never reached its code.
export function runnerProblemMessage({ run, runner }) {
  const name = run.name ?? run.display_title ?? "CI";
  const attempt = Number(run.run_attempt ?? 1);
  const label = `${name} run ${run.id}${attempt > 1 ? ` (attempt ${attempt})` : ""}`;
  return [
    `the CI run you were waiting on failed before checkout, on runner \`${runner}\`: ${label} failed in GitHub's "Set up runner" step, ` +
      `so none of your change ran. ${run.html_url ?? ""}`.trim(),
    "",
    "Not your PR: other pull requests' jobs on that runner fail the same way, and the board has been told. " +
      "Don't change your code for it. Once the runner works again, start the run again (or push), and say which run you wait on.",
  ].join("\n");
}

// ---------------------------------------------------------------- the check (watchdog.mjs runs it each tick)

// Issues the CI-run check reads: an agent that waits on CI leaves its issue in
// any of these. Only those touched in the last few days: an older wait is stale.
const CI_STATUSES = "todo,in_progress,in_review,blocked";
// The statuses Paperclip's disposition guard looks at: an issue in one, owned by an agent,
// with no live path when a run ends (or loses its last one) gets a disposition repair.
const GUARDED = new Set(["todo", "in_progress"]);
// How long a run a held issue waits on, seen still going, isn't asked about again.
const HELD_RUN_TTL_MS = 60_000;
const CI_LOOKBACK_MS = 3 * 24 * 60 * 60_000;
const GOING_NOTED_EVERY_MS = 60 * 60_000;
const DEFAULT_BRANCH_TTL_MS = 60 * 60_000; // a renamed default branch is picked up within the hour
const CONCURRENCY = 4;
// Runner problems: other PRs' runs that failed the same way, looked for in the
// repository's failed runs of the last day (newest first, a page), jobs read for a few.
const RUNNER_LOOKBACK_MS = 24 * 60 * 60_000;
const RUNNER_RUNS_READ = 12;
const RUNNER_NOTE_EVERY_MS = 24 * 60 * 60_000;
// How often a backstop for one run on one issue may be replaced, cleared or refused: an agent
// that keeps replacing the watchdog's monitor (or Paperclip that keeps refusing it) is left
// alone after that. One moved out, or that came due while the run was still going, isn't
// counted. (raiseFromTodo: the moves out of todo for one run, counted the same way.)
const BACKSTOPS_PER_RUN = 3;
// Did the backstop in this record come due (rather than go before its time)?
const cameDue = (rec, now) => {
  const at = ts(rec?.monitor?.nextCheckAt);
  return Boolean(at) && at <= now;
};
// GitHub says the run is queued or running, or its second gate is open. Not one whose gate can't
// be read, nor one waiting for someone's approval on GitHub: those may need the agent.
const stillGoing = (found) => found?.state === "running" && found.gate?.state !== "unread" && found.run.status !== "waiting";
// The wake reason of a run Paperclip's disposition guard started (release.mjs's REPAIR_WAKE;
// not imported, since release.mjs imports this file).
const REPAIR_WAKE = "issue_disposition_repair";

// Paperclip's escalation of a disposition repair that ran out of attempts: the issue's
// recovery action (deliberate_wait_without_target) made the board's, with wake policy
// board_escalation and reason unchanged_source_state_exhausted (escalateDispositionRepair,
// services/recovery/service.ts). An escalation for another reason (the owner can't be
// invoked, or is over budget) isn't one a status change fixes.
export const EXHAUSTED = "unchanged_source_state_exhausted";
// What the board is told to do with an issue the watchdog leaves it. A plain move to todo
// (or a change request to in progress) is blocked again at once while the agent's last run
// is a repair whose attempts are spent (see the restore guard); a review stage or another
// owner is a path Paperclip's recovery leaves alone.
const leftToBoard = (who) =>
  "Left to you: a plain move to todo is blocked again at once while the agent's last run is a disposition repair whose attempts are spent. " +
  `Move it to in review if its work is done, or reassign it, with a comment; or, once you've looked, \`pch recover ${who} --apply\` restores Paperclip's escalation as the board ` +
  "(its Decisions page offers no action for it), and Paperclip starts the agent's run.";
export function dispositionEscalation(action) {
  if (!action || action.ownerType !== "board" || action.kind !== "deliberate_wait_without_target") return false;
  if (action.wakePolicy?.type !== "board_escalation") return false;
  return (action.wakePolicy?.reason ?? action.evidence?.terminalReason ?? action.resolutionNote ?? null) === EXHAUSTED;
}

// Check 11. From the watchdog: its records (keys from `record`), the GitHub client,
// `agentFor` (an agent by id, cached for the tick), `nudge` (its once-per-key
// comment that wakes the agent), `hasPendingWake` (a wake already on its way) and
// `startedRuns`.
// `heldScanSoon(companyId)`: a report was posted behind a hold; the hold scan (22) is
// asked to look at once, so its release delivers it now rather than a stall window on.
export function createCiRunsCheck({ ctx, records, state, stats, dryRunSeen, record, github, agentFor, nudge, hasPendingWake, startedRuns, noteToBoard, heldScanSoon = () => {} }) {
  const { api, config, log } = ctx;
  const now = () => ctx.now();
  const stallMs = config.watchdogStallSec * 1000;
  const ciScanAt = new Map(); // companyId → when the CI runs agents wait on were last looked at
  const ciTexts = new Map(); // issueId → { companyId, updatedAt, refs } (the issue's updatedAt moves with every comment)
  const ciRuns = new Map(); // "repo#id" → finished run (with jobs), for one scan: a run can be re-run at any time
  const ciRepoOf = new Map(); // bare run id → the repository it was found in
  const ciMissing = new Set(); // "repo#id" (repo "*" for a bare id) found in none of GITHUB_REPOS
  const ciDefaultBranch = new Map(); // repo → { branch, at }: its default branch as GitHub last said
  const ciRepoWarned = new Set(); // repos whose default branch GitHub didn't give, warned once until it does
  const ciSilenced = new Map(); // CI record key → { companyId, reasons }: why a finished run isn't reported, as logged
  const ciRefused = new Set(); // repos whose runs the GitHub token may not read, warned once until it can
  const runnerScans = new Map(); // "repo|runner" → { failures, at }: other PRs' setup failures, for one scan
  const backstopMs = Math.max(0, Number(config.watchdogCiBackstopMin) || 0) * 60_000; // 0: no backstop
  const backstopSeen = new Map(); // issueId → { companyId, updatedAt, assignee }: settled by the backstop pass at that point
  const heldRuns = new Map(); // "repo#id" → { found, at }: a run a held issue waits on, seen still going (heldWait)
  const secondGate = createSecondGate({ gates: config.secondGates, github, log, now });
  const rerunPattern = (() => {
    if (!config.watchdogCiRerunJobs) return null;
    try {
      return new RegExp(config.watchdogCiRerunJobs, "i");
    } catch {
      return null; // config.mjs reports it
    }
  })();



  // The run behind a reference: { state: "missing" } (not in GITHUB_REPOS, or not
  // found), { state: "unknown" } (GitHub didn't answer), { state: "running", repo,
  // run }, or { state: "finished", repo, run, jobs } with the latest attempt's jobs.
  // Read once per scan (`fresh`: read again now): a finished run can be re-run (by
  // you, or an agent) at any time. Ids not found anywhere are remembered for the process.
  // A run that passed and has a second gate is what secondGate.resolve says: "running" while
  // the gate is open, with the gate, and, when a newer run replaced it, that run's id as
  // `replaced` beside the newer run. A red gate's jobs are the second run's.
  async function lookupRun(ref, { fresh = false } = {}) {
    if (ciMissing.has(`${ref.repo ?? "*"}#${ref.id}`)) return { state: "missing" };
    const repos = ref.repo ? [ref.repo] : ciRepoOf.has(ref.id) ? [ciRepoOf.get(ref.id)] : config.repos;
    for (const repo of repos) {
      if (config.repos.length && !config.repos.includes(repo)) continue;
      const cached = fresh ? null : ciRuns.get(`${repo}#${ref.id}`);
      if (cached) return cached;
      let run;
      try {
        run = await github.workflowRun(repo, ref.id);
      } catch (err) {
        if (err.status === 404) continue;
        const refused = err.status === 401 || (err.status === 403 && !/rate limit/i.test(err.message));
        if (refused && !ciRefused.has(repo)) {
          // Without Actions: Read no run is ever reported: say so where it's seen.
          ciRefused.add(repo);
          log.warn("watchdog: GitHub refused to show a CI run; no run in this repository is reported until it does", { repo, run: ref.id, error: err.message });
        } else {
          log.debug("watchdog: couldn't read a CI run", { repo, run: ref.id, error: err.message });
        }
        return { state: "unknown" };
      }
      ciRefused.delete(repo);
      ciRepoOf.set(ref.id, repo);
      let found = { state: "running", repo, run };
      if (secondGate.due(repo, run)) {
        try {
          found = { repo, ...(await secondGate.resolve(repo, run)) };
        } catch (err) {
          log.debug("watchdog: couldn't read a CI run's second gate", { repo, run: ref.id, error: err.message });
          return { state: "unknown" };
        }
        if (found.state === "finished") found.jobs = await gatedJobs(found);
      } else if (run?.status === "completed") {
        const jobs = run.conclusion === "success" || UNINFORMATIVE.has(run.conclusion) ? [] : await github.workflowJobs(repo, ref.id).catch(() => []);
        found = { state: "finished", repo, run, jobs };
      }
      ciRuns.set(`${repo}#${ref.id}`, found);
      return found;
    }
    ciMissing.add(`${ref.repo ?? "*"}#${ref.id}`);
    return { state: "missing" };
  }

  // The jobs a finished run with a second gate is reported with: the second run's when the
  // gate is red, the run's own when a newer first run failed by itself.
  async function gatedJobs({ repo, run, gate }) {
    if (gate) return gate.state === "failure" && gate.runId ? github.workflowJobs(repo, gate.runId).catch(() => []) : [];
    return UNINFORMATIVE.has(run.conclusion) ? [] : github.workflowJobs(repo, run.id).catch(() => []);
  }

  // Every run the monitor's notes name is this one, or the older one it replaced.
  const watchesFound = (monitor, { run, replaced }) => watchesOnly(monitor, run) || (replaced != null && watchesOnly(monitor, { id: replaced }));

  // The issue waits on a run still going, either half: noted, so that a wait longer than the
  // lookback isn't forgotten (recent). Written again once an hour, so the store keeps it too.
  function noteGoing(issue, found) {
    if (!stillGoing(found)) return;
    const key = record.ciGoing(issue);
    const run = `${found.repo}#${found.run.id}`;
    const prior = records.get(key);
    if (prior?.run === run && now() - prior.at < GOING_NOTED_EVERY_MS) return;
    records.set(key, { count: 1, at: now(), run });
    state.touch();
  }

  // Touched in the last few days, or seen waiting on a run still going in them.
  const recent = (issue) => now() - Math.max(ts(issue.updatedAt), records.get(record.ciGoing(issue))?.at ?? 0) < CI_LOOKBACK_MS;

  // The repository's default branch, read from GitHub (never assumed) and kept
  // for an hour. When GitHub doesn't answer, the last answer if there is one,
  // else undefined: the caller waits for the next scan rather than guess. The
  // failure is logged once per repository until GitHub answers again.
  async function defaultBranch(repo) {
    const cached = ciDefaultBranch.get(repo);
    if (cached && now() - cached.at < DEFAULT_BRANCH_TTL_MS) return cached.branch;
    try {
      const branch = (await github.repository(repo))?.default_branch ?? null;
      ciDefaultBranch.set(repo, { branch, at: now() });
      ciRepoWarned.delete(repo);
      return branch;
    } catch (err) {
      if (!ciRepoWarned.has(repo)) {
        ciRepoWarned.add(repo);
        log.warn(
          cached
            ? "watchdog: couldn't read a repository's default branch; using the one read earlier"
            : "watchdog: couldn't read a repository's default branch; runs dispatched there wait until GitHub answers",
          { repo, error: err.message, ...(cached ? { defaultBranch: cached.branch } : {}) },
        );
      }
      return cached ? cached.branch : undefined;
    }
  }

  // Has the run's branch moved on since? Its PR's head, or else the branch's.
  // null when GitHub can't tell (a fork's branch, a deleted branch).
  async function headMoved(repo, run) {
    const prNumber = run.pull_requests?.[0]?.number;
    if (prNumber) {
      const pr = await github.pull(repo, prNumber).catch(() => null);
      if (!pr) return null;
      return pr.state !== "open" || Boolean(pr.head?.sha && pr.head.sha !== run.head_sha);
    }
    if (!run.head_branch) return null;
    const branch = await github.branch(repo, run.head_branch).catch(() => null);
    const sha = branch?.commit?.sha;
    return sha ? sha !== run.head_sha : null;
  }

  // Does the finished run say nothing about the change, with nothing to tell the agent? Skipped,
  // waiting on approval, or cancelled because something newer replaced it: a push, or a newer run
  // of the same workflow. One cancelled with nothing newer (its time in the queue ran out, say)
  // is the end of the wait, and is told. While GitHub can't say which, it isn't.
  async function saysNothing({ repo, run }) {
    if (!UNINFORMATIVE.has(run.conclusion)) return false;
    if (run.conclusion !== "cancelled" || (await headMoved(repo, run)) !== false) return true;
    const q = new URLSearchParams({ branch: run.head_branch ?? "", per_page: "50", ...(run.event ? { event: run.event } : {}) });
    const data = await github.request("GET", `/repos/${repo}/actions/runs?${q}`).catch(() => null);
    if (!Array.isArray(data?.workflow_runs)) return true;
    const workflow = (r) => r.workflow_id ?? r.path ?? r.name;
    return data.workflow_runs.some((r) => Number(r.id) > Number(run.id) && workflow(r) === workflow(run));
  }

  // Re-runs the run's failed jobs when they are all known flaky, the run is still
  // its PR's head, and it hasn't used its re-runs. Never a run with a second gate, whichever
  // half failed: the second workflow may refuse a second attempt. True when it did.
  async function rerunFlaky({ repo, run, jobs }, issue) {
    if (secondGate.has(repo, run)) return false;
    if (!rerunPattern || run.conclusion === "success" || !onlyFlaky(jobs, rerunPattern)) return false;
    const key = record.ciRerun(repo, run);
    const prior = records.get(key);
    if ((prior?.count ?? 0) >= config.watchdogCiRerunMax || records.has(record.ciRerunFail(repo, run))) return false;
    // A newer push runs CI by itself; re-running an old head proves nothing.
    if ((await headMoved(repo, run)) !== false) return false;
    const extra = { issue: issue.identifier ?? issue.id, repo, run: run.id, attempt: run.run_attempt ?? 1, jobs: failedJobs(jobs).map((j) => j.name) };
    if (config.dryRun) {
      log("watchdog: would re-run a CI run's flaky jobs (dry run)", extra);
      return false;
    }
    try {
      await github.rerunFailedJobs(repo, run.id);
    } catch (err) {
      records.set(record.ciRerunFail(repo, run), { count: 1, at: now() });
      state.touch();
      log.warn("watchdog: GitHub refused to re-run a CI run's failed jobs; reporting it instead", { ...extra, error: err.message });
      return false;
    }
    records.set(key, { count: (prior?.count ?? 0) + 1, at: now() });
    state.touch();
    stats.ciReruns += 1;
    log("watchdog: re-ran a CI run's flaky failed jobs", { ...extra, rerun: (prior?.count ?? 0) + 1 });
    return true;
  }

  // The repository's runs that failed setting up on this runner in the last day,
  // other than `run`'s own branch: [{ run, pr, at }]. Read once per scan and runner.
  async function setupFailuresOn(repo, runner, run) {
    const key = `${repo}|${runner}`;
    let scan = runnerScans.get(key);
    if (!scan) {
      const since = new Date(now() - RUNNER_LOOKBACK_MS).toISOString().replace(/\.\d+Z$/, "Z");
      const q = new URLSearchParams({ status: "failure", created: `>=${since}`, per_page: "50" });
      const data = await github.request("GET", `/repos/${repo}/actions/runs?${q}`).catch(() => null);
      const rows = (Array.isArray(data?.workflow_runs) ? data.workflow_runs : []).filter((r) => r.conclusion === "failure").slice(0, RUNNER_RUNS_READ);
      const failures = [];
      for (const r of rows) {
        const jobs = (ciRuns.get(`${repo}#${r.id}`)?.jobs) ?? (await github.workflowJobs(repo, r.id).catch(() => []));
        if (setupFailureRunner(jobs) !== runner) continue;
        failures.push({ run: r, jobs, pr: r.pull_requests?.[0]?.number ?? null, branch: r.head_branch ?? null, at: ts(r.created_at ?? r.run_started_at ?? r.updated_at) });
      }
      scan = { failures };
      runnerScans.set(key, scan);
    }
    return scan.failures.filter((f) => String(f.run.id) !== String(run.id) && (f.branch ?? f.pr) !== (run.head_branch ?? run.pull_requests?.[0]?.number));
  }

  // The first failure annotation of the jobs, if GitHub shows it ("Checks: Read").
  async function firstAnnotation(repo, jobs) {
    for (const job of failedJobs(jobs)) {
      const notes = await github.request("GET", `/repos/${repo}/check-runs/${job.id}/annotations?per_page=50`).catch(() => null);
      const failure = (Array.isArray(notes) ? notes : []).find((a) => a.annotation_level === "failure");
      if (failure?.message) return String(failure.message).split("\n")[0].slice(0, 300);
    }
    return null;
  }

  // A run that failed before checkout on a runner other PRs' jobs fail on too:
  // { runner } when it is, after telling the board once (a day) per runner; null otherwise.
  async function runnerProblem(found, companyId) {
    const { repo, run, jobs } = found;
    if (run.conclusion !== "failure") return null;
    const runner = setupFailureRunner(jobs);
    if (!runner) return null;
    const others = await setupFailuresOn(repo, runner, run);
    if (!others.length) return null; // one PR alone: reported as usual
    const key = `runner:${repo}:${runner}`;
    const prior = records.get(key);
    if ((!prior || now() - prior.at >= RUNNER_NOTE_EVERY_MS) && !dryRunSeen.has(key)) {
      // Claimed before anything else is awaited: issues are checked a few at a time.
      if (config.dryRun) dryRunSeen.add(key);
      else {
        records.set(key, { count: 1, at: now() });
        state.touch();
      }
      const all = [{ run, jobs, pr: run.pull_requests?.[0]?.number ?? null, branch: run.head_branch ?? null, at: ts(run.created_at ?? run.updated_at) }, ...others];
      const first = all.reduce((a, b) => (b.at && (!a.at || b.at < a.at) ? b : a));
      const prs = [...new Set(all.map((f) => (f.pr ? `PR #${f.pr}` : f.branch ? `\`${f.branch}\`` : null)).filter(Boolean))];
      const annotation = (await firstAnnotation(repo, first.jobs)) ?? (await firstAnnotation(repo, jobs));
      const when = first.at ? new Date(first.at).toISOString().slice(0, 16).replace("T", " ") + "Z" : "today";
      const text =
        `Runner \`${runner}\` (${repo}) fails jobs in "Set up runner", before checkout: ${all.length} runs on ${prs.length} pull requests have failed that way ` +
        `since ${when} (${prs.slice(0, 5).join(", ")}${prs.length > 5 ? ", …" : ""}). First error: ${annotation ?? "no annotation GitHub shows"}. ` +
        "That's the runner (its job-started hook, or the machine), not the PRs: the agents are told so, and nothing is re-run.";
      if (!config.dryRun) records.set(key, { count: 1, at: now(), since: first.at || null });
      stats.runnerProblems = (stats.runnerProblems ?? 0) + 1;
      await noteToBoard(companyId, text, { runner, repo, runs: all.length });
    }
    return { runner };
  }

  async function checkCiRuns(companyId, agents) {
    if (!github) return;
    await checkBackstops(companyId, agents);
    const last = ciScanAt.get(companyId);
    if (last && now() - last < stallMs) return;
    ciScanAt.set(companyId, now());
    await checkReportLoops(companyId, agents).catch((err) => log.warn("watchdog: the CI report recovery-loop check failed", { error: err.message }));
    ciRuns.clear();
    runnerScans.clear();
    // Every agent's issue quiet for the stall window. Not only those with no execution
    // or checkout run recorded: Paperclip can leave either set to a run that never
    // started (a queued run cancelled at dispatch), and an issue skipped for that would
    // never be looked at, without a word. Runs actually going are checked below.
    const issues = (await listIssues(api, companyId, CI_STATUSES)).filter((i) => i.assigneeAgentId && now() - ts(i.updatedAt) >= stallMs && recent(i));
    const live = new Set(issues.map((i) => i.id));
    // Forget this company's issues that are no longer looked at (keys are per issue).
    for (const [id, c] of ciTexts) if (c.companyId === companyId && !live.has(id)) ciTexts.delete(id);
    for (const [k, v] of ciSilenced) if (v.companyId === companyId && !live.has(k.split(":")[1])) ciSilenced.delete(k);
    await mapLimit(issues, CONCURRENCY, async (issue) => {
      try {
        await checkCiIssue(issue, agents, companyId);
      } catch (err) {
        log.warn("watchdog: CI run check failed", { issue: issue.identifier ?? issue.id, error: err.message });
      }
    });
  }

  async function checkCiIssue(issue, agents, companyId) {
    const assignee = issue.assigneeAgentId;
    let cached = ciTexts.get(issue.id);
    let full = null;
    if (!cached || cached.updatedAt !== issue.updatedAt || cached.assignee !== assignee) {
      // The agent's latest comment, and its monitor's notes: what it said it waits on.
      const comments = await api.request("GET", `/api/issues/${issue.id}/comments?order=desc&limit=10`).catch(() => null);
      if (!Array.isArray(comments)) return;
      full = await api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
      const said = waitingOn(comments, assignee, full?.executionState?.monitor);
      const mine = comments.filter((c) => c?.authorAgentId === assignee).map((c) => ({ at: ts(c.createdAt), body: c.body ?? "" }));
      // The backstop's notes name the run it was moved to; with a second gate that can be one
      // that replaced the run the agent named, and the agent's own word is looked up instead.
      const own = isBackstop(full?.executionState?.monitor) ? runRefs(waitingOn(comments, assignee, null).text) : [];
      const gated = own.length > 0 && config.secondGates.length > 0 && (!own[0].repo || secondGate.covers(own[0].repo));
      cached = { companyId, updatedAt: issue.updatedAt, assignee, refs: gated ? own : runRefs(said.text), mine };
      ciTexts.set(issue.id, cached);
    }
    if (!cached.refs.length) return;
    // Newest run first: the one the agent waits on. While it runs, the older ones don't matter.
    let found = null;
    for (const ref of cached.refs) {
      const r = await lookupRun(ref);
      if (r.state === "missing") continue;
      if (r.state !== "finished") return noteGoing(issue, r);
      found = r;
      break;
    }
    if (!found) return;
    const { run, gate, replaced: older = null } = found;
    const conclusion = verdictOf(found);
    const key = record.ciRun(issue, run, gate);
    if ((records.get(key)?.count ?? 0) > 0 || dryRunSeen.has(key)) return; // reported (a paused task leaves a count of 0)
    // Why a finished run isn't reported (yet), at debug level, once per run attempt
    // and reason: LOG_LEVEL=debug shows why an agent wasn't told. Unless the agent has
    // seen the run (or can't be woken), the watchdog's backstop on the issue is also
    // brought forward to a stall window from now (pullBackstop): if the report never
    // comes, the backstop wakes the agent in minutes rather than hours.
    const silent = async (reason, extra = {}, { pull = true } = {}) => {
      const seen = ciSilenced.get(key) ?? { companyId, reasons: new Set() };
      ciSilenced.set(key, seen);
      if (!seen.reasons.has(reason)) {
        seen.reasons.add(reason);
        log.debug("watchdog: a finished CI run an agent waits on isn't reported", {
          issue: issue.identifier ?? issue.id, repo: found.repo, run: run.id, attempt: run.run_attempt ?? 1, reason, ...extra,
        });
      }
      if (pull) await pullBackstop(issue, found, reason).catch((err) => log.warn("watchdog: couldn't bring the CI backstop forward", { issue: issue.identifier ?? issue.id, error: err.message }));
    };
    const agent = await agentFor(assignee, agents).catch(() => null);
    if (!agent) return silent("the assignee couldn't be read", {}, { pull: false });
    if (asleep(agent)) return silent(`the agent is ${agent.status}`, {}, { pull: false });
    // A run dispatched on the default branch is a verdict the agent asked for: it
    // is reported on any conclusion, never re-run, and still counts once the
    // branch has moved on. Only dispatched runs ask GitHub for the default branch;
    // while GitHub doesn't say, such a run waits for the next scan, never re-run.
    let dispatchedOnDefault = false;
    if (run.event === "workflow_dispatch" && run.head_branch) {
      const branch = await defaultBranch(found.repo);
      if (branch === undefined) return silent("the repository's default branch is unknown");
      dispatchedOnDefault = run.head_branch === branch;
    }
    // Cancelled by a newer push, skipped, waiting on approval.
    if (!dispatchedOnDefault && (await saysNothing(found))) return silent(`its conclusion, ${run.conclusion}, says nothing about the change`);
    // With a second gate, when the later of the two halves finished: what the agent did before
    // that, it did without the verdict, though the other half was long done.
    const finishedAt = finishedAtOf(found);
    full ??= await api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
    if (!full) return;
    if (full.assigneeAgentId !== assignee) return silent("the issue changed hands", {}, { pull: false });
    const monitor = full.executionState?.monitor;
    const monitorDue = monitorPending(monitor, now());
    // The watchdog's own backstop, or a monitor that watches this very run and nothing
    // else, is the agent's wait: it is cleared with the report, so nothing else will
    // notice the run finished. Report it now.
    const heldByMonitor = monitorDue && (isBackstop(monitor) || watchesFound(monitor, found));
    // Otherwise give the agent's own monitor, or the agent, the stall window to notice. A
    // cancelled run gets it too: a new run may be about to replace it.
    const cancelled = run.conclusion === "cancelled";
    if (!finishedAt || ((!heldByMonitor || cancelled) && now() - finishedAt < stallMs)) return silent("finished less than the stall window ago", {}, { pull: false });
    const runs = await api.request("GET", `/api/issues/${issue.id}/runs`).catch(() => null);
    if (!Array.isArray(runs)) return;
    const active = runs.filter(activeOn(issue.id));
    // The agent's own run going will see the result; another agent's queued run (often
    // cancelled at dispatch moments later) doesn't, so the backstop is brought forward.
    if (active.length) return silent("a run on the issue is in progress", {}, { pull: !active.some((r) => r.agentId === assignee) });
    // Paperclip can leave the issue's execution or checkout run set to a run that never
    // started. Checked anyway: said once, at debug level.
    for (const field of ["executionRunId", "checkoutRunId"]) {
      if (!full[field]) continue;
      const k = `${key}:${field}`;
      if (ciSilenced.get(k)?.reasons.has(full[field])) continue;
      ciSilenced.set(k, { companyId, reasons: new Set([full[field]]) });
      log.debug("watchdog: the issue's recorded run isn't going; its CI run is checked anyway", {
        issue: issue.identifier ?? issue.id, field, runId: full[field], status: runs.find((r) => (r.runId ?? r.id) === full[field])?.status ?? null, run: run.id,
      });
    }
    // Has the agent seen the result? It has when it ran on the issue after the run
    // finished, or wrote after it finished (it watched the run within its own run),
    // unless all it said since still waits on this run (stillWaitsOn): a recovery run
    // that says "still waiting on run X" never read CI.
    const since = startedRuns(runs).filter((r) => r.agentId === assignee && ts(r.startedAt ?? r.createdAt) >= finishedAt).map((r) => ts(r.startedAt ?? r.createdAt));
    const saw = sawRun(cached.mine, { id: run.id, replaced: older }, finishedAt, since.length ? Math.max(...since) : null);
    if (saw === "ran") return silent("the agent has run on the issue since it finished", {}, { pull: false });
    // A comment after a run was cancelled needn't mean it saw that: the backstop is brought forward.
    if (saw === "commented") return silent("the agent commented after it finished", {}, { pull: cancelled });
    // A monitor still due that watches this very run would only wake the agent again
    // to find it finished: report now, and clear the monitor in the same step. One
    // that watches something else is left to fire. (Paperclip redacts a monitor's
    // externalRef, so only its notes can name the run.) The watchdog's own backstop
    // for an earlier run is stale once the agent waits on this one: cleared too.
    if (monitorDue && !heldByMonitor) return silent("the agent's Paperclip monitor will still fire", { nextCheckAt: monitor.nextCheckAt });
    // A monitor Paperclip shows without the policy that holds it can't be cleared: leave it to fire.
    if (monitorDue && !full.executionPolicy?.monitor) return silent("the agent's monitor can't be cleared");
    // A wake still waiting gets the stall window to start a run. One older than
    // that may never be delivered (a monitor's own wake can sit deferred for
    // hours), and the comment's wake joins any that is: report anyway.
    if (await hasPendingWake(full, runs, agents, { freshWithin: stallMs })) return silent("a wake for the agent is waiting to start");
    // Failed setting up a runner other PRs' jobs fail on too: not the agent's to fix, and not re-run.
    const runnerIssue = await runnerProblem(found, companyId);
    if (runnerIssue) {
      const posted = await nudge(full, key, agent, runnerProblemMessage({ run, runner: runnerIssue.runner }), {
        reason: "CI run failed on its runner", repo: found.repo, run: run.id, runner: runnerIssue.runner,
      }, { loopExempt: true });
      if (posted) {
        stats.ciReports += 1;
        if (full.executionBlocker) heldScanSoon(companyId);
      }
      return;
    }
    if (!dispatchedOnDefault && (await rerunFlaky(found, issue))) return;
    // Pushed since: that push's own run is what counts now.
    if (!dispatchedOnDefault && (await headMoved(found.repo, run)) === true) return silent("its branch or pull request has moved on");
    const reruns = records.get(record.ciRerun(found.repo, run))?.count ?? 0;
    // The monitor that watches this run: on a held issue, or one in neither todo nor in
    // progress, it is cleared in the same step as the report (Paperclip's disposition
    // guard looks at neither; a hold's release wakes the agent). On an issue in todo or in
    // progress it is left standing until the agent's run
    // for the report has started (settleReports): cleared with the report, the issue would
    // have no live path while the report's wake is queued, Paperclip would take its previous
    // run's ending up again as one without a disposition, and the wake would start as that
    // run's disposition repair (an episode that already counts one attempt) rather than an
    // ordinary run.
    // The policy is replaced whole: read it again now, so nothing changed meanwhile is overwritten.
    let clearMonitor;
    let cleared = null; // the monitor cleared with the report (a held issue)
    let kept = null; // the monitor left standing until the agent's run starts
    if (monitorDue) {
      const fresh = await api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
      const freshMonitor = fresh?.executionState?.monitor;
      const freshHeld = isBackstop(freshMonitor) || watchesFound(freshMonitor, found);
      if (!fresh || (monitorPending(freshMonitor, now()) && (!freshHeld || !fresh.executionPolicy?.monitor))) {
        return silent("the agent's monitor changed while the report was prepared");
      }
      if (monitorPending(freshMonitor, now())) {
        if (fresh.executionBlocker || !GUARDED.has(fresh.status)) {
          clearMonitor = withoutMonitor(fresh.executionPolicy);
          cleared = freshMonitor;
        } else kept = freshMonitor;
      }
    }
    const backstopKey = record.ciBackstop(issue);
    const replaced = Boolean(records.get(backstopKey)?.replaced);
    const posted = await nudge(
      full,
      key,
      agent,
      ciMessage({ run, jobs: found.jobs, reruns, gate, replaced: older }) + (kept ? keptNote(kept, replaced) : ""),
      {
        reason: "CI run finished", repo: found.repo, run: run.id, conclusion, ...(gate ? { gate: gate.context } : {}),
        ...(cleared && isBackstop(cleared) ? { backstopCleared: true } : {}), ...(kept ? { monitorKept: isBackstop(kept) ? "backstop" : "agent's" } : {}),
      },
      { loopExempt: true, ...(clearMonitor !== undefined ? { patch: { executionPolicy: clearMonitor }, patchNote: clearedNote(cleared, replaced) } : {}) },
    );
    if (posted) {
      stats.ciReports += 1;
      reported(key, issue, companyId, found);
      if (cleared && isBackstop(cleared) && records.has(backstopKey)) {
        records.delete(backstopKey);
        state.touch();
      }
      if (kept) {
        records.set(record.ciClear(issue), {
          count: 1, at: now(), companyId, identifier: issue.identifier ?? null, agentId: assignee, run: `${found.repo}#${run.id}`,
          notes: kept.notes ?? null, backstop: isBackstop(kept),
        });
        state.touch();
      }
      // Posted behind a hold (saved there): the hold's release delivers it.
      if (full.executionBlocker) heldScanSoon(companyId);
    }
  }

  // What a report's record keeps beyond its count, for the recovery-loop check
  // (checkReportLoops): whose report it was, and the run and its conclusion.
  function reported(key, issue, companyId, found) {
    const r = records.get(key);
    if (!r) return;
    const { gate } = found;
    records.set(key, {
      ...r, companyId, agentId: issue.assigneeAgentId, repo: found.repo, run: String(found.run.id), conclusion: verdictOf(found),
      ...(gate ? { gate: { context: gate.context, url: gate.url ?? null } } : {}),
    });
    state.touch();
  }

  // The watchdog's backstop is a safety net: it fires only if the report never comes.
  // Scheduled hours out (a run can wait that long for its runner), it costs hours when
  // the report is missed. So once the run it watches has finished and the report is
  // held back for any reason but the agent having seen it, the backstop is brought
  // forward to a stall window from now. If the report still doesn't come, the backstop
  // wakes the agent then; if it does, it clears the backstop as usual. An agent waiting
  // on a slow queue is left alone: the run has to have finished. Only the Helper's own
  // backstop for this very run, on an issue in progress and not held (7 and 22 release
  // a held one with the report), and only when that brings it closer.
  async function pullBackstop(issue, found, reason) {
    if (!backstopMs) return;
    const { run } = found;
    const read = async () => api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
    const fits = (f) => {
      const m = f?.executionState?.monitor;
      return Boolean(
        f && f.status === "in_progress" && f.assigneeAgentId === issue.assigneeAgentId && !f.assigneeUserId && !f.executionBlocker &&
          f.executionPolicy?.monitor && monitorPending(m, now()) && isBackstop(m) && watchesFound(m, found),
      );
    };
    const full = await read();
    if (!fits(full)) return;
    const monitor = full.executionState.monitor;
    const target = now() + stallMs;
    if (ts(monitor.nextCheckAt) <= target + 60_000) return; // due within the stall window already
    const key = record.ciBackstop(issue);
    const mine = records.get(key);
    const extra = { issue: issue.identifier ?? issue.id, repo: found.repo, run: run.id, reason, was: monitor.nextCheckAt };
    if (config.dryRun) {
      const seenKey = `${key}:pull:${run.id}`;
      if (!dryRunSeen.has(seenKey)) {
        dryRunSeen.add(seenKey);
        log("watchdog: would bring the CI backstop forward (dry run)", extra);
      }
      return;
    }
    // The policy is replaced whole: read it again now, so nothing changed meanwhile is overwritten.
    const fresh = await read();
    if (!fits(fresh) || !sameMonitor(fresh.executionState.monitor, monitor)) return; // next scan
    const replaced = Boolean(mine?.replaced);
    const next = { ...backstopMonitor({ run, now: now(), backstopMs: stallMs, attemptCount: monitorAttempts(fresh), replaced }), notes: monitor.notes };
    try {
      await api.request("PATCH", `/api/issues/${issue.id}`, { executionPolicy: { ...fresh.executionPolicy, monitor: next } });
    } catch (err) {
      if (pausedRefusal(err)) return log.debug("watchdog: the issue is paused; CI backstop left as it was", extra);
      log.warn("watchdog: Paperclip refused to bring the CI backstop forward", { ...extra, error: err.message });
      return;
    }
    records.set(key, { ...(mine ?? { count: 1, run: `${found.repo}#${run.id}`, agentId: issue.assigneeAgentId, replaced }), at: now(), monitor: next, pulled: true });
    state.touch();
    stats.ciBackstopsPulled = (stats.ciBackstopsPulled ?? 0) + 1;
    log("watchdog: brought the CI backstop forward: the run it watches finished and isn't reported", { ...extra, nextCheckAt: next.nextCheckAt });
  }

  // ---------------------------------------------------------------- a held issue waiting on CI

  // The CI run a held issue's agent waits on under the watchdog's backstop, for 7 and 22
  // before they release the hold (see the top of this file). The backstop on the policy
  // (Paperclip's settle leaves it there), else the watchdog's record of it (a comment
  // that reopened the held issue to todo cleared the monitor, not the wait). No time limit
  // while GitHub says the run is going; past the backstop's own timeout the wait is over only
  // when it can't say (outlasts).
  //   null                                  no such wait: release as usual
  //   { state: "running" | "unknown", ... } still going (unknown: GitHub didn't answer): 7
  //                                         keeps the hold, 22 releases it (ciHold, watchdog.mjs)
  //   { state: "finished", repo, run, jobs } the run is done: reportHeld, then release
  // A failed run whose failed jobs are all known flaky is re-run here first, as the
  // report would, and counts as running again.
  async function heldWait(issue) {
    if (!github || !config.watchdogCiRuns) return null;
    const mine = records.get(record.ciBackstop(issue));
    const recorded = mine?.run && mine.agentId === issue.assigneeAgentId ? mine : null;
    const onPolicy = isBackstop(issue.executionPolicy?.monitor) ? issue.executionPolicy.monitor : null;
    if (!recorded && !onPolicy) return null;
    const monitor = onPolicy ?? recorded.monitor;
    const over = expired(monitor);
    let ref = null;
    if (recorded) {
      const at = recorded.run.lastIndexOf("#");
      ref = { repo: recorded.run.slice(0, at), id: recorded.run.slice(at + 1) };
    } else ref = runRefs(onPolicy.notes)[0] ?? null;
    if (!ref?.id) return null;
    // A run still going is read again at most once a minute (7 asks every tick).
    const seenKey = `${ref.repo ?? "*"}#${ref.id}`;
    const seen = heldRuns.get(seenKey);
    let found = seen && now() - seen.at < HELD_RUN_TTL_MS ? seen.found : null;
    if (!found) {
      found = await lookupRun(ref, { fresh: true });
      if (found.state === "running") heldRuns.set(seenKey, { found, at: now() });
      else heldRuns.delete(seenKey);
    }
    noteGoing(issue, found);
    if (over && !outlasts(issue, found, recorded)) return null;
    if (found.state === "missing") return null;
    if (found.state === "unknown") return { state: "unknown", repo: ref.repo, run: { id: ref.id } };
    if (found.state === "finished" && !(await dispatchedOnDefaultBranch(found.repo, found.run)) && (await rerunFlaky(found, issue))) {
      return { ...found, state: "running" };
    }
    return found;
  }

  const expired = (monitor) => {
    const until = ts(monitor?.timeoutAt) || ts(monitor?.nextCheckAt);
    return Boolean(until && until <= now());
  };

  // Does a wait whose backstop has timed out go on? It does while the run is going, and when
  // it has just finished, for its report; and while GitHub doesn't answer, when the run was
  // going last. The record of the backstop then gets a monitor that hasn't expired, for the
  // release to put back (release.mjs heldBackstop).
  function outlasts(issue, found, recorded) {
    if (found.state === "unknown") return now() - (records.get(record.ciGoing(issue))?.at ?? 0) < CI_LOOKBACK_MS;
    if (found.state === "finished") return true;
    if (!stillGoing(found)) return false;
    if (backstopMs && !config.dryRun && (!recorded || expired(recorded.monitor))) {
      records.set(record.ciBackstop(issue), {
        ...(recorded ?? { count: 1, agentId: issue.assigneeAgentId, replaced: false }), at: now(), run: `${found.repo}#${found.run.id}`,
        monitor: backstopMonitor({ run: found.run, now: now(), backstopMs, attemptCount: monitorAttempts(issue) }),
      });
      state.touch();
    }
    return true;
  }

  // Posts the report of a finished run (heldWait) on the held issue, where Paperclip saves
  // it behind the hold for the release to deliver, and clears the backstop with it. Only
  // a report the usual pass would post: a run cancelled by a newer push, skipped, or
  // whose branch has moved on says nothing about the change, and the release alone
  // wakes the agent. "posted" (or already was), else null.
  async function reportHeld(issue, found, companyId, agents) {
    const { run, repo, gate } = found;
    const key = record.ciRun(issue, run, gate);
    if ((records.get(key)?.count ?? 0) > 0) return "posted";
    const agent = await agentFor(issue.assigneeAgentId, agents).catch(() => null);
    if (!agent) return null;
    const onDefault = await dispatchedOnDefaultBranch(repo, run);
    if (!onDefault && (await saysNothing(found))) return null;
    const runnerIssue = await runnerProblem(found, companyId);
    if (!runnerIssue && !onDefault && (await headMoved(repo, run)) === true) return null;
    const backstopKey = record.ciBackstop(issue);
    const backstop = isBackstop(issue.executionPolicy?.monitor) ? issue.executionPolicy.monitor : null;
    const message = runnerIssue
      ? runnerProblemMessage({ run, runner: runnerIssue.runner })
      : ciMessage({ run, jobs: found.jobs, reruns: records.get(record.ciRerun(repo, run))?.count ?? 0, gate, replaced: found.replaced });
    const posted = await nudge(
      issue,
      key,
      agent,
      message,
      { reason: runnerIssue ? "CI run failed on its runner" : "CI run finished", repo, run: run.id, conclusion: verdictOf(found), ...(gate ? { gate: gate.context } : {}), held: true },
      { loopExempt: true, ...(backstop ? { patch: { executionPolicy: withoutMonitor(issue.executionPolicy) ?? null }, patchNote: clearedNote(backstop, false) } : {}) },
    );
    if (!posted) return null;
    stats.ciReports += 1;
    reported(key, issue, companyId, found);
    if (records.delete(backstopKey)) state.touch();
    return "posted";
  }

  // A run dispatched on the repository's default branch (read from GitHub): a verdict
  // the agent asked for, reported on any conclusion and never re-run. Unknown counts as not.
  async function dispatchedOnDefaultBranch(repo, run) {
    if (run.event !== "workflow_dispatch" || !run.head_branch) return false;
    return run.head_branch === (await defaultBranch(repo));
  }

  // What the report adds when it clears a monitor.
  function clearedNote(monitor, replaced) {
    if (!isBackstop(monitor)) return "\n\nYour Paperclip monitor for this run was cleared: it would only have woken you to find the run finished.";
    return (
      "\n\nThe Helper's backstop monitor for this run was cleared." +
      (replaced
        ? " It had replaced your own monitor polling the run: to wait on CI, name the run in your last comment and end your run, " +
          "without a monitor; the Helper keeps one for you and wakes you when the run finishes."
        : "")
    );
  }

  // What the report adds when it leaves the monitor standing until the agent's run starts.
  function keptNote(monitor, replaced) {
    if (!isBackstop(monitor)) {
      return "\n\nYour Paperclip monitor for this run is cleared once this run of yours has started: it would only have woken you to find the run finished. Leave it to the Helper.";
    }
    return (
      "\n\nThe Helper's backstop monitor for this run is cleared once this run of yours has started. Leave it to the Helper." +
      (replaced
        ? " It had replaced your own monitor polling the run: to wait on CI, name the run in your last comment and end your run, " +
          "without a monitor; the Helper keeps one for you and wakes you when the run finishes."
        : "")
    );
  }

  // The issue's execution policy without its monitor (Paperclip replaces the policy
  // whole and clears the monitor when it's gone); undefined when there's no policy.
  function withoutMonitor(policy) {
    if (!policy?.monitor) return undefined;
    const { monitor: _cleared, ...rest } = policy;
    return rest;
  }

  // ---------------------------------------------------------------- the backstop, every tick

  // Every tick, not once per stall window: Paperclip's disposition guard looks at the
  // issue the moment the agent's run ends, and the sooner the backstop stands, the
  // fewer repair wakes. Each issue is read again only once it has changed (its
  // updatedAt moves with every comment, run and monitor change), and its run looked
  // up once then.
  async function checkBackstops(companyId, agents) {
    await settleReports(companyId);
    if (!backstopMs) return;
    const issues = (await listIssues(api, companyId, CI_STATUSES)).filter((i) => i.assigneeAgentId && recent(i));
    const live = new Set(issues.map((i) => i.id));
    for (const [id, seen] of backstopSeen) if (seen.companyId === companyId && !live.has(id)) backstopSeen.delete(id);
    await mapLimit(issues, CONCURRENCY, async (issue) => {
      try {
        await backstopIssue(issue, agents, companyId);
      } catch (err) {
        log.warn("watchdog: CI backstop check failed", { issue: issue.identifier ?? issue.id, error: err.message });
      }
    });
  }

  //
  // Except that the backstop is moved out before it comes due while its run is still going: an
  // issue whose backstop has less than half its time left is looked at again once per stall
  // window (or an eighth of the backstop), changed or not.
  const comesDue = (monitor) => ts(monitor?.nextCheckAt) - now() < backstopMs / 2;
  const mayMoveOut = (mine) => Boolean(mine?.run && !mine.left && comesDue(mine.monitor));

  async function backstopIssue(issue, agents, companyId) {
    const seen = backstopSeen.get(issue.id);
    const key = record.ciBackstop(issue);
    let mine = records.get(key);
    const unchanged = seen && seen.updatedAt === issue.updatedAt && seen.assignee === issue.assigneeAgentId;
    if (unchanged && !(mayMoveOut(mine) && now() - seen.at >= Math.min(stallMs, backstopMs / 8))) return;
    const settle = () => backstopSeen.set(issue.id, { companyId, updatedAt: issue.updatedAt, assignee: issue.assigneeAgentId, at: now() });
    // An issue its agent left in todo while it waits on CI (raiseFromTodo): moved to in
    // progress with the backstop, since Paperclip keeps no monitor in todo.
    let raise = false;
    // Only an issue in progress needs one (the guard looks at todo and in progress,
    // and Paperclip takes a monitor only in progress or in review). Paperclip clears a
    // monitor itself when the issue moves to todo, blocked, done or cancelled; one left
    // on an issue now in review, or now another agent's, would wake the wrong run.
    // Except a hold: Paperclip's settle sets a held issue blocked by a direct update,
    // which leaves the monitor, and it stays there while the run goes (above). A held
    // issue a comment moved to todo has lost the monitor, but keeps the record: the
    // release still has to know the agent waits on CI.
    if (issue.status !== "in_progress" || (mine && mine.agentId !== issue.assigneeAgentId)) {
      let full;
      if (mine && ["blocked", "todo"].includes(issue.status) && issue.assigneeAgentId === mine.agentId) {
        full = await api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
        if (!full) return;
        if (full.executionBlocker && ["blocked", "todo"].includes(full.status) && full.assigneeAgentId === mine.agentId && !full.assigneeUserId) return settle();
      }
      if (mine && !(await tidyBackstop(issue, key, issue.status !== "in_progress" ? `the issue is ${issue.status}` : "the issue changed hands", full))) return;
      if (mine && cameDue(mine, now())) uncountRaise(issue, mine.run);
      if (issue.status === "todo") raise = true;
      else if (issue.status !== "in_progress") return settle();
      mine = undefined; // gone with the previous owner's backstop; the new owner may wait on CI too
    }
    const assignee = issue.assigneeAgentId;
    const comments = await api.request("GET", `/api/issues/${issue.id}/comments?order=desc&limit=10`).catch(() => null);
    if (!Array.isArray(comments)) return;
    if (raise) return raiseFromTodo(issue, comments, agents, settle);
    const full = await api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
    if (!full) return;
    if (full.status !== "in_progress" || full.assigneeAgentId !== assignee || full.assigneeUserId) return settle();
    const monitor = full.executionState?.monitor;
    // What the agent said it waits on. The watchdog's own notes don't count: the
    // agent's comments decide which run its wait is.
    const said = waitingOn(comments, assignee, isBackstop(monitor) ? null : monitor);
    const refs = runRefs(said.text);
    if (!refs.length) return settle();
    const agent = await agentFor(assignee, agents).catch(() => null);
    if (!agent || asleep(agent)) return settle();
    // The newest run named that is in GITHUB_REPOS, read now: one that has already
    // finished needs no backstop (the report is on its way).
    let found = null;
    for (const ref of refs) {
      const r = await lookupRun(ref, { fresh: true });
      if (r.state === "missing") continue;
      if (r.state === "unknown") return; // GitHub didn't answer: next tick
      found = r;
      break;
    }
    if (!found || found.state !== "running") return settle();
    noteGoing(issue, found);
    const { run } = found;
    const runKey = `${found.repo}#${run.id}`;
    const pending = monitorPending(monitor, now());
    let replaced = false;
    let movedOut = false; // the backstop standing, moved out: its run is still going
    if (pending && isBackstop(monitor)) {
      movedOut = watchesOnly(monitor, run) && stillGoing(found) && comesDue(monitor);
      if (watchesOnly(monitor, run) && !movedOut) {
        // Already standing (a restart forgot the record: take it up again).
        if (!mine || mine.run !== runKey) {
          records.set(key, { count: 1, at: now(), run: runKey, agentId: assignee, replaced: Boolean(mine?.replaced), monitor: full.executionPolicy?.monitor ?? null });
          state.touch();
        }
        return settle();
      }
      // The watchdog's backstop for an earlier run: moved to this one below.
    } else if (pending) {
      // The agent's own monitor. Left alone unless it polls the run it waits on.
      if (!(agentCiMonitor(monitor, run) || watchesFound(monitor, found)) || !polls(monitor, now(), backstopMs) || !full.executionPolicy?.monitor) return settle();
      replaced = true;
    }
    // What became of this run's last backstop: moved out here, refused (counted then), come due
    // while the run was still going (not counted), or gone before its time: the agent replaced
    // or cleared it.
    const last = mine?.run === runKey ? mine : null;
    if (last?.left && !movedOut) return settle();
    const fired = Boolean(last && !last.notSet && cameDue(last, now()));
    const wiped = Boolean(last && !last.notSet && !fired && !movedOut);
    const lost = { wiped: (last?.wiped ?? 0) + (wiped ? 1 : 0), refused: last?.refused ?? 0 };
    const previous = !last || movedOut ? null : fired ? "came due while the run was still going" : wiped ? "replaced or cleared" : "refused by Paperclip";
    const extra = {
      issue: issue.identifier ?? issue.id, agent: agent.name, repo: found.repo, run: run.id,
      ...(replaced ? { replaced: "the agent's polling monitor" } : {}), ...(previous ? { previous } : {}),
    };
    if (lost.wiped + lost.refused >= BACKSTOPS_PER_RUN && !movedOut) {
      records.set(key, { ...last, ...lost, at: now(), left: true });
      state.touch();
      log.warn("watchdog: the CI backstop monitor keeps being replaced or refused; the issue is left to Paperclip", { ...extra, timesReplaced: lost.wiped, timesRefused: lost.refused });
      return settle();
    }
    if (config.dryRun) {
      const seenKey = `${key}:${runKey}`;
      if (!dryRunSeen.has(seenKey)) {
        dryRunSeen.add(seenKey);
        log(movedOut ? `watchdog: would move the CI backstop monitor out: ${whatIsGoing(found)} (dry run)` : "watchdog: would schedule a CI backstop monitor (dry run)", extra);
      }
      return settle();
    }
    // The policy is replaced whole: read it again now, so nothing changed meanwhile
    // is overwritten, and act only on the monitor seen above.
    const fresh = await api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
    if (!fresh || fresh.status !== "in_progress" || fresh.assigneeAgentId !== assignee) return;
    if (!sameMonitor(fresh.executionState?.monitor, monitor)) return; // next tick
    const next = backstopMonitor({ run, now: now(), backstopMs, attemptCount: monitorAttempts(fresh), replaced });
    if (movedOut) next.notes = monitor.notes;
    const before = records.get(key);
    const rec = { count: 1, at: now(), run: runKey, agentId: assignee, replaced: replaced || Boolean(last?.replaced), monitor: next, ...lost };
    records.set(key, rec);
    state.touch();
    try {
      await api.request("PATCH", `/api/issues/${issue.id}`, { executionPolicy: { ...(fresh.executionPolicy ?? {}), monitor: next } });
    } catch (err) {
      if (movedOut) {
        // The backstop stands as it was: tried again before it comes due.
        if (before) records.set(key, before);
        else records.delete(key);
        settle();
      }
      if (pausedRefusal(err)) {
        if (!movedOut) records.set(key, { ...rec, notSet: true }); // a paused task: not a try used up
        log.debug("watchdog: the issue is paused; CI backstop postponed", extra);
        return;
      }
      if (!movedOut) records.set(key, { ...rec, refused: lost.refused + 1, notSet: true });
      log.warn("watchdog: Paperclip refused the CI backstop monitor", { ...extra, error: err.message });
      return;
    }
    if (movedOut) {
      log(`watchdog: moved the CI backstop monitor out: ${whatIsGoing(found)}`, { ...extra, ...(found.gate ? { gate: found.gate.context } : { status: run.status }), nextCheckAt: next.nextCheckAt });
      return;
    }
    stats.ciBackstops = (stats.ciBackstops ?? 0) + 1;
    log("watchdog: scheduled a CI backstop monitor", { ...extra, nextCheckAt: next.nextCheckAt, maxAttempts: next.maxAttempts ?? null });
  }

  const whatIsGoing = (found) => (found.gate ? "the run's second gate is still open" : "the run is still going");

  // The backstop of an issue moved out of todo for this run came due while it stood: the
  // agent's move back to todo after that isn't one of the three raiseFromTodo allows.
  function uncountRaise(issue, runKey) {
    const key = record.ciRaise(issue, runKey);
    const raised = records.get(key);
    if (!raised?.count || raised.count > BACKSTOPS_PER_RUN) return;
    records.set(key, { ...raised, count: raised.count - 1 });
    state.touch();
  }

  // An agent that opened a PR, named its CI run and ended its run with the issue still in
  // todo has no live path either, and Paperclip keeps no monitor in todo: its disposition
  // guard runs the agent as a repair twice, each finding CI still going, and then blocks the
  // issue for the board ("unchanged_source_state_exhausted"), though nothing failed. So the
  // backstop pass moves such an issue to in progress and schedules the backstop, in one PATCH
  // (Paperclip checks a monitor against the status it is moving to; a status change without a
  // comment wakes nobody). When:
  //  - the agent's latest comment names a run in GITHUB_REPOS that is still queued or running,
  //    and that run's pull request is open;
  //  - the issue is the agent's, in todo, not held, and the agent isn't asleep;
  //  - nothing runs on it but, at most, the agent's own disposition repair (its wake reason
  //    says so): the monitor is the live path that repair asks for, and the next one never
  //    comes. An ordinary run going is left to end first (not settled: looked at every tick).
  // A repair already queued is suppressed by the monitor before it starts, and the hold
  // Paperclip may put behind it is 22's, released with the backstop put back (or, with
  // WATCHDOG_KEEP_HOLDS_FOR_CI, kept until the run finishes and released with its report).
  // Counted, and bounded, as the backstop is.
  async function raiseFromTodo(issue, comments, agents, settle) {
    const assignee = issue.assigneeAgentId;
    const latest = comments.find((c) => c?.authorAgentId === assignee);
    const refs = runRefs(latest?.body);
    if (!refs.length) return settle();
    const read = () => api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
    const fits = (f) => f && f.status === "todo" && f.assigneeAgentId === assignee && !f.assigneeUserId && !f.executionBlocker;
    const full = await read();
    if (!full) return;
    if (!fits(full)) return settle();
    const runs = await api.request("GET", `/api/issues/${issue.id}/runs`).catch(() => null);
    if (!Array.isArray(runs)) return;
    const going = runs.filter((r) => onIssue(issue.id)(r) && r.status === "running");
    const repairOnly = await allRepairs(going, assignee);
    if (repairOnly === null) return; // a run that isn't a repair is going, or unreadable: next tick
    const agent = await agentFor(assignee, agents).catch(() => null);
    if (!agent || asleep(agent)) return settle();
    let found = null;
    for (const ref of refs) {
      const r = await lookupRun(ref, { fresh: true });
      if (r.state === "missing") continue;
      if (r.state === "unknown") return; // GitHub didn't answer: next tick
      found = r;
      break;
    }
    if (!found || found.state !== "running") return settle();
    const { run } = found;
    const prNumber = run.pull_requests?.[0]?.number;
    const pr = prNumber ? await github.pull(found.repo, prNumber).catch(() => undefined) : null;
    if (pr === undefined) return; // GitHub didn't answer: next tick
    if (!pr || pr.state !== "open") return settle();
    const key = record.ciBackstop(issue);
    const runKey = `${found.repo}#${run.id}`;
    // Counted apart from the backstop's record, which a move back to todo tidies away:
    // an agent that keeps putting the issue back in todo is left alone after three.
    const raiseKey = record.ciRaise(issue, runKey);
    const raised = records.get(raiseKey);
    const count = raised?.count ?? 0;
    const extra = {
      issue: issue.identifier ?? issue.id, agent: agent.name, repo: found.repo, run: run.id, pr: pr.number,
      ...(going.length ? { underRepair: going.map((r) => r.runId ?? r.id) } : {}),
    };
    if (count >= BACKSTOPS_PER_RUN) {
      if (count === BACKSTOPS_PER_RUN) {
        records.set(raiseKey, { ...raised, count: count + 1, at: now() });
        state.touch();
        log.warn("watchdog: an issue keeps going back to todo while its CI run goes, or Paperclip keeps refusing the move; it is left to Paperclip", extra);
      }
      return settle();
    }
    if (config.dryRun) {
      const seenKey = `${raiseKey}:dry`;
      if (!dryRunSeen.has(seenKey)) {
        dryRunSeen.add(seenKey);
        log("watchdog: would move an issue left in todo to in progress, with a CI backstop monitor (dry run)", extra);
      }
      return settle();
    }
    // The policy is replaced whole: read it again now, so nothing changed meanwhile is overwritten.
    const fresh = await read();
    if (!fits(fresh)) return;
    const next = backstopMonitor({ run, now: now(), backstopMs, attemptCount: monitorAttempts(fresh) });
    records.set(raiseKey, { count: count + 1, at: now() });
    records.set(key, { count: 1, at: now(), run: runKey, agentId: assignee, replaced: false, monitor: next, raised: true });
    state.touch();
    try {
      await api.request("PATCH", `/api/issues/${issue.id}`, { status: "in_progress", executionPolicy: { ...(fresh.executionPolicy ?? {}), monitor: next } });
    } catch (err) {
      records.delete(key);
      if (pausedRefusal(err)) {
        if (count) records.set(raiseKey, { count, at: now() }); // a paused task: not a try used up
        else records.delete(raiseKey);
        state.touch();
        log.debug("watchdog: the issue is paused; CI backstop postponed", extra);
        return;
      }
      state.touch();
      log.warn("watchdog: Paperclip refused to move an issue left in todo to in progress with a CI backstop", { ...extra, error: err.message });
      return;
    }
    stats.ciBackstops = (stats.ciBackstops ?? 0) + 1;
    stats.ciBackstopsRaised = (stats.ciBackstopsRaised ?? 0) + 1;
    log("watchdog: moved an issue left in todo to in progress, with a CI backstop monitor", { ...extra, nextCheckAt: next.nextCheckAt, maxAttempts: next.maxAttempts ?? null });
  }

  // Are the runs going all the assignee's disposition repairs? [] is. null when one isn't,
  // or its wake reason can't be read (the issue's run list doesn't carry it; the run does).
  async function allRepairs(going, assignee) {
    for (const r of going) {
      if (r.agentId !== assignee) return null;
      const detail = await api.request("GET", `/api/heartbeat-runs/${r.runId ?? r.id}`).catch(() => null);
      if ((detail?.contextSnapshot?.wakeReason ?? detail?.wakeReason ?? null) !== REPAIR_WAKE) return null;
    }
    return going;
  }

  // ---------------------------------------------------------------- a monitor left with a report

  // The monitor a report left standing (checkCiIssue) is cleared once the agent's run for
  // the report has started: a run going is a live path, so clearing it then gives
  // Paperclip's disposition guard nothing to repair. Also once that run has ended (the
  // agent had its turn; what it left is the guard's to judge from its own run, unless it
  // now waits on a newer run, which the backstop pass moves the monitor to), and once the
  // issue has left in progress or changed hands. While no run has started, the watchdog's
  // backstop is brought forward to a stall window from now after a stall window, so a
  // report whose wake never started is followed by the backstop's within minutes. Left
  // alone on a held issue (the release decides), and forgotten once the monitor is gone
  // or replaced. Every tick.
  async function settleReports(companyId) {
    for (const [key, rec] of [...records.entries()]) {
      if (!key.startsWith("ci-clear:") || rec?.companyId !== companyId) continue;
      try {
        await settleReport(key, rec);
      } catch (err) {
        log.warn("watchdog: couldn't settle the monitor of a reported CI run", { issue: rec.identifier ?? key.slice(9), error: err.message });
      }
    }
  }

  async function settleReport(key, rec) {
    const id = key.slice("ci-clear:".length);
    const issue = { id, identifier: rec.identifier ?? id, assigneeAgentId: rec.agentId };
    const forget = () => {
      records.delete(key);
      state.touch();
    };
    const full = await api.request("GET", `/api/issues/${id}`).catch((err) => (err?.status === 404 ? false : null));
    if (full === null) return; // next tick
    if (!full) return forget();
    const monitor = full.executionState?.monitor;
    const same = (m) => monitorPending(m, now()) && String(m.notes ?? "") === String(rec.notes ?? "");
    if (!same(monitor) || !full.executionPolicy?.monitor) return forget(); // cleared, fired or replaced
    if (full.executionBlocker) return; // a hold: its release decides (7, 22)
    const at = rec.run.lastIndexOf("#");
    const found = { repo: rec.run.slice(0, at), run: { id: rec.run.slice(at + 1) } };
    const extra = { issue: issue.identifier, repo: found.repo, run: found.run.id, monitor: rec.backstop ? "backstop" : "agent's" };
    let why = null;
    if (full.status !== "in_progress") why = `the issue is ${full.status}`;
    else if (full.assigneeAgentId !== rec.agentId || full.assigneeUserId) why = "the issue changed hands";
    else {
      const runs = await api.request("GET", `/api/issues/${id}/runs`).catch(() => null);
      if (!Array.isArray(runs)) return;
      // The run the report's wake started: the assignee's on the issue, made after the report.
      const since = runs.filter((r) => onIssue(id)(r) && r.agentId === rec.agentId && r.startedAt && ts(r.createdAt ?? r.startedAt) >= rec.at - 5_000);
      if (since.some((r) => ACTIVE_RUN.has(r.status))) why = "the agent's run for the report has started";
      else if (since.length) {
        if (rec.backstop && (await waitsOnNewer(id, rec.agentId, found.run.id))) return; // the backstop pass moves it
        why = "the agent's run for the report has ended";
      } else {
        if (rec.backstop && !rec.pulled && now() - rec.at >= stallMs) {
          await pullBackstop(issue, found, "no run has started for the report");
          records.set(key, { ...rec, pulled: true });
          state.touch();
        }
        return;
      }
    }
    if (config.dryRun) {
      if (!dryRunSeen.has(`${key}:clear`)) {
        dryRunSeen.add(`${key}:clear`);
        log("watchdog: would clear the monitor of a reported CI run (dry run)", { ...extra, reason: why });
      }
      return;
    }
    // The policy is replaced whole: read it again now, so nothing changed meanwhile is overwritten.
    const fresh = await api.request("GET", `/api/issues/${id}`).catch(() => null);
    if (!fresh || !same(fresh.executionState?.monitor) || !fresh.executionPolicy?.monitor || fresh.executionBlocker) return; // next tick
    try {
      await api.request("PATCH", `/api/issues/${id}`, { executionPolicy: withoutMonitor(fresh.executionPolicy) ?? null });
    } catch (err) {
      if (pausedRefusal(err)) return log.debug("watchdog: the issue is paused; the reported CI run's monitor is left for now", extra);
      log.warn("watchdog: Paperclip refused to clear the monitor of a reported CI run", { ...extra, error: err.message });
      return;
    }
    forget();
    const backstopKey = record.ciBackstop(issue);
    if (rec.backstop && records.get(backstopKey)?.run === rec.run) {
      records.delete(backstopKey);
      state.touch();
    }
    log("watchdog: cleared the monitor of a reported CI run", { ...extra, reason: why });
  }

  // Does the agent now name a newer run that is still going? Then the backstop pass moves
  // the backstop to it in one step, rather than leaving the issue without one in between.
  async function waitsOnNewer(issueId, agentId, runId) {
    const comments = await api.request("GET", `/api/issues/${issueId}/comments?order=desc&limit=10`).catch(() => null);
    if (!Array.isArray(comments)) return true; // can't tell: next tick
    const [ref] = runRefs(waitingOn(comments, agentId, null).text);
    if (!ref || String(ref.id) === String(runId)) return false;
    const r = await lookupRun(ref, { fresh: true });
    return r.state === "running" || r.state === "unknown";
  }

  // ---------------------------------------------------------------- a report's wake that ended in recovery

  // A report whose wake still ended in Paperclip's disposition repair (an issue reported on
  // before the change above, or a repair from another cause): the repair runs out of
  // attempts ("unchanged_source_state_exhausted"), the agent's own attempt to hand the
  // issue back is refused ("disposition_recovery_retry_stale", 409), and the issue is
  // parked: blocked for the board, or in review with a card asking the board to "restore
  // normal execution" (in review without such a card is left: the agent may have handed
  // it on properly). Nothing failed, but nothing moves until the board does. What the
  // board does is a status change: back to in progress at a board approval stage (changes
  // requested, which returns it to the agent), otherwise with the agent as assignee, with
  // the restore guard (restoreBody) and a comment naming the CI run; that wakes the agent
  // for an ordinary run.
  // The watchdog does it once per issue and report, when the issue it reported on is
  // parked so (blocked or in review), still the agent's or returning to it, quiet a
  // minute with nothing running, no hold and no open blocker, and one of those two codes
  // appears in a comment since the report. The agent's cards since are named as needing
  // no answer, and dismissed from the board's inbox. If it ends in recovery again after
  // that, the board is told once and the issue left. Once per stall window.
  const LOOP_TEXT = /\b(unchanged_source_state_exhausted|disposition_recovery_retry_stale)\b/;
  const LOOP_LOOKBACK_MS = 6 * 60 * 60_000;
  const LOOP_SETTLE_MS = 60_000;
  const LOOP_STATUSES = new Set(["blocked", "in_review"]);

  async function checkReportLoops(companyId, agents) {
    const latest = new Map(); // issueId → its latest report (from 1.20.0's records, which say whose it was)
    for (const [key, rec] of records.entries()) {
      if (!key.startsWith("ci:") || !(rec?.count > 0) || !rec.agentId || rec.companyId !== companyId) continue;
      if (now() - (rec.at ?? 0) > LOOP_LOOKBACK_MS) continue;
      const issueId = key.split(":")[1];
      const prev = latest.get(issueId);
      if (!prev || rec.at > prev.at) latest.set(issueId, { ...rec, issueId });
    }
    await mapLimit([...latest.values()], CONCURRENCY, async (rep) => {
      try {
        await checkReportLoop(rep, companyId, agents);
      } catch (err) {
        log.warn("watchdog: the CI report recovery-loop check failed for an issue", { issue: rep.issueId, error: err.message });
      }
    });
  }

  async function checkReportLoop(rep, companyId, agents) {
    const restoreKey = record.ciRestore(rep.issueId, rep.run);
    const restored = records.get(restoreKey);
    if (restored?.left) return;
    const full = await api.request("GET", `/api/issues/${rep.issueId}`).catch(() => null);
    if (!full || full.companyId !== companyId || !LOOP_STATUSES.has(full.status)) return;
    if (now() - ts(full.updatedAt) < LOOP_SETTLE_MS) return;
    const since = restored?.at ?? rep.at;
    const comments = await api.request("GET", `/api/issues/${rep.issueId}/comments?order=desc&limit=30`).catch(() => null);
    if (!Array.isArray(comments)) return;
    const hit = comments.find((c) => ts(c.createdAt) > since && LOOP_TEXT.test(String(c.body ?? "")));
    if (!hit) return;
    const code = String(hit.body).match(LOOP_TEXT)[1];
    const who = full.identifier ?? full.id;
    const stage = full.executionState?.status === "pending" ? full.executionState : null;
    const owner = full.assigneeAgentId === rep.agentId || stage?.returnAssignee?.agentId === rep.agentId;
    if (!owner) return; // someone else has it now: not the loop's
    if (full.executionBlocker) return; // a hold: 7, 18 and 22 release those
    if ((full.blockedBy ?? []).some((b) => b?.status && !["done", "cancelled"].includes(b.status))) return; // a real blocker
    // Blocked by Paperclip's own escalation: the blocked-issues pass (6) restores that on any issue
    // (restoreEscalation), with the PR's CI state; here it would be restored twice.
    if (full.status === "blocked") {
      const parked = await api.request("GET", `/api/issues/${rep.issueId}/recovery-actions`).catch(() => null);
      if (!parked || dispositionEscalation(parked.active)) return;
    }
    const runs = await api.request("GET", `/api/issues/${rep.issueId}/runs`).catch(() => null);
    if (!Array.isArray(runs) || runs.some(activeOn(rep.issueId))) return; // something is still at it
    const extra = { issue: who, run: rep.run, repo: rep.repo ?? null, code, status: full.status };
    if (restored) {
      // Restored once for this report and back in recovery: the board's.
      records.set(restoreKey, { ...restored, left: true, at: now() });
      state.touch();
      log.warn("watchdog: a CI report's wake ended in recovery again after its restore; left to the board", extra);
      await noteToBoard(
        companyId,
        `${who}: the agent's run after the CI report (run ${rep.run}) ended in Paperclip's disposition repair again (\`${code}\`), after the watchdog restored normal execution once. ` +
          leftToBoard(who),
        { issue: who, run: rep.run, code },
      );
      return;
    }
    const agent = await agentFor(rep.agentId, agents).catch(() => null);
    if (!agent || asleep(agent)) return;
    const cards = (await pendingCards(api, rep.issueId).catch(() => []))
      .filter((c) => c.createdByAgentId === rep.agentId && !c.addresseeAgentId && ts(c.createdAt) > rep.at);
    // In review, only when the agent asked the board with a card: a review it handed on
    // properly stays where it is.
    if (full.status === "in_review" && !cards.length) return;
    const userStage = stage?.currentParticipant?.type === "user";
    const comment = restoreMessage({ agent, rep, code, cards });
    const { body, monitor } = restoreBody({ full, assignee: rep.agentId, comment, userStage, ci: null });
    if (config.dryRun) {
      if (!dryRunSeen.has(restoreKey)) {
        dryRunSeen.add(restoreKey);
        log("watchdog: would restore normal execution after a CI report's wake ended in recovery (dry run)", { ...extra, to: body.status });
      }
      return;
    }
    records.set(restoreKey, { count: 1, at: now(), companyId });
    state.touch();
    try {
      await api.request("PATCH", `/api/issues/${rep.issueId}`, body);
    } catch (err) {
      if (pausedRefusal(err)) {
        records.delete(restoreKey); // a paused task: try again later
        state.touch();
        return log.debug("watchdog: the issue is paused; restoring normal execution postponed", extra);
      }
      records.set(restoreKey, { count: 1, at: now(), companyId, left: true });
      state.touch();
      log.warn("watchdog: Paperclip refused to restore normal execution after a CI report's wake ended in recovery", { ...extra, error: err.message });
      await noteToBoard(
        companyId,
        `${who}: the agent's run after the CI report (run ${rep.run}) ended in Paperclip's disposition repair (\`${code}\`), and Paperclip refused the watchdog's restore (${err.message}). ` +
          leftToBoard(who),
        { issue: who, run: rep.run, code },
      );
      return;
    }
    guarded(full, rep.agentId, monitor, null, companyId);
    stats.ciLoopsRestored = (stats.ciLoopsRestored ?? 0) + 1;
    log("watchdog: restored normal execution after a CI report's wake ended in recovery", { ...extra, to: body.status, cards: cards.length });
    // The cards asked the board to restore it: taken off the board's inbox (personal to the
    // key's user; the agent withdraws them).
    for (const card of cards) {
      await api.request("POST", `/api/companies/${companyId}/inbox-dismissals`, { itemKey: `attention:interaction:${card.id}` })
        .catch((err) => log.debug("watchdog: couldn't dismiss a card from the board's inbox", { issue: who, card: card.id, error: err.message }));
    }
  }

  function restoreMessage({ agent, rep, code, cards }) {
    const red = rep.gate && FAILED.has(rep.conclusion);
    const result = red
      ? ` and passed, but its second gate, \`${rep.gate.context}\`, didn't${rep.gate.url ? ` (${rep.gate.url})` : ""}`
      : rep.conclusion ? ` with **${rep.conclusion}**` : "";
    const next = rep.conclusion === "success"
      ? "carry on from where you were waiting on it (resubmit, or the next step)"
      : FAILED.has(rep.conclusion)
        ? `look at ${red ? "that second run" : "its failed jobs"} and continue: fix what your change broke, or say why it isn't yours`
        : "carry on from its result";
    const named = cards.length ? ` Your card${cards.length > 1 ? "s" : ""} ${cards.map((c) => String(c.id).slice(0, 8)).join(", ")} need${cards.length > 1 ? "" : "s"} no answer: withdraw ${cards.length > 1 ? "them" : "it"}.` : "";
    return (
      `${agentMention(agent)} normal execution is restored. After the watchdog reported CI run ${rep.run}, which finished${result}, Paperclip ran you as a disposition repair, ` +
      `and the repair ended with \`${code}\`. That was Paperclip's recovery, not your work: nothing failed. Now ${next}.${named} ` +
      "Don't call Paperclip's recovery API for this." +
      `\n\n${WATCHDOG_SIGNATURE}`
    );
  }

  // ---------------------------------------------------------------- an exhausted disposition repair, on any issue

  // Paperclip's escalation of a disposition repair that ran out of attempts (an agent whose
  // runs ended twice with no live path, typically one that waits on CI with the issue in
  // todo, where no monitor is kept): the issue blocked for the board, assignee kept, a board
  // recovery action (dispositionEscalation) and the "Agent needs attention" notice. Nothing
  // failed, but nothing moves until the board does. The watchdog's pass over blocked issues
  // (2 and 6) finds it (no blocker linked, quiet a stall window, under an active recovery
  // action) on any issue,
  // whether or not the Helper reported a CI run there, and asks this to restore it: one
  // PATCH, back to in progress (at a board approval stage that is changes requested, which
  // returns it to the agent; otherwise with the agent as assignee), with a monitor
  // (restoreBody: the backstop for a CI run still going, otherwise the restore guard) and a
  // comment naming the issue's PR, its latest CI run and that run's result, and what to do
  // next. That wakes the agent for an ordinary run. When the issue's PR has merged (and no
  // other is open) and the issue has review stages, the agent has nothing left to do: the
  // issue goes back to its approval stage instead (in review, no comment, nobody woken) and
  // the board is told (toApproval). Once per escalation (its recovery action). An issue the watchdog restored
  // in the last day (this, or checkReportLoop) that is escalated again is the board's: told
  // once and left. So is one that is held, has an open blocker or a pending card, whose
  // agent is asleep, or whose action names another owner. True when the escalation was this
  // one's to handle (done, or left on purpose); false when it isn't (the caller reports it
  // as a board decision).
  const RESTORED_RECENTLY_MS = 24 * 60 * 60_000;

  async function restoreEscalation(issue, action, agents, companyId) {
    if (!dispositionEscalation(action)) return false;
    const key = record.escalationRestore(issue.id, action.id);
    if (records.has(key) || dryRunSeen.has(key)) return true; // once per escalation
    const full = await api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
    if (!full) return true; // next scan
    const who = full.identifier ?? issue.identifier ?? issue.id;
    if (full.status !== "blocked" || full.executionBlocker) return true; // moved on, or held (7, 22)
    if (!full.assigneeAgentId || full.assigneeUserId) return false;
    if (action.returnOwnerAgentId && action.returnOwnerAgentId !== full.assigneeAgentId) return false; // someone else's now
    if ((full.blockedBy ?? []).some((b) => b?.status && !["done", "cancelled"].includes(b.status))) return false; // a real blocker
    const agent = await agentFor(full.assigneeAgentId, agents).catch(() => null);
    if (!agent || asleep(agent)) return true; // 6 and 15 see to a paused agent's issues
    const cards = await pendingCards(api, issue.id).catch(() => null);
    if (!cards) return true;
    if (cards.length) return false; // a question waits on someone: Paperclip's own retry refuses then too
    const extra = { issue: who, agent: agent.name, action: action.id };
    const ci = await issueCi(issue.id, full.assigneeAgentId).catch((err) => {
      log.debug("watchdog: couldn't read the PR and CI state for a restore", { issue: who, error: err.message });
      return null;
    });
    // A merged PR on an issue with review stages: back to them. Without stages the agent
    // can close the issue itself, so it is restored as below and told the PR merged.
    if (ci?.pr?.state === "merged" && full.executionPolicy?.stages?.length) return toApproval(full, key, ci.pr, { agent, action, companyId, extra });
    const earlier = restoredSince(issue.id, now() - RESTORED_RECENTLY_MS);
    if (earlier) {
      if (config.dryRun) {
        dryRunSeen.add(key);
        log("watchdog: would leave an escalated disposition repair to the board: the issue was restored once already (dry run)", extra);
        return true;
      }
      records.set(key, { count: 1, at: now(), companyId, left: true });
      state.touch();
      log.warn("watchdog: Paperclip escalated an issue's disposition repair again after the watchdog restored it; left to the board", extra);
      await noteToBoard(
        companyId,
        `${who}: Paperclip blocked it for you again after its disposition repair ran out (\`${EXHAUSTED}\`), less than a day after the watchdog restored normal execution once. ` +
          `The agent's runs keep ending without a next step Paperclip can see. Look at what the agent last said. ${leftToBoard(who)}`,
        { issue: who, code: EXHAUSTED },
      );
      return true;
    }
    const stage = full.executionState?.status === "pending" ? full.executionState : null;
    const userStage = stage?.currentParticipant?.type === "user";
    const comment = escalationMessage({ agent, action, ci });
    const { body, monitor, going } = restoreBody({ full, assignee: full.assigneeAgentId, comment, userStage, ci });
    const ciExtra = { pr: ci?.pr ? `${ci.pr.repo}#${ci.pr.number}` : null, ciRun: ci?.run?.run?.id ?? null, conclusion: ci?.run ? runResult(ci.run) : null };
    const guard = going ? "backstop" : "restore guard";
    if (config.dryRun) {
      dryRunSeen.add(key);
      log("watchdog: would restore normal execution after Paperclip's disposition repair ran out (dry run)", { ...extra, ...ciExtra, to: body.status, monitor: guard });
      return true;
    }
    records.set(key, { count: 1, at: now(), companyId });
    state.touch();
    try {
      await api.request("PATCH", `/api/issues/${issue.id}`, body);
    } catch (err) {
      if (pausedRefusal(err)) {
        records.delete(key); // a paused task: try again later
        state.touch();
        log.debug("watchdog: the issue is paused; restoring normal execution postponed", extra);
        return true;
      }
      records.set(key, { count: 1, at: now(), companyId, left: true });
      state.touch();
      log.warn("watchdog: Paperclip refused to restore normal execution after its disposition repair ran out", { ...extra, error: err.message });
      await noteToBoard(
        companyId,
        `${who}: Paperclip blocked it for you after its disposition repair ran out (\`${EXHAUSTED}\`), and refused the watchdog's restore (${err.message}). ` +
          leftToBoard(who),
        { issue: who, code: EXHAUSTED },
      );
      return true;
    }
    guarded(full, full.assigneeAgentId, monitor, going, companyId);
    stats.ciLoopsRestored = (stats.ciLoopsRestored ?? 0) + 1;
    log("watchdog: restored normal execution after Paperclip's disposition repair ran out", { ...extra, ...ciExtra, to: body.status, monitor: guard });
    return true;
  }

  // An escalated issue whose PR has merged: the agent has nothing left to do, and waking it
  // only runs it into the same recovery (it can't hand on an issue whose PR is gone). Back
  // to its approval stage, as the board would: in review, with no comment, so nobody is
  // woken; Paperclip starts its review stages again where it has them. The board is told:
  // approve it (`pch approve`) if the merge finished it, or send it back. Paperclip doesn't
  // keep the disposition guard on an issue in review. Who merged the PR doesn't matter here:
  // the move records no decision.
  async function toApproval(full, key, pr, { agent, action, companyId, extra }) {
    const who = full.identifier ?? full.id;
    const prName = `PR #${pr.number}${pr.url ? ` (${pr.url})` : ""}`;
    const prExtra = { ...extra, pr: `${pr.repo}#${pr.number}` };
    if (config.dryRun) {
      dryRunSeen.add(key);
      log("watchdog: would move an escalated issue whose PR has merged back to its approval stage (dry run)", prExtra);
      return true;
    }
    records.set(key, { count: 1, at: now(), companyId });
    state.touch();
    try {
      await api.request("PATCH", `/api/issues/${full.id}`, { status: "in_review" });
    } catch (err) {
      if (pausedRefusal(err)) {
        records.delete(key);
        state.touch();
        log.debug("watchdog: the issue is paused; moving it to its approval stage postponed", prExtra);
        return true;
      }
      records.set(key, { count: 1, at: now(), companyId, left: true });
      state.touch();
      log.warn("watchdog: Paperclip refused to move an escalated issue whose PR has merged back to its approval stage", { ...prExtra, error: err.message });
      await noteToBoard(
        companyId,
        `${who}: Paperclip blocked it for you after its disposition repair ran out (\`${EXHAUSTED}\`), and its ${prName} has merged, ` +
          `but Paperclip refused to move it back to its approval stage (${err.message}). Left to you: move it to in review with a comment, then approve it if the merge finished it.`,
        { issue: who, code: EXHAUSTED },
      );
      return true;
    }
    const fresh = await api.request("GET", `/api/issues/${full.id}`).catch(() => null);
    const { userId } = await ctx.identity();
    const yours = fresh && approvalWaitingOn(fresh, userId);
    const tried = Number(action.evidence?.sourceAttemptCount ?? action.attemptCount) || null;
    stats.ciLoopsRestored = (stats.ciLoopsRestored ?? 0) + 1;
    log("watchdog: moved an escalated issue whose PR has merged back to its approval stage", { ...prExtra, waitsOnYou: Boolean(yours), status: fresh?.status ?? null });
    await noteToBoard(
      companyId,
      `${who}: Paperclip blocked it for you after ${tried ? `${tried} disposition repairs` : "its disposition repairs"} (\`${EXHAUSTED}\`), but its ${prName} has already merged, ` +
        `so ${agent.name} had nothing left to do. The watchdog moved it back to its approval stage without waking ${agent.name}. ` +
        (yours
          ? `It waits on your approval: approve it if the merge finished it (\`pch approve ${who}\`), or request changes.`
          : `It is ${fresh?.status ?? "in review"} now${fresh?.executionState?.currentParticipant ? `, with the ${fresh.executionState.currentStageType ?? "current"} stage's participant to decide` : ""}: decide whether the merge finished it.`),
      { issue: who, code: EXHAUSTED, level: "info" },
    );
    return true;
  }

  // ---------------------------------------------------------------- the restore guard (RESTORE_GUARD_MARK)

  // The PATCH that restores normal execution: back to in progress with a monitor in the same
  // update (the backstop for a CI run still going, otherwise the restore guard), and the
  // comment that wakes the agent. At a board approval stage, in progress is the change
  // request that returns it to the agent; otherwise the agent is named as assignee.
  function restoreBody({ full, assignee, comment, userStage, ci }) {
    const going = backstopMs && ci?.run?.state === "running" ? ci.run : null;
    const attemptCount = monitorAttempts(full);
    const monitor = going ? backstopMonitor({ run: going.run, now: now(), backstopMs, attemptCount }) : restoreGuardMonitor({ now: now(), attemptCount });
    const body = {
      status: "in_progress",
      ...(userStage ? {} : { assigneeAgentId: assignee }),
      comment,
      executionPolicy: { ...(full.executionPolicy ?? {}), monitor },
    };
    return { body, monitor, going };
  }

  // After a restore: the backstop is the backstop pass's from here (cleared with the run's
  // report, as any); the guard is settleGuards'.
  function guarded(full, assignee, monitor, going, companyId) {
    if (going) {
      records.set(record.ciBackstop(full), { count: 1, at: now(), run: `${going.repo}#${going.run.id}`, agentId: assignee, replaced: false, monitor });
    } else {
      records.set(record.restoreGuard(full), { count: 1, at: now(), companyId, identifier: full.identifier ?? null, agentId: assignee, notes: monitor.notes });
    }
    state.touch();
  }

  // The restore guard comes off once the agent's run for the restore has started (a run
  // going is a live path), or has ended (it had its turn: what it left is Paperclip's to
  // judge, as for any run), and once the issue has left in progress or changed hands.
  // Forgotten once the guard is gone or replaced (fired, or the agent set a monitor of its
  // own). Left alone on a held issue (the release decides). Every tick, with or without a
  // GitHub token.
  async function settleGuards(companyId) {
    for (const [key, rec] of [...records.entries()]) {
      if (!key.startsWith("restore-guard:") || rec?.companyId !== companyId) continue;
      try {
        await settleGuard(key, rec);
      } catch (err) {
        log.warn("watchdog: couldn't settle a restore guard", { issue: rec.identifier ?? key.slice(14), error: err.message });
      }
    }
  }

  async function settleGuard(key, rec) {
    const id = key.slice("restore-guard:".length);
    const forget = () => {
      records.delete(key);
      state.touch();
    };
    const read = () => api.request("GET", `/api/issues/${id}`).catch((err) => (err?.status === 404 ? false : null));
    const full = await read();
    if (full === null) return; // next tick
    if (!full) return forget();
    const same = (f) =>
      monitorPending(f.executionState?.monitor, now()) && isRestoreGuard(f.executionState.monitor) &&
      String(f.executionState.monitor.notes ?? "") === String(rec.notes ?? "") && Boolean(f.executionPolicy?.monitor);
    if (!same(full)) return forget(); // fired, cleared or replaced
    if (full.executionBlocker) return; // a hold: its release decides
    const extra = { issue: rec.identifier ?? id };
    let why = null;
    if (full.status !== "in_progress") why = `the issue is ${full.status}`;
    else if (full.assigneeAgentId !== rec.agentId || full.assigneeUserId) why = "the issue changed hands";
    else {
      const runs = await api.request("GET", `/api/issues/${id}/runs`).catch(() => null);
      if (!Array.isArray(runs)) return;
      const since = runs.filter((r) => onIssue(id)(r) && r.agentId === rec.agentId && r.startedAt && ts(r.createdAt ?? r.startedAt) >= rec.at - 5_000);
      if (since.some((r) => ACTIVE_RUN.has(r.status))) why = "the agent's run for the restore has started";
      else if (since.length) why = "the agent's run for the restore has ended";
      else return; // still waiting to start: the guard stands
    }
    if (config.dryRun) {
      if (!dryRunSeen.has(`${key}:clear`)) {
        dryRunSeen.add(`${key}:clear`);
        log("watchdog: would clear its restore guard (dry run)", { ...extra, reason: why });
      }
      return;
    }
    // The policy is replaced whole: read it again now, so nothing changed meanwhile is overwritten.
    const fresh = await read();
    if (!fresh || !same(fresh) || fresh.executionBlocker) return; // next tick
    try {
      await api.request("PATCH", `/api/issues/${id}`, { executionPolicy: withoutMonitor(fresh.executionPolicy) ?? null });
    } catch (err) {
      if (pausedRefusal(err)) return log.debug("watchdog: the issue is paused; its restore guard is left for now", extra);
      log.warn("watchdog: Paperclip refused to clear the restore guard", { ...extra, error: err.message });
      return;
    }
    forget();
    log("watchdog: cleared its restore guard", { ...extra, reason: why });
  }

  // The newest restore of the issue's normal execution since `since` (this file's two), or null.
  function restoredSince(issueId, since) {
    let best = null;
    for (const [k, rec] of records.entries()) {
      if (!k.startsWith(`escalation-restore:${issueId}:`) && !k.startsWith(`ci-restore:${issueId}:`)) continue;
      if (rec?.left || !((rec?.at ?? 0) >= since)) continue;
      if (!best || rec.at > best.at) best = rec;
    }
    return best;
  }

  // The issue's pull request and the CI run that says where it stands, for the restore's
  // comment: { pr, run } (either may be null), or null without a GitHub token.
  //   pr: { repo, number, state ("open" | "merged" | "closed"), url, sha }: the first open one
  //       among the PRs the issue points at (its work products, its recent comments, the
  //       relay's notes), else the first found; with none, the PR of the run the agent named.
  //   run: { state, repo, run } as lookupRun gives it: the run the agent last named, when it
  //       is on that PR's head commit (or there is no PR); else, of the runs on the head
  //       commit, one still going, else one failed, else the newest. Runs that have a second
  //       gate are read with it (an open one is still going), the newest of each event alone.
  async function issueCi(issueId, agentId) {
    if (!github) return null;
    const [products, comments, notes] = await Promise.all([
      api.request("GET", `/api/issues/${issueId}/work-products`).catch(() => []),
      api.request("GET", `/api/issues/${issueId}/comments?order=desc&limit=20`).catch(() => []),
      notesText(api, issueId).catch(() => ""),
    ]);
    const list = Array.isArray(comments) ? comments : [];
    let named = null;
    for (const ref of runRefs(waitingOn(list, agentId, null).text)) {
      const r = await lookupRun(ref, { fresh: true });
      if (r.state !== "running" && r.state !== "finished") continue;
      named = r;
      break;
    }
    const refs = prRefs({ workProducts: products, texts: [...list.map((c) => c?.body), notes] }, config.repos);
    const namedPr = named?.run.pull_requests?.[0]?.number;
    if (!refs.length && namedPr) refs.push({ repo: named.repo, number: Number(namedPr) });
    let pr = null;
    for (const ref of refs) {
      const p = await github.pull(ref.repo, ref.number).catch(() => null);
      if (!p) continue;
      const found = { repo: ref.repo, number: p.number ?? ref.number, state: p.merged || p.merged_at ? "merged" : (p.state ?? "open"), url: p.html_url ?? null, sha: p.head?.sha ?? null };
      if (found.state === "open") {
        pr = found;
        break;
      }
      pr ??= found;
    }
    let run = named && (!pr || (named.repo === pr.repo && (!pr.sha || named.run.head_sha === pr.sha))) ? named : null;
    if (!run && pr?.state === "open" && pr.sha) {
      const q = new URLSearchParams({ head_sha: pr.sha, per_page: "30" });
      const data = await github.request("GET", `/repos/${pr.repo}/actions/runs?${q}`).catch(() => null);
      const rows = (Array.isArray(data?.workflow_runs) ? data.workflow_runs : []).slice().sort((a, b) => Number(b.id) - Number(a.id));
      const newest = rows.filter((r, i) => !secondGate.has(pr.repo, r) || rows.findIndex((x) => x.event === r.event && secondGate.has(pr.repo, x)) === i);
      const found = await mapLimit(newest, CONCURRENCY, (r) => headRun(pr.repo, r));
      run = found.find((f) => f.state === "running") ?? found.find((f) => FAILED.has(verdictOf(f))) ?? found[0] ?? null;
    }
    return { pr, run };
  }

  // A run on the PR's head commit, with its second gate when it has one. While GitHub doesn't
  // answer for the gate, the run isn't called green: unread, and still going.
  async function headRun(repo, run) {
    if (!secondGate.due(repo, run)) return { state: run.status === "completed" ? "finished" : "running", repo, run };
    try {
      return { repo, ...(await secondGate.resolve(repo, run)) };
    } catch (err) {
      log.debug("watchdog: couldn't read a CI run's second gate", { repo, run: run.id, error: err.message });
      return { state: "running", repo, run, gate: { context: secondGate.contextOf(repo), state: "unread" } };
    }
  }

  const runResult = (found) => (found.state === "running" ? "running" : (verdictOf(found) ?? "finished"));

  // What the restore's comment says of the run: "is still running.", "finished with **success**.", …
  function runState(found) {
    const { gate } = found;
    const second = gate ? `its second gate, \`${gate.context}\`` : null;
    if (gate?.state === "pending") return `passed, and ${second}, is still open.`;
    if (gate?.state === "unread") return `passed, but the Helper can't read ${second}.`;
    if (gate?.state === "failure") {
      return `passed, but ${second}, ${gate.missing ? "counts as" : "finished with"} **${gate.reported}**${gateReason(gate) ? `: ${gateReason(gate)}` : ""}${gate.url ? ` (${gate.url})` : ""}.`;
    }
    const result = runResult(found);
    return result === "running" ? "is still running." : `finished with **${result}**${second ? `, and so did ${second}` : ""}.`;
  }

  function escalationMessage({ agent, action, ci }) {
    const tried = Number(action.evidence?.sourceAttemptCount ?? action.attemptCount) || null;
    const lines = [
      `${agentMention(agent)} normal execution is restored. Paperclip blocked this issue for the board after ${tried ? `${tried} disposition repair${tried === 1 ? "" : "s"}` : "its disposition repairs"} ` +
        `(\`${EXHAUSTED}\`): your runs ended with the issue in todo or in progress and no next step Paperclip can see (a hand-off, done, or a wait such as a monitor). ` +
        "That was Paperclip's recovery, not a failure of your work.",
    ];
    const { pr, run } = ci ?? {};
    const prName = pr ? `PR #${pr.number}${pr.url ? ` (${pr.url})` : ""}` : null;
    let next;
    if (pr && pr.state !== "open") {
      lines.push(`${prName} is ${pr.state}.`);
      next = pr.state === "merged" ? "If that was this issue's work, finish the issue (hand it on, or done); otherwise continue it." : "Continue the issue from there.";
    } else if (run) {
      const r = run.run;
      const label = `${r.name ?? r.display_title ?? "CI"} run ${r.id}`;
      const result = runResult(run);
      lines.push(
        `${prName ? `${prName} is open. Its latest CI run, ` : "The CI run you named, "}${label}${r.html_url ? ` (${r.html_url})` : ""}, ` +
          runState(run),
      );
      next =
        result === "running"
          ? "Leave the issue in progress, name that run in your comment and end your run: the Helper wakes you when it finishes."
          : result === "success"
            ? `Carry on from there: ${prName ? "if the PR is ready, hand it on for review; otherwise " : ""}take your next step.`
            : FAILED.has(result)
              ? "Look at its failed jobs and continue: fix what your change broke, or say why it isn't yours."
              : "It gave no verdict on the change. If you still need one, start it again and say which run you wait on; otherwise continue.";
    } else if (pr) {
      lines.push(`${prName} is open, with no CI run on its latest commit.`);
      next = "Carry on from there.";
    } else next = "Carry on from where you were.";
    lines.push(
      `${next} End your run with the issue moved on (handed on, done, or blocked on something named), or, while you wait on CI, in progress with the run named. ` +
        "Don't call Paperclip's recovery API for this.",
    );
    return `${lines.join(" ")}\n\n${WATCHDOG_SIGNATURE}`;
  }

  // Clears the watchdog's backstop from an issue it no longer fits, without a comment
  // (a comment would wake the assignee). True once nothing of it is left. `read`: the
  // issue as just read, if it was.
  async function tidyBackstop(issue, key, why, read) {
    const full = read ?? (await api.request("GET", `/api/issues/${issue.id}`).catch(() => null));
    if (!full) return false;
    const monitor = full.executionState?.monitor;
    if (monitorPending(monitor, now()) && isBackstop(monitor) && full.executionPolicy?.monitor) {
      const extra = { issue: issue.identifier ?? issue.id, reason: why };
      if (config.dryRun) {
        if (!dryRunSeen.has(`${key}:tidy`)) {
          dryRunSeen.add(`${key}:tidy`);
          log("watchdog: would clear its CI backstop monitor (dry run)", extra);
        }
        return false;
      }
      try {
        await api.request("PATCH", `/api/issues/${issue.id}`, { executionPolicy: withoutMonitor(full.executionPolicy) ?? null });
      } catch (err) {
        if (!pausedRefusal(err)) log.warn("watchdog: couldn't clear its CI backstop monitor", { ...extra, error: err.message });
        return false;
      }
      log("watchdog: cleared its CI backstop monitor", extra);
    }
    records.delete(key);
    state.touch();
    return true;
  }

  const sameMonitor = (a, b) =>
    (a?.status ?? null) === (b?.status ?? null) && (a?.nextCheckAt ?? null) === (b?.nextCheckAt ?? null) && (a?.notes ?? null) === (b?.notes ?? null);

  return { check: checkCiRuns, heldWait, reportHeld, restoreEscalation, settleGuards };
}
