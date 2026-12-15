// Watchdog 11: a CI run's report wakes the agent for an ordinary run, not a disposition
// repair, and a report's wake that ended in Paperclip's recovery anyway is restored once.

import { test } from "node:test";
import assert from "node:assert/strict";
import { minutesAgo, setup } from "./helpers.mjs";
import { boardCard, ids, uuid } from "./fake-paperclip.mjs";
import { pull, startFakeGitHub } from "./fake-github.mjs";
import { createWatchdog } from "../src/watchdog.mjs";
import { RESTORE_GUARD_MARK } from "../src/ci-runs.mjs";

async function watchdogEnv(t, extra = {}) {
  const gh = await startFakeGitHub();
  t.after(gh.close);
  const clock = { now: Date.now() };
  const env = await setup({
    env: { WATCHDOG_STALL_SEC: "180", GITHUB_TOKEN: gh.token, GITHUB_API: gh.url, GITHUB_REPOS: "org/app", WATCHDOG_NOTIFY_ISSUE: "ACM-1", ...extra },
    now: () => clock.now,
  });
  t.after(env.close);
  // Paperclip's wakes and its disposition guard, as the fake models them.
  env.db.simulateWakes = true;
  env.db.dispositionGuard = true;
  env.db.spentRepairs = true;
  env.db.issues.push({ id: uuid(), identifier: "ACM-1", companyId: ids.company, status: "todo", updatedAt: minutesAgo(60) });
  return { ...env, gh, clock, watchdog: createWatchdog(env.ctx, env.state), later: (min) => (clock.now += min * 60_000) };
}

const RUN_URL = "https://github.com/org/app/actions/runs/30498202022";

// Carla pushed, named the run she waits on and ended her run (it succeeded) with the
// issue in progress. The run is still queued.
function waitingOnCi(env, { history = [] } = {}) {
  const carla = { id: uuid(), companyId: ids.company, name: "Carla", status: "idle" };
  env.db.agents.push(carla);
  const stages = [{ id: "s1", type: "approval", participants: [{ type: "user", userId: ids.user }] }];
  const issue = {
    id: uuid(), identifier: "ACM-192", companyId: ids.company, status: "in_progress", assigneeAgentId: carla.id, updatedAt: minutesAgo(5),
    executionPolicy: { stages },
  };
  env.db.issues.push(issue);
  env.db.comments.push({ issueId: issue.id, identifier: issue.identifier, body: `Pushed c0de1234. Waiting on ${RUN_URL} before resubmitting.`, authorAgentId: carla.id, createdAt: minutesAgo(5) });
  env.db.issueRuns[issue.id] = [
    { runId: uuid(), agentId: carla.id, status: "succeeded", createdAt: minutesAgo(15), startedAt: minutesAgo(15), finishedAt: minutesAgo(5) },
    ...history.map((r) => ({ agentId: carla.id, ...r })),
  ];
  const run = {
    id: 30498202022, name: "ci", status: "queued", conclusion: null, run_attempt: 1, head_branch: "acm-192", head_sha: "c0de12341",
    updated_at: minutesAgo(5), html_url: RUN_URL, pull_requests: [{ number: 188 }], jobs: [],
  };
  env.gh.runs["org/app"] = { [run.id]: run };
  return { carla, issue, run, stages };
}

const finish = (env, run, conclusion = "success") => Object.assign(run, { status: "completed", conclusion, updated_at: new Date(env.clock.now).toISOString() });
const helperComments = (db, issue) => db.comments.filter((c) => c.issueId === issue.id && !c.authorAgentId);
const wakes = (env, issue) => (env.db.issueRuns[issue.id] ?? []).filter((r) => r.status === "queued");
const policyPatches = (db, issue) => db.patches.filter((p) => p.issueId === issue.id && p.body.executionPolicy !== undefined);

// The backstop goes on, the CI run finishes, and the report goes out.
async function reported(env, w, conclusion = "success") {
  await env.watchdog.tick();
  assert.equal(w.issue.executionState.monitor.status, "scheduled", "the backstop stands while CI runs");
  env.later(4);
  finish(env, w.run, conclusion);
  if (conclusion !== "success") w.run.jobs = [{ name: "unit", conclusion: "failure" }];
  await env.watchdog.tick();
  assert.equal(helperComments(env.db, w.issue).length, 1, "reported");
}

// The queued wake starts (Paperclip's dispatch), or runs and ends.
function start(env, issue, status = "running") {
  const [run] = wakes(env, issue);
  assert.ok(run, "a wake was queued");
  const at = new Date(env.clock.now).toISOString();
  Object.assign(run, { status, createdAt: at, startedAt: at, ...(status === "running" ? {} : { finishedAt: at }) });
  issue.updatedAt = at;
  return run;
}

// ---------------------------------------------------------------- 1. an ordinary wake

test("the CI report wakes the agent for an ordinary run, not a disposition repair; the backstop goes once that run is going", async (t) => {
  const env = await watchdogEnv(t);
  const w = waitingOnCi(env);
  await reported(env, w);
  assert.equal((env.db.dispositionRepairs ?? []).length, 0, "the monitor stood when the wake was queued: no repair");
  const [wake, ...more] = wakes(env, w.issue);
  assert.equal(more.length, 0);
  assert.equal(wake.reason, "issue_commented", "the report's own wake");
  assert.equal(policyPatches(env.db, w.issue).length, 1, "only the backstop's scheduling so far");

  start(env, w.issue);
  env.later(1);
  await env.watchdog.tick();
  assert.equal(w.issue.executionState.monitor.status, "cleared", "cleared under the running run");
  assert.deepEqual(policyPatches(env.db, w.issue).at(-1).body, { executionPolicy: { stages: w.stages } });
  assert.equal((env.db.dispositionRepairs ?? []).length, 0, "a run going is a live path: still no repair");
  assert.equal(helperComments(env.db, w.issue).length, 1);
});

test("the same on an issue whose earlier hold behind a suppressed durable-wait repair was released", async (t) => {
  const env = await watchdogEnv(t);
  // Earlier: a repair Paperclip suppressed (durable_wait) held the issue; the hold was
  // released, and the continuation ran and ended waiting on CI again.
  const w = waitingOnCi(env, {
    history: [{
      runId: uuid(), status: "cancelled", errorCode: "legacy_disposition_repair_suppressed", error: "Disposition repair suppressed: durable_wait",
      createdAt: minutesAgo(90), startedAt: minutesAgo(80), finishedAt: minutesAgo(80),
    }],
  });
  await reported(env, w);
  assert.equal((env.db.dispositionRepairs ?? []).length, 0);
  assert.equal(wakes(env, w.issue)[0].reason, "issue_commented");
  start(env, w.issue);
  env.later(1);
  await env.watchdog.tick();
  assert.equal(w.issue.executionState.monitor.status, "cleared");
  assert.equal((env.db.dispositionRepairs ?? []).length, 0);
});

test("a run that has already ended when the watchdog looks: its backstop is cleared then, and Paperclip's guard judges that run", async (t) => {
  const env = await watchdogEnv(t);
  const w = waitingOnCi(env);
  await reported(env, w);
  start(env, w.issue, "succeeded");
  env.later(1);
  await env.watchdog.tick();
  assert.equal(w.issue.executionState.monitor.status, "cleared");
  assert.ok(env.logs.some((l) => l.msg === "watchdog: cleared the monitor of a reported CI run" && l.reason === "the agent's run for the report has ended"));
  const [repair, ...more] = env.db.dispositionRepairs ?? [];
  assert.equal(more.length, 0);
  assert.equal(repair.withComment, false, "a repair of the agent's own new run, with no report folded into it");
});

test("a run that ended waiting on a newer run still going: the backstop moves to it in one step, never cleared in between", async (t) => {
  const env = await watchdogEnv(t);
  const w = waitingOnCi(env);
  await reported(env, w);
  start(env, w.issue, "succeeded");
  const NEXT = "https://github.com/org/app/actions/runs/30498209999";
  env.db.comments.push({ issueId: w.issue.id, identifier: w.issue.identifier, body: `Fixed the test. Waiting on ${NEXT}.`, authorAgentId: w.carla.id, createdAt: new Date(env.clock.now).toISOString() });
  env.gh.runs["org/app"][30498209999] = { ...w.run, id: 30498209999, status: "in_progress", conclusion: null, html_url: NEXT };
  env.later(1);
  await env.watchdog.tick();
  const after = policyPatches(env.db, w.issue).slice(1);
  assert.equal(after.length, 1);
  assert.match(after[0].body.executionPolicy.monitor.notes, /30498209999/, "moved, not cleared");
  assert.equal(w.issue.executionState.monitor.status, "scheduled");
  assert.equal((env.db.dispositionRepairs ?? []).length, 0);
  env.later(1);
  await env.watchdog.tick();
  assert.ok(!env.state.nudges.has(`ci-clear:${w.issue.id}`), "the record goes with the old monitor");
});

test("no run for the report: the backstop is brought forward to a stall window once, and stays", async (t) => {
  const env = await watchdogEnv(t);
  const w = waitingOnCi(env);
  await reported(env, w);
  const scheduledAt = Date.parse(w.issue.executionState.monitor.nextCheckAt);
  wakes(env, w.issue).forEach((r) => Object.assign(r, { status: "cancelled", finishedAt: new Date(env.clock.now).toISOString() })); // the wake never started
  env.later(1);
  await env.watchdog.tick();
  assert.equal(Date.parse(w.issue.executionState.monitor.nextCheckAt), scheduledAt, "not before a stall window");
  env.later(3);
  await env.watchdog.tick();
  const next = Date.parse(w.issue.executionState.monitor.nextCheckAt);
  assert.ok(next < scheduledAt && next <= env.clock.now + 180_000, "due a stall window from now");
  assert.equal(w.issue.executionState.monitor.status, "scheduled", "still a live path: it is the safety net");
  env.later(1);
  await env.watchdog.tick();
  assert.equal(policyPatches(env.db, w.issue).length, 2, "once");
});

test("an issue moved to review after the report has the backstop cleared; a dry run reports nothing and clears nothing", async (t) => {
  const env = await watchdogEnv(t);
  const w = waitingOnCi(env);
  await reported(env, w);
  w.issue.status = "in_review";
  w.issue.updatedAt = new Date(env.clock.now).toISOString();
  env.later(1);
  await env.watchdog.tick();
  assert.equal(w.issue.executionState.monitor.status, "cleared");

  const dry = await watchdogEnv(t, { DRY_RUN: "true" });
  const d = waitingOnCi(dry);
  await dry.watchdog.tick();
  dry.later(4);
  finish(dry, d.run);
  await dry.watchdog.tick();
  assert.equal(helperComments(dry.db, d.issue).length + dry.db.patches.length, 0);
});

// ---------------------------------------------------------------- 2. a report's wake that ended in recovery

// What the three cases showed: the report's wake ran as a repair, the agent's attempt to
// hand the issue back was refused, and it parked the issue for the board.
// Three minutes on, it settled two minutes ago.
function endedInRecovery(env, w, { where = "approval", card = true, code = "disposition_recovery_retry_stale", at = 2 } = {}) {
  env.later(3);
  const when = new Date(env.clock.now - at * 60_000).toISOString();
  // The report's wake ran as Paperclip's repair, its last attempt (counted on the run).
  wakes(env, w.issue).forEach((r) => Object.assign(r, {
    status: "succeeded", startedAt: when, finishedAt: when,
    contextSnapshot: { wakeReason: "issue_disposition_repair", legacyDispositionEpisode: { id: "episode-1", attempt: 2, maxAttempts: 2 } },
  }));
  const { issue, carla } = w;
  issue.executionPolicy = { stages: w.stages };
  issue.executionState = null;
  env.db.comments.push({
    issueId: issue.id, identifier: issue.identifier, authorAgentId: carla.id, createdAt: when,
    body: `The owner retry returned to recovery mode, and the recovery resolve failed with \`${code}\` (409). Saved a request to restore normal execution.`,
  });
  const asked = card ? boardCard(env.db, issue, { createdByAgentId: carla.id, at: when, prompt: "Please restore normal execution." }) : null;
  if (where === "approval") {
    Object.assign(issue, {
      status: "in_review", assigneeAgentId: null, assigneeUserId: ids.user,
      executionState: { status: "pending", currentStageType: "approval", currentParticipant: { type: "user", userId: ids.user, agentId: null }, returnAssignee: { type: "agent", agentId: carla.id, userId: null } },
    });
  } else if (where === "blocked") {
    issue.status = "blocked";
    env.db.comments.push({
      issueId: issue.id, identifier: issue.identifier, createdAt: when,
      body: "Paperclip exhausted the bounded original-owner disposition repair without a durable source-state change.\n\n- Attempts: 2/2\n- Terminal reason: `unchanged_source_state_exhausted`\n- Recovery owner: board",
    });
  } else issue.status = where;
  issue.updatedAt = when;
  return asked;
}

test("parked at the board's approval stage after the repair: back to the agent (changes requested) once, naming the run and the card", async (t) => {
  const env = await watchdogEnv(t);
  const w = waitingOnCi(env);
  await reported(env, w);
  const card = endedInRecovery(env, w);
  await env.watchdog.tick();
  const restore = env.db.patches.filter((p) => p.issueId === w.issue.id && p.body.status).at(-1);
  assert.equal(restore.body.status, "in_progress");
  assert.ok(!("assigneeAgentId" in restore.body), "the stage's own return to the agent");
  assert.equal(w.issue.status, "in_progress");
  assert.equal(w.issue.assigneeAgentId, w.carla.id);
  const text = restore.body.comment;
  assert.ok(text.startsWith(`[@Carla](agent://${w.carla.id}) normal execution is restored.`));
  assert.match(text, /CI run 30498202022, which finished with \*\*success\*\*/);
  assert.match(text, /`disposition_recovery_retry_stale`/);
  assert.match(text, new RegExp(`Your card ${card.id.slice(0, 8)} needs no answer: withdraw it\\.`));
  assert.match(text, /_Paperclip Helper watchdog\._$/);
  assert.deepEqual(env.db.dismissals.map((d) => d.itemKey), [`attention:interaction:${card.id}`]);
  assert.equal(env.watchdog.stats.ciLoopsRestored, 1);

  for (let i = 0; i < 3; i += 1) {
    env.later(4);
    await env.watchdog.tick();
  }
  assert.equal(env.db.patches.filter((p) => p.issueId === w.issue.id && p.body.status).length, 1, "once");
});

test("blocked after the repair ran out of attempts: back to in progress with the restore guard, assigned to the agent, and not blocked again", async (t) => {
  const env = await watchdogEnv(t);
  const w = waitingOnCi(env);
  await reported(env, w, "failure");
  endedInRecovery(env, w, { where: "blocked", card: false, code: "unchanged_source_state_exhausted" });
  await env.watchdog.tick();
  const restore = env.db.patches.filter((p) => p.issueId === w.issue.id && p.body.status).at(-1);
  assert.deepEqual({ status: restore.body.status, assigneeAgentId: restore.body.assigneeAgentId }, { status: "in_progress", assigneeAgentId: w.carla.id });
  assert.ok(restore.body.executionPolicy.monitor.notes.startsWith(RESTORE_GUARD_MARK));
  assert.deepEqual(restore.body.executionPolicy.stages, w.stages, "the stages are kept");
  assert.equal(w.issue.status, "in_progress");
  assert.equal(env.db.reEscalations, undefined);
  assert.match(restore.body.comment, /finished with \*\*failure\*\*.*look at its failed jobs/s);
  assert.doesNotMatch(restore.body.comment, /card/);
});

test("blocked under Paperclip's escalation: restored once, by the escalation's restore (the blocked-issues pass), not twice", async (t) => {
  const env = await watchdogEnv(t);
  const w = waitingOnCi(env);
  await reported(env, w);
  endedInRecovery(env, w, { where: "blocked", card: false, code: "unchanged_source_state_exhausted" });
  env.gh.pulls["org/app"] = [pull(188, { head: { ref: "acm-192", sha: "c0de12341" } })];
  env.db.recoveryActions[w.issue.id] = {
    id: uuid(), kind: "deliberate_wait_without_target", status: "active", ownerType: "board", returnOwnerAgentId: w.carla.id,
    wakePolicy: { type: "board_escalation", reason: "unchanged_source_state_exhausted" }, evidence: { terminalReason: "unchanged_source_state_exhausted", sourceAttemptCount: 2 },
  };
  await env.watchdog.tick();
  assert.equal(env.db.patches.filter((p) => p.issueId === w.issue.id && p.body.status).length, 0, "not this check's: quiet a stall window first");
  env.later(2);
  await env.watchdog.tick();
  const restores = env.db.patches.filter((p) => p.issueId === w.issue.id && p.body.status);
  assert.equal(restores.length, 1);
  assert.equal(restores[0].body.status, "in_progress");
  assert.match(restores[0].body.comment, /after 2 disposition repairs .*PR #188 \(.*\) is open\. Its latest CI run, ci run 30498202022 \(.*\), finished with \*\*success\*\*/s);
  assert.ok(env.logs.some((l) => l.msg === "watchdog: restored normal execution after Paperclip's disposition repair ran out"));
  assert.ok(!env.logs.some((l) => l.msg === "watchdog: restored normal execution after a CI report's wake ended in recovery"));
});

test("left alone: in review without a card, a code from before the report, a run still going, another owner, or a dry run", async (t) => {
  const restores = (env, w) => env.db.patches.filter((p) => p.issueId === w.issue.id && p.body.status).length;

  const handedOn = await watchdogEnv(t);
  const a = waitingOnCi(handedOn);
  await reported(handedOn, a);
  endedInRecovery(handedOn, a, { card: false });
  await handedOn.watchdog.tick();
  assert.equal(restores(handedOn, a), 0, "in review without asking the board: perhaps handed on properly");

  const earlier = await watchdogEnv(t);
  const b = waitingOnCi(earlier);
  // The code in a comment from before the report: not the report's wake.
  earlier.db.comments.unshift({ issueId: b.issue.id, identifier: b.issue.identifier, authorAgentId: b.carla.id, createdAt: minutesAgo(30), body: "The resolve failed with `disposition_recovery_retry_stale`." });
  await reported(earlier, b);
  earlier.later(3);
  boardCard(earlier.db, b.issue, { createdByAgentId: b.carla.id, at: new Date(earlier.clock.now - 60_000).toISOString() });
  Object.assign(b.issue, { status: "in_review", updatedAt: minutesAgo(5) });
  await earlier.watchdog.tick();
  assert.equal(restores(earlier, b), 0);

  const busy = await watchdogEnv(t);
  const c = waitingOnCi(busy);
  await reported(busy, c);
  endedInRecovery(busy, c);
  busy.db.issueRuns[c.issue.id].unshift({ runId: uuid(), agentId: c.carla.id, status: "scheduled_retry", createdAt: minutesAgo(1) });
  busy.later(3);
  await busy.watchdog.tick();
  assert.equal(restores(busy, c), 0, "Paperclip's next repair is on its way");

  const other = await watchdogEnv(t);
  const d = waitingOnCi(other);
  await reported(other, d);
  endedInRecovery(other, d, { where: "blocked" });
  d.issue.assigneeAgentId = uuid();
  other.later(3);
  await other.watchdog.tick();
  assert.equal(restores(other, d), 0, "someone else's now");

  const dry = await watchdogEnv(t);
  const e = waitingOnCi(dry);
  await reported(dry, e);
  endedInRecovery(dry, e);
  dry.ctx.config.dryRun = true;
  dry.later(3);
  await dry.watchdog.tick();
  assert.equal(restores(dry, e), 0);
  assert.ok(dry.logs.some((l) => l.msg === "watchdog: would restore normal execution after a CI report's wake ended in recovery (dry run)"));
});

test("back in recovery after the one restore: the board is told once and the issue left", async (t) => {
  const env = await watchdogEnv(t);
  const w = waitingOnCi(env);
  await reported(env, w);
  endedInRecovery(env, w);
  await env.watchdog.tick();
  assert.equal(env.watchdog.stats.ciLoopsRestored, 1);

  env.later(1);
  endedInRecovery(env, w);
  for (let i = 0; i < 3; i += 1) {
    env.later(4);
    await env.watchdog.tick();
  }
  assert.equal(env.db.patches.filter((p) => p.issueId === w.issue.id && p.body.status).length, 1, "not restored twice");
  const notes = env.logs.filter((l) => l.msg === "watchdog: a note for the board" && /ended in Paperclip's disposition repair again/.test(l.text));
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /^ACM-192: .*run 30498202022.*Left to you: a plain move to todo is blocked again at once .*Move it to in review if its work is done, or reassign it, with a comment; or, once you've looked, `pch recover ACM-192 --apply` restores Paperclip's escalation/s);
});
