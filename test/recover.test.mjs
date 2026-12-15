// Recovery actions the board can't act on in Paperclip's UI. Paperclip's disposition repair that
// ran out of attempts (deliberate_wait_without_target, unchanged_source_state_exhausted) hands
// the board an active recovery action whose Decisions entry offers only "Open task", with no
// Retry on the issue. The board's way out is the API: POST /recovery-actions/resolve with
// outcome restored and the issue back to todo, after which Paperclip starts the assignee's run.
//
// - `pch recover ISSUE` shows the active recovery action; `--apply` resolves it that way.
// - The watchdog's note for such an escalation it leaves to the board names that command.
// - When 22 (or `pch release`) releases a hold on an issue that also has such an escalation
//   active (Paperclip keeps the hold from a reconciliation action even once that is resolved,
//   so both can stand), the escalation is restored with the release.

import { test } from "node:test";
import assert from "node:assert/strict";
import { captureOutput, minutesAgo, setup } from "./helpers.mjs";
import { ids, uuid } from "./fake-paperclip.mjs";
import { startFakeGitHub } from "./fake-github.mjs";
import { createWatchdog } from "../src/watchdog.mjs";
import * as cmd from "../src/commands.mjs";

const CAUSE = "legacy_execution_requires_reconciliation";
const EXHAUSTED = "unchanged_source_state_exhausted";
const MIN = 60_000;

async function recoverEnv(t, extra = {}) {
  const gh = await startFakeGitHub();
  t.after(gh.close);
  const clock = { now: Date.now() };
  const env = await setup({
    env: { WATCHDOG_STALL_SEC: "180", GITHUB_TOKEN: gh.token, GITHUB_API: gh.url, GITHUB_REPOS: "org/app", WATCHDOG_NOTIFY_ISSUE: "ACM-1", ...extra },
    now: () => clock.now,
  });
  t.after(env.close);
  env.db.simulateWakes = true;
  env.db.issues.push({ id: uuid(), identifier: "ACM-1", companyId: ids.company, status: "todo", updatedAt: minutesAgo(600) });
  return { ...env, gh, clock, watchdog: createWatchdog(env.ctx, env.state), later: (min) => (clock.now += min * MIN) };
}

// Dana's issue, blocked for the board after her disposition repairs ran out.
function escalated(env, { status = "blocked" } = {}) {
  const dana = { id: uuid(), companyId: ids.company, name: "Dana", status: "idle", adapterType: "claude_local" };
  env.db.agents.push(dana);
  const issue = { id: uuid(), identifier: "ACM-310", companyId: ids.company, title: "Upgrade the runtime", status, assigneeAgentId: dana.id, updatedAt: minutesAgo(30) };
  env.db.issues.push(issue);
  env.db.issueRuns[issue.id] = [{ runId: uuid(), agentId: dana.id, status: "succeeded", createdAt: minutesAgo(60), startedAt: minutesAgo(60), finishedAt: minutesAgo(40) }];
  const action = {
    id: uuid(), kind: "deliberate_wait_without_target", cause: "deliberate_wait_without_target", status: "active", ownerType: "board",
    returnOwnerAgentId: dana.id, attemptCount: 2, nextAction: "The agent stopped without saying what happens next with this task.",
    wakePolicy: { type: "board_escalation", reason: EXHAUSTED, preservesSourceAssignee: true },
    evidence: { terminalReason: EXHAUSTED, sourceAttemptCount: 2, sourceMaxAttempts: 2 },
  };
  env.db.recoveryActions[issue.id] = action;
  return { dana, issue, action };
}

const escalationResolves = (env) => (env.db.resolutions ?? []).filter((r) => !r.body.executionReconciliation);
const notes = (env) => env.db.comments.filter((c) => c.identifier === "ACM-1");

test("pch recover shows the active recovery action and what --apply does, and changes nothing", async (t) => {
  const env = await recoverEnv(t);
  const { action } = escalated(env);
  const text = (await captureOutput(() => cmd.recover(env.ctx, "ACM-310"))).join("\n");
  assert.match(text, /ACM-310: blocked, assigned to Dana/);
  assert.match(text, new RegExp(`Recovery action ${action.id.slice(0, 8)}: deliberate_wait_without_target, the board's \\(unchanged_source_state_exhausted, 2 attempts\\)`));
  assert.match(text, /Paperclip: The agent stopped without saying what happens next with this task\./);
  assert.match(text, /pch recover ACM-310 --apply/);
  assert.match(text, /resolves it as restored and moves the issue to todo: Paperclip then starts Dana's run/);
  assert.equal(escalationResolves(env).length, 0);
  assert.equal(env.db.patches?.length ?? 0, 0);
});

test("pch recover --apply resolves it as the board would, and Paperclip starts the assignee's run", async (t) => {
  const env = await recoverEnv(t);
  const { issue, action, dana } = escalated(env);
  const text = (await captureOutput(() => cmd.recover(env.ctx, "ACM-310", { apply: true }))).join("\n");
  const [res] = escalationResolves(env);
  assert.ok(res, "resolved");
  assert.equal(res.body.actionId, action.id);
  assert.equal(res.body.outcome, "restored");
  assert.equal(res.body.sourceIssueStatus, "todo");
  assert.match(res.body.resolutionNote, /^Restored by the board with `pch recover`/);
  assert.equal(issue.status, "todo");
  assert.equal(env.db.recoveryActions[issue.id] ?? null, null, "no longer active");
  assert.ok(env.db.issueRuns[issue.id].some((r) => r.agentId === dana.id && r.status === "queued"), "Dana's run is queued");
  assert.match(text, /Recovery action .{8} resolved \(restored\)\. ACM-310 is todo now\./);
});

test("pch recover refuses what it isn't for: no action, a hold (pch release), an action that isn't the board's", async (t) => {
  const env = await recoverEnv(t);
  const { issue, action } = escalated(env);
  env.db.recoveryActions[issue.id] = null;
  assert.match((await captureOutput(() => cmd.recover(env.ctx, "ACM-310", { apply: true }))).join("\n"), /no active recovery action/);

  env.db.recoveryActions[issue.id] = { id: uuid(), kind: "active_run_watchdog", cause: CAUSE, status: "active", ownerType: "board" };
  issue.executionBlocker = { recoveryActionId: env.db.recoveryActions[issue.id].id, runId: uuid(), agentId: issue.assigneeAgentId, cause: CAUSE };
  await assert.rejects(cmd.recover(env.ctx, "ACM-310", { apply: true }), /held for reconciliation: use `pch release ACM-310`/);
  issue.executionBlocker = null;

  env.db.recoveryActions[issue.id] = { ...action, ownerType: "agent" };
  await assert.rejects(cmd.recover(env.ctx, "ACM-310", { apply: true }), /Paperclip's own repair is still running: it isn't the board's yet/);
  await assert.rejects(cmd.recover(env.ctx, undefined), /usage: pch recover/);
  assert.equal(escalationResolves(env).length, 0);
});

test("an escalation the watchdog leaves to the board is told once, with the pch recover command", async (t) => {
  const env = await recoverEnv(t);
  const { issue } = escalated(env);
  // A question waits on someone: the watchdog doesn't restore it.
  env.db.interactions[issue.id] = [{ id: uuid(), issueId: issue.id, kind: "ask_user_questions", status: "pending", createdByAgentId: issue.assigneeAgentId, addresseeAgentId: null, createdAt: minutesAgo(8) }];
  await env.watchdog.tick();
  env.later(4);
  await env.watchdog.tick();
  const told = notes(env).filter((n) => /ACM-310/.test(n.body));
  assert.equal(told.length, 1, "told once");
  assert.match(told[0].body, /Paperclip blocked ACM-310 for you after its disposition repair ran out \(`unchanged_source_state_exhausted`\), and its Decisions page offers no action for it\./);
  assert.match(told[0].body, /`pch recover ACM-310 --apply`/);
  assert.equal(escalationResolves(env).length, 0);
});

test("a hold released on an issue that also has such an escalation: the escalation is restored with the release", async (t) => {
  const env = await recoverEnv(t);
  const { issue, dana, action } = escalated(env);
  // Dana's run was left running at a restart and the board cancelled it; Paperclip held the
  // issue behind it from a reconciliation action it has since resolved, with the escalation active.
  const runId = uuid();
  const holdAction = uuid();
  const finished = env.clock.now - 10 * MIN;
  env.db.heartbeatRuns.push({
    id: runId, companyId: ids.company, agentId: dana.id, status: "cancelled", errorCode: "cancelled", error: "Cancelled by a board operator", runtimeMode: "legacy",
    createdAt: new Date(finished - 81 * MIN).toISOString(), startedAt: new Date(finished - 80 * MIN).toISOString(), finishedAt: new Date(finished).toISOString(),
    processPid: 2147483646, processGroupId: null, usageJson: { inputTokens: 90_000, outputTokens: 6_000 },
    resultJson: { stopReason: "cancelled", cancelledByActorType: "user", cancelledByUserId: ids.user }, contextSnapshot: { issueId: issue.id, wakeReason: "issue_commented" },
  });
  env.db.issueRuns[issue.id].unshift({ runId, agentId: dana.id, status: "cancelled", errorCode: "cancelled", createdAt: new Date(finished - 81 * MIN).toISOString(), startedAt: new Date(finished - 80 * MIN).toISOString(), finishedAt: new Date(finished).toISOString() });
  issue.executionBlocker = { recoveryActionId: holdAction, runId, agentId: dana.id, cause: CAUSE, runStatus: "cancelled", canContinue: false, canRetry: false, savedMessageCount: 0 };
  env.db.recoveryActionHistory[issue.id] = [{ id: holdAction, kind: "active_run_watchdog", cause: CAUSE, status: "resolved", ownerType: "board", sourceRunId: runId }];
  issue.moreHolds = [];

  await env.watchdog.tick();
  assert.equal(issue.executionBlocker, null, "the hold is released");
  const [res] = escalationResolves(env);
  assert.ok(res, "and the escalation restored");
  assert.equal(res.body.actionId, action.id);
  assert.equal(res.body.outcome, "restored");
  assert.equal(res.body.sourceIssueStatus, "todo");
  assert.match(res.body.resolutionNote, /disposition repair ran out .* restored with the release of the hold/);
  assert.equal(env.db.recoveryActions[issue.id] ?? null, null);
  const note = notes(env).find((n) => /ACM-310: Paperclip holds every wake/.test(n.body));
  assert.match(note?.body ?? "", /Paperclip's escalation after its disposition repair ran out \(`unchanged_source_state_exhausted`\) was restored with it\./);
});
