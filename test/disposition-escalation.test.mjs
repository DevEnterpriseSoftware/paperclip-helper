// Paperclip's disposition repair that ran out of attempts, on any issue (the blocked-issues
// pass, 6, with 11's restoreEscalation), and the issue an agent leaves in todo while it waits on CI
// (11's backstop pass, raiseFromTodo).

import { test } from "node:test";
import assert from "node:assert/strict";
import { minutesAgo, setup } from "./helpers.mjs";
import { ids, uuid } from "./fake-paperclip.mjs";
import { pull, startFakeGitHub } from "./fake-github.mjs";
import { createWatchdog } from "../src/watchdog.mjs";
import { BACKSTOP_MARK, dispositionEscalation, EXHAUSTED, RESTORE_GUARD_MARK } from "../src/ci-runs.mjs";

async function watchdogEnv(t, extra = {}) {
  const gh = await startFakeGitHub();
  t.after(gh.close);
  const clock = { now: Date.now() };
  const env = await setup({
    env: { WATCHDOG_STALL_SEC: "180", GITHUB_TOKEN: gh.token, GITHUB_API: gh.url, GITHUB_REPOS: "org/app", WATCHDOG_NOTIFY_ISSUE: "ACM-1", ...extra },
    now: () => clock.now,
  });
  t.after(env.close);
  env.db.simulateWakes = true;
  env.db.dispositionGuard = true;
  env.db.spentRepairs = true;
  env.db.issues.push({ id: uuid(), identifier: "ACM-1", companyId: ids.company, status: "todo", updatedAt: minutesAgo(60) });
  return { ...env, gh, clock, watchdog: createWatchdog(env.ctx, env.state), later: (min) => (clock.now += min * 60_000) };
}

const RUN_ID = 40500000001;
const RUN_URL = `https://github.com/org/app/actions/runs/${RUN_ID}`;
const SHA = "feed57010";

// An agent opened PR #57, named the CI run it waits on and ended its run with the issue in
// todo. CI ran on.
function openedPr(env, { status = "todo", conclusion = null, running = conclusion === null, pr = {}, workProduct = true } = {}) {
  const dana = { id: uuid(), companyId: ids.company, name: "Dana", status: "idle" };
  env.db.agents.push(dana);
  const issue = { id: uuid(), identifier: "ACM-310", companyId: ids.company, status, assigneeAgentId: dana.id, updatedAt: minutesAgo(5) };
  env.db.issues.push(issue);
  if (workProduct) env.db.workProducts[issue.id] = [{ type: "pull_request", url: "https://github.com/org/app/pull/57" }];
  env.gh.pulls["org/app"] = [pull(57, { head: { ref: "acm-310", sha: SHA }, ...pr })];
  const run = {
    id: RUN_ID, name: "ci", status: running ? "in_progress" : "completed", conclusion, run_attempt: 1, head_branch: "acm-310", head_sha: SHA,
    created_at: minutesAgo(40), updated_at: minutesAgo(running ? 1 : 30), html_url: RUN_URL, pull_requests: [{ number: 57 }], jobs: conclusion === "failure" ? [{ name: "unit", conclusion: "failure" }] : [],
  };
  env.gh.runs["org/app"] = { [run.id]: run };
  env.db.comments.push({ issueId: issue.id, identifier: issue.identifier, authorAgentId: dana.id, createdAt: minutesAgo(40), body: `Opened PR #57. Waiting on ${RUN_URL}.` });
  env.db.issueRuns[issue.id] = [{ runId: uuid(), agentId: dana.id, status: "succeeded", createdAt: minutesAgo(60), startedAt: minutesAgo(60), finishedAt: minutesAgo(40) }];
  return { dana, issue, run };
}

// Then Paperclip's two repairs ran, found nothing changed, and it blocked the issue for the board.
// The repairs' attempts are counted on their runs (a legacy run's episode): the last one's is spent.
function escalate(env, w, { reason = EXHAUSTED, at = 5 } = {}) {
  const when = minutesAgo(at);
  const episode = uuid();
  for (const n of [2, 1]) {
    w.issue.updatedAt = when;
    env.db.issueRuns[w.issue.id].unshift({
      runId: uuid(), agentId: w.dana.id, status: "succeeded", createdAt: minutesAgo(at + 10 * n), startedAt: minutesAgo(at + 10 * n), finishedAt: minutesAgo(at + 10 * n - 8),
      contextSnapshot: { wakeReason: "issue_disposition_repair", legacyDispositionEpisode: { id: episode, attempt: 3 - n, maxAttempts: 2 } },
    });
  }
  env.db.comments.push({ issueId: w.issue.id, identifier: w.issue.identifier, authorAgentId: w.dana.id, createdAt: minutesAgo(at + 2), body: "The recovery resolve failed with `disposition_recovery_retry_stale` (409). Leaving the issue as it is." });
  env.db.comments.push({
    issueId: w.issue.id, identifier: w.issue.identifier, createdAt: when,
    body: `Paperclip exhausted the bounded original-owner disposition repair without a durable source-state change.\n\n- Attempts: 2/2\n- Terminal reason: \`${reason}\`\n- Recovery owner: board`,
  });
  w.issue.status = "blocked";
  const action = {
    id: uuid(), kind: "deliberate_wait_without_target", cause: "deliberate_wait_without_target", status: "active", ownerType: "board",
    returnOwnerAgentId: w.dana.id, attemptCount: 2, nextAction: "The agent stopped without saying what happens next with this task.",
    wakePolicy: { type: "board_escalation", reason, preservesSourceAssignee: true },
    evidence: { terminalReason: reason, sourceAttemptCount: 2, sourceMaxAttempts: 2, routingPolicy: "board_escalation_no_takeover_v1" },
  };
  env.db.recoveryActions[w.issue.id] = action;
  return action;
}

const statusPatches = (env, issue) => env.db.patches.filter((p) => p.issueId === issue.id && p.body.status);

// ---------------------------------------------------------------- 1. the escalation, on any issue

test("the escalation is recognised by its board action, its wake policy and its reason", () => {
  const action = { kind: "deliberate_wait_without_target", ownerType: "board", wakePolicy: { type: "board_escalation", reason: EXHAUSTED } };
  assert.equal(dispositionEscalation(action), true);
  assert.equal(dispositionEscalation({ ...action, wakePolicy: { type: "board_escalation" }, evidence: { terminalReason: EXHAUSTED } }), true);
  assert.equal(dispositionEscalation({ ...action, wakePolicy: { type: "board_escalation", reason: "owner_not_invokable" } }), false, "the owner can't run: a status change fixes nothing");
  assert.equal(dispositionEscalation({ ...action, ownerType: "agent", wakePolicy: { type: "bounded_owner_disposition_repair" } }), false, "still the agent's repair");
  assert.equal(dispositionEscalation({ ...action, kind: "stranded_assigned_issue" }), false);
  assert.equal(dispositionEscalation(null), false);
});

test("Paperclip blocks a plain move to todo again at once while the agent's last run is a spent repair (the fake, as 2026.1117.0)", async (t) => {
  const env = await watchdogEnv(t);
  const w = openedPr(env, { conclusion: "success" });
  escalate(env, w);
  await env.ctx.api.request("PATCH", `/api/issues/${w.issue.id}`, { status: "todo", assigneeAgentId: w.dana.id, comment: "Please continue." });
  assert.equal(w.issue.status, "blocked", "blocked again before the comment's wake");
  assert.deepEqual(env.db.reEscalations, [w.issue.id]);
  assert.equal((env.db.issueRuns[w.issue.id] ?? []).filter((r) => r.status === "queued").length, 1, "the wake is queued behind the block");
});

test("an issue the Helper never reported on, blocked when its repair ran out: back to in progress once, with the restore guard, naming the PR, its CI run and the result", async (t) => {
  const env = await watchdogEnv(t);
  const w = openedPr(env, { conclusion: "success" });
  escalate(env, w);
  await env.watchdog.tick();
  const [restore, ...more] = statusPatches(env, w.issue);
  assert.equal(more.length, 0);
  assert.deepEqual({ status: restore.body.status, assigneeAgentId: restore.body.assigneeAgentId }, { status: "in_progress", assigneeAgentId: w.dana.id });
  assert.ok(restore.body.executionPolicy.monitor.notes.startsWith(RESTORE_GUARD_MARK), "a monitor in the same PATCH");
  assert.equal(restore.body.executionPolicy.monitor.recoveryPolicy, "wake_owner");
  assert.equal(env.db.reEscalations, undefined, "not blocked again: the monitor is a wait Paperclip's recovery leaves alone");
  const text = restore.body.comment;
  assert.ok(text.startsWith(`[@Dana](agent://${w.dana.id}) normal execution is restored. Paperclip blocked this issue for the board after 2 disposition repairs (\`${EXHAUSTED}\`)`));
  assert.match(text, /PR #57 \(https:\/\/github\.com\/org\/app\/pull\/57\) is open\. Its latest CI run, ci run 40500000001 \(.*\), finished with \*\*success\*\*\./);
  assert.match(text, /if the PR is ready, hand it on for review/);
  assert.match(text, /Don't call Paperclip's recovery API for this\.\n\n_Paperclip Helper watchdog\._$/);
  assert.equal(w.issue.status, "in_progress");
  assert.equal(w.issue.executionState.monitor.status, "scheduled");
  assert.equal((env.db.issueRuns[w.issue.id] ?? []).filter((r) => r.status === "queued").length, 1, "the comment's wake: an ordinary run");
  assert.equal(env.watchdog.stats.ciLoopsRestored, 1);
  const line = env.logs.find((l) => l.msg === "watchdog: restored normal execution after Paperclip's disposition repair ran out");
  assert.deepEqual({ pr: line.pr, ciRun: line.ciRun, conclusion: line.conclusion, to: line.to, monitor: line.monitor }, { pr: "org/app#57", ciRun: RUN_ID, conclusion: "success", to: "in_progress", monitor: "restore guard" });
  assert.ok(!env.logs.some((l) => l.msg === "watchdog: Paperclip's recovery parked the issue and it needs a board decision"), "not reported as a board decision");

  // Blocked again for the same escalation (the action still active): not restored twice.
  w.issue.status = "blocked";
  w.issue.updatedAt = minutesAgo(5);
  env.later(4);
  await env.watchdog.tick();
  assert.equal(statusPatches(env, w.issue).length, 1, "once per escalation");
});

test("at a board approval stage it goes back to the agent (changes requested); a failed run, one still going, a merged PR and no PR each get their next step", async (t) => {
  const staged = await watchdogEnv(t);
  const a = openedPr(staged, { conclusion: "failure" });
  escalate(staged, a);
  Object.assign(a.issue, {
    executionPolicy: { stages: [{ id: "s1", type: "approval", participants: [{ type: "user", userId: ids.user }] }] },
    executionState: { status: "pending", currentStageType: "approval", currentParticipant: { type: "user", userId: ids.user, agentId: null }, returnAssignee: { type: "agent", agentId: a.dana.id, userId: null } },
  });
  await staged.watchdog.tick();
  const [r1] = statusPatches(staged, a.issue);
  assert.equal(r1.body.status, "in_progress");
  assert.ok(!("assigneeAgentId" in r1.body), "the stage returns it to the agent");
  assert.ok(r1.body.executionPolicy.monitor.notes.startsWith(RESTORE_GUARD_MARK));
  assert.deepEqual(r1.body.executionPolicy.stages, a.issue.executionPolicy.stages, "the stages are kept");
  assert.match(r1.body.comment, /finished with \*\*failure\*\*\. Look at its failed jobs/);

  const going = await watchdogEnv(t);
  const b = openedPr(going);
  escalate(going, b);
  await going.watchdog.tick();
  const [r2] = statusPatches(going, b.issue);
  assert.match(r2.body.comment, /ci run 40500000001 \(.*\), is still running\. Leave the issue in progress, name that run in your comment and end your run/);
  assert.ok(r2.body.executionPolicy.monitor.notes.startsWith(`${BACKSTOP_MARK} for CI run ${RUN_URL}`), "the run's backstop, not the guard");
  assert.equal(going.state.nudges.get(`ci-backstop:${b.issue.id}`)?.run, `org/app#${RUN_ID}`, "the backstop pass's from here");
  assert.equal(going.state.nudges.get(`restore-guard:${b.issue.id}`), undefined);

  // A merged PR on an issue with no review stages: the agent can close it itself, so it is restored and told.
  const merged = await watchdogEnv(t);
  const c = openedPr(merged, { conclusion: "success", pr: { state: "closed", merged: true } });
  escalate(merged, c);
  await merged.watchdog.tick();
  const [r3] = statusPatches(merged, c.issue);
  assert.equal(r3.body.status, "in_progress");
  assert.match(r3.body.comment, /PR #57 \(.*\) is merged\. If that was this issue's work, finish the issue/);
  assert.doesNotMatch(r3.body.comment, /CI run/);

  const bare = await watchdogEnv(t, { GITHUB_TOKEN: "" });
  const d = openedPr(bare, { conclusion: "success" });
  escalate(bare, d);
  await bare.watchdog.tick();
  const [r4] = statusPatches(bare, d.issue);
  assert.equal(r4.body.status, "in_progress", "restored without a GitHub token too");
  assert.ok(r4.body.executionPolicy.monitor.notes.startsWith(RESTORE_GUARD_MARK));
  assert.match(r4.body.comment, /not a failure of your work\. Carry on from where you were\./);
});

test("the restore guard comes off once the agent's run for the restore has started, and is forgotten once it is gone", async (t) => {
  const env = await watchdogEnv(t);
  const w = openedPr(env, { conclusion: "success" });
  escalate(env, w);
  await env.watchdog.tick();
  assert.ok(env.state.nudges.get(`restore-guard:${w.issue.id}`));
  env.later(1);
  await env.watchdog.tick();
  assert.equal(policyPatches(env, w.issue).length, 1, "left while the run waits to start");

  const [wake] = (env.db.issueRuns[w.issue.id] ?? []).filter((r) => r.status === "queued");
  const at = new Date(env.clock.now).toISOString();
  Object.assign(wake, { status: "running", createdAt: at, startedAt: at });
  env.later(1);
  await env.watchdog.tick();
  const clear = policyPatches(env, w.issue).at(-1);
  assert.ok(clear.body.executionPolicy !== undefined && !clear.body.executionPolicy?.monitor, "the guard cleared");
  assert.equal(w.issue.executionState.monitor.status, "cleared");
  assert.equal(env.state.nudges.get(`restore-guard:${w.issue.id}`), undefined);
  assert.ok(env.logs.some((l) => l.msg === "watchdog: cleared its restore guard" && l.reason === "the agent's run for the restore has started"));
  assert.equal((env.db.dispositionRepairs ?? []).length, 0, "a run going: no disposition repair");

  // The agent replaced it with a monitor of its own: forgotten, left alone.
  const own = await watchdogEnv(t);
  const o = openedPr(own, { conclusion: "success" });
  escalate(own, o);
  await own.watchdog.tick();
  o.issue.executionState.monitor = { ...o.issue.executionState.monitor, notes: "Polling the deploy." };
  own.later(1);
  await own.watchdog.tick();
  assert.equal(own.state.nudges.get(`restore-guard:${o.issue.id}`), undefined);
  assert.equal(policyPatches(own, o.issue).length, 1, "not cleared: the agent's");
});

test("an escalated issue whose PR has merged: back to its approval stage without waking the agent, and the board is told to decide", async (t) => {
  const env = await watchdogEnv(t);
  const w = openedPr(env, { conclusion: "success", pr: { state: "closed", merged: true } });
  w.issue.executionPolicy = { stages: [{ id: "s1", type: "approval", participants: [{ type: "user", userId: ids.user }] }] };
  escalate(env, w);
  await env.watchdog.tick();
  assert.deepEqual(statusPatches(env, w.issue).map((p) => p.body), [{ status: "in_review" }]);
  assert.equal(w.issue.status, "in_review");
  assert.equal(w.issue.executionState.currentParticipant.userId, ids.user, "Paperclip's approval stage, waiting on the board");
  assert.equal((env.db.issueRuns[w.issue.id] ?? []).filter((r) => r.status === "queued").length, 0);
  const note = env.logs.find((l) => l.msg === "watchdog: a note for the board" && /has already merged/.test(l.text));
  assert.match(note.text, /^ACM-310: Paperclip blocked it for you after 2 disposition repairs .*PR #57 \(https:\/\/github\.com\/org\/app\/pull\/57\) has already merged, so Dana had nothing left to do\. .*It waits on your approval: approve it if the merge finished it \(`pch approve ACM-310`\)/s);
  assert.equal(env.watchdog.stats.ciLoopsRestored, 1);

  // Once per escalation.
  env.later(4);
  await env.watchdog.tick();
  assert.equal(statusPatches(env, w.issue).length, 1);
});

test("found through the run the agent named when the issue links no PR, and the latest run on the PR's head when the named one is older", async (t) => {
  const named = await watchdogEnv(t);
  const a = openedPr(named, { conclusion: "success", workProduct: false });
  escalate(named, a);
  await named.watchdog.tick();
  assert.match(statusPatches(named, a.issue)[0].body.comment, /PR #57 \(.*\) is open\. Its latest CI run, ci run 40500000001/);

  const pushed = await watchdogEnv(t);
  const b = openedPr(pushed, { conclusion: "success" });
  // The agent pushed again: the PR's head has a newer run, which failed.
  pushed.gh.pulls["org/app"][0].head.sha = "feed57020";
  pushed.gh.runs["org/app"][40500000077] = {
    id: 40500000077, name: "ci", status: "completed", conclusion: "failure", head_sha: "feed57020", created_at: minutesAgo(20), updated_at: minutesAgo(10),
    html_url: "https://github.com/org/app/actions/runs/40500000077", pull_requests: [{ number: 57 }], jobs: [],
  };
  escalate(pushed, b);
  await pushed.watchdog.tick();
  assert.match(statusPatches(pushed, b.issue)[0].body.comment, /ci run 40500000077 \(.*\), finished with \*\*failure\*\*/);
});

test("left to the board: another reason, a pending card, another owner, a held issue, and a dry run that says what it would do", async (t) => {
  const reason = await watchdogEnv(t);
  const a = openedPr(reason, { conclusion: "success" });
  escalate(reason, a, { reason: "owner_budget_blocked" });
  await reason.watchdog.tick();
  assert.equal(statusPatches(reason, a.issue).length, 0);
  assert.ok(reason.logs.some((l) => l.msg === "watchdog: Paperclip's recovery parked the issue and it needs a board decision"), "reported as before");

  const card = await watchdogEnv(t);
  const b = openedPr(card, { conclusion: "success" });
  escalate(card, b);
  card.db.interactions[b.issue.id] = [{ id: uuid(), issueId: b.issue.id, kind: "ask_user_questions", status: "pending", createdByAgentId: b.dana.id, addresseeAgentId: null, createdAt: minutesAgo(8) }];
  await card.watchdog.tick();
  assert.equal(statusPatches(card, b.issue).length, 0, "a question waits on someone");

  const other = await watchdogEnv(t);
  const c = openedPr(other, { conclusion: "success" });
  const action = escalate(other, c);
  action.returnOwnerAgentId = uuid();
  await other.watchdog.tick();
  assert.equal(statusPatches(other, c.issue).length, 0);

  const held = await watchdogEnv(t);
  const d = openedPr(held, { conclusion: "success" });
  escalate(held, d);
  d.issue.executionBlocker = { cause: "legacy_execution_requires_reconciliation", runId: uuid(), recoveryActionId: uuid() };
  await held.watchdog.tick();
  assert.equal(statusPatches(held, d.issue).length, 0, "a hold is 7's or 22's");

  const dry = await watchdogEnv(t, { DRY_RUN: "true" });
  const e = openedPr(dry, { conclusion: "success" });
  escalate(dry, e);
  await dry.watchdog.tick();
  await dry.watchdog.tick();
  assert.equal(dry.db.patches.length, 0);
  assert.equal(dry.logs.filter((l) => l.msg === "watchdog: would restore normal execution after Paperclip's disposition repair ran out (dry run)").length, 1);
});

test("escalated again within a day of its restore: the board is told once and the issue left", async (t) => {
  const env = await watchdogEnv(t);
  const w = openedPr(env, { conclusion: "success" });
  escalate(env, w);
  await env.watchdog.tick();
  assert.equal(statusPatches(env, w.issue).length, 1);

  // The agent's next runs also ended without a next step: a new escalation, a new action.
  env.later(30);
  for (const r of env.db.issueRuns[w.issue.id]) if (r.status === "queued") Object.assign(r, { status: "succeeded", startedAt: minutesAgo(25), finishedAt: minutesAgo(20) });
  delete env.db.recoveryActions[w.issue.id];
  escalate(env, w, { at: 1 });
  for (let i = 0; i < 3; i += 1) {
    env.later(4);
    await env.watchdog.tick();
  }
  assert.equal(statusPatches(env, w.issue).length, 1, "not restored twice");
  const notes = env.logs.filter((l) => l.msg === "watchdog: a note for the board" && /again after its disposition repair ran out/.test(l.text));
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /^ACM-310: Paperclip blocked it for you again .*less than a day after the watchdog restored normal execution once/);
});

// ---------------------------------------------------------------- 2. left in todo while CI runs

const policyPatches = (env, issue) => env.db.patches.filter((p) => p.issueId === issue.id && p.body.executionPolicy !== undefined);

test("an issue left in todo while its CI run goes: moved to in progress with the backstop in one PATCH, and the report wakes an ordinary run", async (t) => {
  const env = await watchdogEnv(t);
  const w = openedPr(env);
  await env.watchdog.tick();
  const [raise, ...more] = policyPatches(env, w.issue);
  assert.equal(more.length, 0);
  assert.equal(raise.body.status, "in_progress");
  assert.ok(raise.body.executionPolicy.monitor.notes.startsWith("Paperclip Helper CI backstop for CI run " + RUN_URL));
  assert.ok(!("comment" in raise.body), "nobody is woken");
  assert.equal(w.issue.status, "in_progress");
  assert.equal(w.issue.executionState.monitor.status, "scheduled", "the issue's live path");
  assert.equal(env.watchdog.stats.ciBackstops, 1);
  assert.equal(env.watchdog.stats.ciBackstopsRaised, 1);
  assert.ok(env.logs.some((l) => l.msg === "watchdog: moved an issue left in todo to in progress, with a CI backstop monitor" && l.pr === 57));
  assert.equal((env.db.issueRuns[w.issue.id] ?? []).filter((r) => r.status === "queued").length, 0);

  // CI finishes: the usual report, the backstop left standing under it.
  env.later(4);
  Object.assign(w.run, { status: "completed", conclusion: "success", updated_at: new Date(env.clock.now).toISOString() });
  await env.watchdog.tick();
  const reports = env.db.comments.filter((c) => c.issueId === w.issue.id && !c.authorAgentId);
  assert.equal(reports.length, 1);
  assert.match(reports[0].body, /finished .* with \*\*success\*\*/);
  const wakes = (env.db.issueRuns[w.issue.id] ?? []).filter((r) => r.status === "queued");
  assert.deepEqual(wakes.map((r) => r.reason), ["issue_commented"]);
  assert.equal((env.db.dispositionRepairs ?? []).length, 0, "no disposition repair");
});

test("under the agent's own disposition repair it is raised too; under an ordinary run it waits for that run to end", async (t) => {
  const repair = await watchdogEnv(t);
  const a = openedPr(repair);
  const run = { id: uuid(), companyId: ids.company, agentId: a.dana.id, status: "running", contextSnapshot: { issueId: a.issue.id, wakeReason: "issue_disposition_repair" }, createdAt: minutesAgo(1), startedAt: minutesAgo(1) };
  run.runId = run.id;
  repair.db.heartbeatRuns.push(run);
  repair.db.issueRuns[a.issue.id].unshift(run);
  await repair.watchdog.tick();
  assert.equal(a.issue.status, "in_progress");
  assert.ok(repair.logs.some((l) => l.msg === "watchdog: moved an issue left in todo to in progress, with a CI backstop monitor" && l.underRepair?.[0] === run.id));

  const ordinary = await watchdogEnv(t);
  const b = openedPr(ordinary);
  const own = { id: uuid(), companyId: ids.company, agentId: b.dana.id, status: "running", contextSnapshot: { issueId: b.issue.id, wakeReason: "issue_commented" }, createdAt: minutesAgo(1), startedAt: minutesAgo(1) };
  own.runId = own.id;
  ordinary.db.heartbeatRuns.push(own);
  ordinary.db.issueRuns[b.issue.id].unshift(own);
  await ordinary.watchdog.tick();
  assert.equal(policyPatches(ordinary, b.issue).length, 0, "its run may still move the issue on");
  Object.assign(own, { status: "succeeded", finishedAt: new Date().toISOString() });
  ordinary.later(1);
  await ordinary.watchdog.tick();
  assert.equal(b.issue.status, "in_progress", "looked at again once it ended, with nothing else changed");
});

test("left in todo: a PR that isn't open, a run already finished, a latest comment naming no run, a held issue, and a dry run", async (t) => {
  const closed = await watchdogEnv(t);
  const a = openedPr(closed, { pr: { state: "closed" } });
  await closed.watchdog.tick();
  assert.equal(policyPatches(closed, a.issue).length, 0);

  const finished = await watchdogEnv(t);
  const b = openedPr(finished, { conclusion: "success" });
  await finished.watchdog.tick();
  assert.equal(policyPatches(finished, b.issue).length, 0, "the report is on its way");

  const moved = await watchdogEnv(t);
  const c = openedPr(moved);
  moved.db.comments.push({ issueId: c.issue.id, identifier: c.issue.identifier, authorAgentId: c.dana.id, createdAt: minutesAgo(2), body: "Picking up the review feedback next." });
  await moved.watchdog.tick();
  assert.equal(policyPatches(moved, c.issue).length, 0, "its latest comment names no run");

  const held = await watchdogEnv(t);
  const d = openedPr(held);
  d.issue.executionBlocker = { cause: "legacy_execution_requires_reconciliation", runId: uuid(), recoveryActionId: uuid() };
  await held.watchdog.tick();
  assert.equal(policyPatches(held, d.issue).length, 0);

  const dry = await watchdogEnv(t, { DRY_RUN: "true" });
  const e = openedPr(dry);
  await dry.watchdog.tick();
  assert.equal(dry.db.patches.length, 0);
  assert.ok(dry.logs.some((l) => l.msg === "watchdog: would move an issue left in todo to in progress, with a CI backstop monitor (dry run)"));
});

test("an agent that keeps putting the issue back in todo while the run goes: raised three times, then left to Paperclip with one warning", async (t) => {
  const env = await watchdogEnv(t);
  const w = openedPr(env);
  for (let i = 0; i < 5; i += 1) {
    // The agent's next run ends with the issue in todo again (which clears the monitor).
    Object.assign(w.issue, { status: "todo", executionPolicy: null, updatedAt: new Date(env.clock.now).toISOString() });
    env.db.comments.push({ issueId: w.issue.id, identifier: w.issue.identifier, authorAgentId: w.dana.id, createdAt: new Date(env.clock.now).toISOString(), body: `Still waiting on ${RUN_URL}.` });
    env.later(1);
    await env.watchdog.tick();
  }
  assert.equal(policyPatches(env, w.issue).length, 3);
  assert.equal(env.logs.filter((l) => l.msg === "watchdog: an issue keeps going back to todo while its CI run goes, or Paperclip keeps refusing the move; it is left to Paperclip").length, 1);
});

test("back in todo after its backstop came due while the run was still going: raised again, however often", async (t) => {
  const env = await watchdogEnv(t);
  const w = openedPr(env);
  for (let i = 0; i < 5; i += 1) {
    await env.watchdog.tick();
    assert.equal(w.issue.status, "in_progress", `raise ${i + 1}`);
    // The Helper was down when the monitor fired: the agent found CI still going, and left the issue in todo again.
    env.later(6 * 60 + 1);
    const at = new Date(env.clock.now).toISOString();
    Object.assign(w.issue, { status: "todo", executionPolicy: null, executionState: { monitor: { status: "triggered", nextCheckAt: null } }, updatedAt: at });
    env.db.comments.push({ issueId: w.issue.id, identifier: w.issue.identifier, authorAgentId: w.dana.id, createdAt: at, body: `Still waiting on ${RUN_URL}.` });
  }
  assert.equal(env.logs.filter((l) => l.level === "warn").length, 0);
});
