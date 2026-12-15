// Watchdog 22 and release.mjs: the hold Paperclip puts on an issue after the board itself
// cancelled the run it was executing (a run left running with a lost process after a
// restart, say). The run did work, but cancelling it was already the board's decision, so
// the watchdog releases the hold and wakes the assignee rather than asking the board again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { minutesAgo, setup } from "./helpers.mjs";
import { ids, uuid } from "./fake-paperclip.mjs";
import { createWatchdog } from "../src/watchdog.mjs";
import { boardCancelled, defaultOutcome, holdFacts } from "../src/release.mjs";

const CAUSE = "legacy_execution_requires_reconciliation";
const MIN = 60_000;

async function env(t, extra = {}) {
  const clock = { now: Date.now() };
  const e = await setup({ env: { WATCHDOG_STALL_SEC: "180", WATCHDOG_NOTIFY_ISSUE: "ACM-1", ...extra }, now: () => clock.now });
  t.after(e.close);
  e.db.issues.push({ id: uuid(), identifier: "ACM-1", companyId: ids.company, status: "todo", title: "Board notes", updatedAt: minutesAgo(600) });
  return { ...e, clock, watchdog: createWatchdog(e.ctx, e.state), later: (min) => (clock.now += min * MIN) };
}

// Carla's run worked for 80 minutes, lost its process at a restart, and the board cancelled
// it `endedMin` ago from its page (POST /api/heartbeat-runs/:id/cancel, which stamps the
// board user on the run). Paperclip then held the issue for reconciliation behind it.
function cancelledHold(e, { endedMin = 5, by = "user", saved = 0, assignee = null, status = "blocked" } = {}) {
  const owner = { id: uuid(), companyId: ids.company, name: "Carla", status: "idle", adapterType: "claude_local" };
  e.db.agents.push(owner);
  const runId = uuid();
  const actionId = uuid();
  const finished = e.clock.now - endedMin * MIN;
  const issue = {
    id: uuid(), identifier: "ACM-50", companyId: ids.company, title: "Index rebuild", status, assigneeAgentId: (assignee ?? owner).id, updatedAt: new Date(finished).toISOString(),
    executionBlocker: { recoveryActionId: actionId, runId, agentId: owner.id, cause: CAUSE, runStatus: "cancelled", canContinue: false, canRetry: false, savedMessageCount: saved },
  };
  e.db.issues.push(issue);
  const run = {
    id: runId, companyId: ids.company, agentId: owner.id, status: "cancelled", errorCode: "cancelled", error: "Cancelled by a board operator",
    runtimeMode: "legacy", createdAt: new Date(finished - 81 * MIN).toISOString(), startedAt: new Date(finished - 80 * MIN).toISOString(), finishedAt: new Date(finished).toISOString(),
    processPid: 2147483646, processGroupId: null, usageJson: { inputTokens: 90_000, outputTokens: 6_000 },
    // As GET /api/heartbeat-runs/:id has it on 2026.1207.0; the issue's run list trims this
    // to the stop and timeout summary (the fake's listedRun) and withholds the error.
    resultJson: by
      ? {
        stopReason: "cancelled", timeoutFired: false, timeoutSource: null, timeoutConfigured: false, effectiveTimeoutSec: null,
        executionCancellation: { state: "requested" },
        cancelledByActorType: by, cancelledByUserId: ids.user, cancellation: { initiator: { type: by } },
      }
      : null,
    contextSnapshot: { issueId: issue.id, wakeReason: "issue_commented" },
  };
  e.db.heartbeatRuns.push(run);
  e.db.issueRuns[issue.id] = [{ runId, agentId: owner.id, status: "cancelled", errorCode: run.errorCode, createdAt: run.createdAt, startedAt: run.startedAt, finishedAt: run.finishedAt }];
  e.db.recoveryActions[issue.id] = { id: actionId, kind: "active_run_watchdog", cause: CAUSE, status: "active", ownerType: "board", sourceRunId: runId };
  if (saved) {
    e.db.queuedComments[issue.id] = {
      issueId: issue.id, queueId: uuid(), state: "deferred", targetRunId: null, revision: "rev-1", protocol: "legacy",
      entries: Array.from({ length: saved }, (_, i) => ({
        comment: { id: uuid(), body: `Board message ${i + 1}`, authorUserId: ids.user, authorAgentId: null, createdAt: new Date(finished + 30_000).toISOString() }, position: i,
      })),
    };
  }
  return { issue, owner, run, actionId };
}
// Watchdog 24 told the board about the run before the board cancelled it.
const reported = (e, run) => e.state.nudges.set(`detached-run:${run.id}`, { count: 1, at: e.clock.now, companyId: ids.company });
const notes = (e) => e.db.comments.filter((c) => c.identifier === "ACM-1");

test("boardCancelled: the board's cancel, stamped on the run, and nothing else", () => {
  const facts = (run, hold = {}) => ({
    issue: { id: "i1" }, hold: { cause: CAUSE, runId: "r1", ...hold },
    run: { id: "r1", status: "cancelled", detailRead: true, error: "Cancelled by a board operator", contextSnapshot: { issueId: "i1" }, ...run },
  });
  assert.equal(boardCancelled(facts({ resultJson: { cancelledByActorType: "user", cancelledByUserId: "u1" } })), true);
  assert.equal(boardCancelled(facts({ resultJson: { cancelledByActorType: "board" } })), true);
  assert.equal(boardCancelled(facts({ resultJson: null, error: "Cancelled by a board operator" })), true, "the message, when the result isn't shown");
  assert.equal(boardCancelled(facts({ resultJson: { cancelledByActorType: "user" }, error: "Cancelled by a board operator's subtree pause" })), false, "a subtree pause");
  assert.equal(boardCancelled(facts({ resultJson: { cancelledByActorType: "user" }, error: "Interrupted by a board comment", errorCode: "operator_interrupted" })), false, "a comment's interrupt");
  assert.equal(boardCancelled(facts({ resultJson: { cancelledByActorType: "user" }, error: "Interaction withdrawn by the board" })), false, "a withdrawn interaction");
  assert.equal(defaultOutcome(facts({ resultJson: { cancelledByActorType: "user" } })), "mixed", "it did work: what it did stays unverified");
  assert.equal(boardCancelled(facts({ resultJson: { cancelledByActorType: "agent" } })), false);
  assert.equal(boardCancelled(facts({ resultJson: null, error: "Cancelled due to agent pause", errorCode: "agent_paused" })), false);
  assert.equal(boardCancelled(facts({ status: "failed", resultJson: { cancelledByActorType: "user" } })), false);
  assert.equal(boardCancelled(facts({ detailRead: false, resultJson: { cancelledByActorType: "user" } })), false);
  assert.equal(boardCancelled(facts({ resultJson: { cancelledByActorType: "user" }, contextSnapshot: { issueId: "i2" } })), false, "another issue's run");
  assert.equal(boardCancelled(facts({ resultJson: { cancelledByActorType: "user" } }, { cause: "other" })), false);
});

test("holdFacts: the run's own error and result win over the issue's run list, which withholds them", async (t) => {
  const e = await env(t);
  const { issue, run } = cancelledHold(e, { endedMin: 10 });
  // The list's own row keys still come through.
  const lease = { status: "released", releasedAt: run.finishedAt, cleanupStatus: "done" };
  Object.assign(e.db.issueRuns[issue.id][0], { contextIssueId: issue.id, environmentLease: lease });
  const listed = await e.ctx.api.request("GET", `/api/issues/${issue.id}/runs`);
  assert.equal(listed[0].error, null, "the fake's run list withholds the error, as Paperclip's does");
  assert.equal(listed[0].resultJson.cancelledByActorType, undefined, "and trims the result");

  const facts = await holdFacts(e.ctx.api, issue.id);
  assert.equal(facts.run.error, "Cancelled by a board operator");
  assert.equal(facts.run.resultJson.cancelledByActorType, "user");
  assert.equal(facts.run.resultJson.cancellation.initiator.type, "user");
  assert.equal(facts.run.contextIssueId, issue.id);
  assert.deepEqual(facts.run.environmentLease, lease);
  assert.equal(facts.run.detailRead, true);
  assert.equal(boardCancelled(facts), true);
});

test("a hold behind a run the board cancelled (here one the watchdog reported left running) is released once, its actions unverified, and the assignee woken", async (t) => {
  const e = await env(t);
  const { issue, owner, run, actionId } = cancelledHold(e, { endedMin: 1 });
  reported(e, run);
  await e.watchdog.tick();
  assert.equal(e.db.resolutions?.length ?? 0, 0, "Paperclip's own sweep goes first (the stall window)");

  e.later(3);
  await e.watchdog.tick();
  assert.equal(e.db.resolutions.length, 1);
  const { body } = e.db.resolutions[0];
  assert.equal(body.actionId, actionId);
  assert.equal(body.executionReconciliation.runId, run.id);
  assert.equal(body.executionReconciliation.actionOutcome, "mixed");
  assert.match(body.executionReconciliation.outcomeEvidence, /^Run .* was cancelled by a board user after it ran 80 min\. What it did before it was cancelled is unverified; the assignee checks the workspace and branch before continuing\.$/);
  assert.match(body.resolutionNote, /^Released by Paperclip Helper's watchdog: the board cancelled run .*, so the decision Paperclip holds the issue for was already made\./);
  assert.equal(issue.executionBlocker, null);
  assert.equal(e.watchdog.stats.boardCancelledHolds, 1);
  assert.equal(e.watchdog.stats.releases, 1);
  const [note] = notes(e);
  assert.match(note.body, /^ACM-50: Paperclip holds every wake on this issue behind Carla's run .{8}, which the board cancelled after it ran 80 min/);
  assert.match(note.body, /The watchdog released it, recording what the run did as unverified \(the agent checks the branch\)\. Status now todo\./);

  // Nothing was saved behind the hold: if no run of Carla's has started 45 seconds on, one comment.
  e.clock.now += 60_000;
  await e.watchdog.tick();
  const told = e.db.comments.filter((c) => c.issueId === issue.id && /board cancelled/.test(c.body));
  assert.equal(told.length, 1);
  assert.match(told[0].body, new RegExp(`^\\[@Carla\\]\\(agent://${owner.id}\\)`));
  assert.match(told[0].body, /Paperclip held this issue behind a run of yours the board cancelled, and couldn't release the hold by itself\. The watchdog has released it\. What that run did before it was cancelled is unverified: check the workspace and the branch, then continue this issue\./);

  // Held again behind the same run: never twice.
  issue.executionBlocker = { recoveryActionId: actionId, runId: run.id, agentId: owner.id, cause: CAUSE, canRetry: false };
  issue.status = "blocked";
  for (let i = 0; i < 3; i += 1) {
    e.later(4);
    await e.watchdog.tick();
  }
  assert.equal(e.db.resolutions.length, 1);
});

test("any run cancelled from its page is released the same way, whether or not the watchdog reported it", async (t) => {
  const e = await env(t);
  const { issue } = cancelledHold(e, { endedMin: 10 });
  await e.watchdog.tick();
  assert.equal(e.db.resolutions.length, 1);
  assert.equal(e.db.resolutions[0].body.executionReconciliation.actionOutcome, "mixed");
  assert.equal(issue.executionBlocker, null);
  assert.equal(notes(e).filter((n) => /you cancelled/.test(n.body)).length, 0, "no waiting note");
  e.clock.now += 60_000;
  await e.watchdog.tick();
  assert.equal(e.db.comments.filter((c) => c.issueId === issue.id && /board cancelled/.test(c.body)).length, 1, "the agent is asked to check its branch and continue");
});

test("saved messages are delivered with the release", async (t) => {
  const e = await env(t);
  const { issue } = cancelledHold(e, { endedMin: 10, saved: 2 });
  await e.watchdog.tick();
  assert.equal(e.db.resolutions.length, 1);
  assert.equal(e.db.interrupts.length, 1);
  assert.equal(issue.executionBlocker, null);
  assert.match(notes(e)[0].body, /and delivered 2 saved messages to Carla/);
});

test("left as before: a run the board didn't cancel, the switch off, or anything in the way", async (t) => {
  // An agent's own cancel, or none recorded: reported an hour after it ended, as before.
  const plain = await env(t);
  cancelledHold(plain, { endedMin: 61, by: "agent" });
  plain.db.heartbeatRuns.at(-1).error = "Cancelled";
  await plain.watchdog.tick();
  assert.equal(plain.db.resolutions?.length ?? 0, 0);
  assert.match(notes(plain)[0]?.body ?? "", /That is for a person to judge, so the watchdog leaves it/);

  const off = await env(t, { WATCHDOG_BOARD_CANCELLED_HOLDS: "false" });
  cancelledHold(off, { endedMin: 61 });
  await off.watchdog.tick();
  assert.equal(off.db.resolutions?.length ?? 0, 0);
  assert.match(notes(off)[0]?.body ?? "", /That is for a person to judge/);

  // Hold releases off: reported as before, not the waiting note.
  const holdsOff = await env(t, { WATCHDOG_RELEASE_HOLDS: "false" });
  cancelledHold(holdsOff, { endedMin: 61 });
  await holdsOff.watchdog.tick();
  assert.match(notes(holdsOff)[0]?.body ?? "", /That is for a person to judge/);

  const other = await env(t);
  const gilfoyle = { id: uuid(), companyId: ids.company, name: "Gilfoyle", status: "idle", adapterType: "claude_local" };
  other.db.agents.push(gilfoyle);
  const { issue } = cancelledHold(other, { endedMin: 10, assignee: gilfoyle, saved: 1 });
  await other.watchdog.tick();
  other.later(4);
  await other.watchdog.tick();
  assert.equal(other.db.resolutions?.length ?? 0, 0);
  const told = notes(other).filter((n) => /The watchdog won't release it/.test(n.body));
  assert.equal(told.length, 1, "told once");
  assert.match(told[0].body, /another agent's than the assignee's/);
  assert.ok(issue.executionBlocker);

  const dry = await env(t, { DRY_RUN: "true" });
  cancelledHold(dry, { endedMin: 10, saved: 1 });
  await dry.watchdog.tick();
  assert.equal(dry.db.resolutions?.length ?? 0, 0);
  assert.ok(dry.logs.some((l) => /would release a hold behind a run the board cancelled \(dry run\)/.test(l.msg)));
});

test("pch why says the board cancelled the held run, and that the watchdog releases it", async (t) => {
  const { captureOutput } = await import("./helpers.mjs");
  const cmd = await import("../src/commands.mjs");
  const e = await env(t);
  cancelledHold(e, { endedMin: 10 });
  const why = (await captureOutput(() => cmd.why(e.ctx, "ACM-50"))).join("\n");
  assert.match(why, /Held run was cancelled by the board: Carla's run .{8}, after it ran 80 min\./);
  assert.match(why, /Cancelling the run was already your decision; what it did before then is unverified\./);
  assert.match(why, /records what the run did as unverified/);
  assert.match(why, /WATCHDOG_BOARD_CANCELLED_HOLDS/);
});
