// An issue that owns a conflicting PR, or a PR dropped from the merge queue for a failed
// check, can't be sent back to its agent while one of its blockers isn't done: Paperclip
// refuses the move to in progress (422 "Issue is blocked by unresolved blockers"), and
// a change request at an approval stage is that move. The relay tells the board once and
// sends the PR back by itself once the blockers are done, instead of failing every sweep.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { ids, uuid } from "./fake-paperclip.mjs";
import { pull, startFakeGitHub } from "./fake-github.mjs";
import { createRelay } from "../src/relay.mjs";
import { createStateStore } from "../src/store.mjs";
import { openBlockers, refusedForBlockers } from "../src/decisions.mjs";
import { QUEUE_BOT } from "../src/merge-queue.mjs";

const REPO = "org/app";
const waitingOnMe = () => ({
  status: "pending", currentStageType: "approval", currentParticipant: { type: "user", userId: ids.user },
  returnAssignee: { type: "agent", agentId: "a-implementer" },
});

async function env(t, extra = {}) {
  const gh = await startFakeGitHub();
  const e = await setup({
    env: {
      GITHUB_WEBHOOK_SECRET: "s", GITHUB_OWNER_LOGIN: "Owner", GITHUB_REPOS: REPO, RELAY_PORT: "0",
      RELAY_FIX_CONFLICTS: "true", GITHUB_TOKEN: gh.token, GITHUB_API: gh.url, WATCHDOG_NOTIFY_ISSUE: "ACM-99", ...extra,
    },
  });
  t.after(async () => {
    await e.close();
    await gh.close();
  });
  gh.pulls[REPO] = [];
  gh.runs[REPO] = {};
  const relay = createRelay(e.ctx, e.state, { sleep: async () => {} });
  const notify = { id: uuid(), identifier: "ACM-99", companyId: ids.company, status: "todo", assigneeUserId: ids.user };
  e.db.issues.push(notify);
  const add = (identifier, fields = {}) => {
    const issue = { id: uuid(), identifier, companyId: ids.company, status: "in_progress", ...fields };
    e.db.issues.push(issue);
    return issue;
  };
  const boardNotes = () => e.db.comments.filter((c) => c.issueId === notify.id);
  const failures = () => e.logs.filter((l) => /conflict check failed/.test(l.msg ?? l.message ?? ""));
  return { ...e, gh, relay, add, boardNotes, failures };
}

// ACM-2 in review at your approval stage, its PR #285 conflicting, blocked by ACM-3 still being worked on.
function blockedOwner(e) {
  const blocker = e.add("ACM-3", { status: "in_progress" });
  const owner = e.add("ACM-2", { status: "in_review", executionState: waitingOnMe(), blockedBy: [{ id: blocker.id }] });
  const pr = pull(285, { title: "ACM-2: the change", head: { ref: "acm-2", sha: "s1" }, mergeable: false });
  e.gh.pulls[REPO].push(pr);
  return { blocker, owner, pr };
}

test("openBlockers and refusedForBlockers read what Paperclip says", () => {
  // Only done resolves a blocker: a cancelled one stays unresolved, as in Paperclip.
  assert.deepEqual(openBlockers({ blockedBy: [{ id: "1", identifier: "ACM-1", status: "done" }, { id: "2", identifier: "ACM-2", status: "in_progress" }, { id: "3", status: "cancelled" }, { id: "4" }] }), { blockers: ["ACM-2", "3", "4"], cancelled: ["3"] });
  assert.deepEqual(openBlockers({}), { blockers: [], cancelled: [] });
  const refusal = { status: 422, message: "PATCH /api/issues/ACM-1 → 422: Issue is blocked by unresolved blockers (ACM-5)", body: { details: { unresolvedBlockerIssueIds: ["u5", "u6"], unresolvedBlockers: [{ issueId: "u5", identifier: "ACM-5", reason: "not_done" }, { issueId: "u6", identifier: null, reason: "pending_finalize" }] } } };
  assert.deepEqual(refusedForBlockers(refusal), ["ACM-5", "u6"]);
  assert.deepEqual(refusedForBlockers({ ...refusal, body: { details: { unresolvedBlockerIssueIds: ["u5"] } } }), ["u5"]);
  assert.deepEqual(refusedForBlockers({ ...refusal, body: null }), []);
  assert.equal(refusedForBlockers({ status: 422, message: "Requesting changes requires a comment." }), null);
  assert.equal(refusedForBlockers({ status: 409, message: "Issue is blocked by unresolved blockers" }), null);
});

test("a conflicting PR whose issue has an open blocker isn't sent back: the board is told once, and no sweep fails", async (t) => {
  const e = await env(t);
  const { owner } = blockedOwner(e);

  const [first] = await e.relay.sweepConflicts(REPO);
  assert.deepEqual(first, { pr: 285, identifier: "ACM-2", action: "held", reason: "blocked by ACM-3" });
  assert.equal(e.db.patches.length, 0, "nothing is written to the issue");
  assert.equal(owner.status, "in_review");
  assert.equal(e.boardNotes().length, 1);
  assert.match(e.boardNotes()[0].body, /^PR #285 conflicts with `main`, but ACM-2 can't be sent back to its agent yet: it is blocked by ACM-3, and Paperclip won't move it to in progress until every blocker is done\. If a blocker no longer applies, remove it from ACM-2\. It is sent back by itself once nothing blocks it\./);
  assert.match(e.boardNotes()[0].body, /Paperclip Helper/);
  const rec = e.state.conflicts.get("org/app#285");
  assert.equal(rec.blocked, "ACM-3");
  assert.equal(rec.attempts, undefined, "no attempt is counted");

  // Later sweeps: nothing more, and no error.
  for (let i = 0; i < 3; i++) {
    const [again] = await e.relay.sweepConflicts(REPO);
    assert.equal(again.action, "skip");
    assert.match(again.reason, /^blocked by ACM-3; the board was told$/);
  }
  assert.equal(e.boardNotes().length, 1);
  assert.equal(e.db.patches.length, 0);
  assert.equal(e.failures().length, 0);
  assert.equal(e.relay.stats.conflicts?.lastError ?? null, null);
});

test("once its blockers are done, the PR is sent back by itself", async (t) => {
  const e = await env(t);
  const { blocker, owner } = blockedOwner(e);
  await e.relay.sweepConflicts(REPO);

  blocker.status = "done";
  const [sent] = await e.relay.sweepConflicts(REPO);
  assert.deepEqual(sent, { pr: 285, attempt: 1, identifier: "ACM-2", action: "changes" });
  assert.equal(owner.status, "in_progress", "back to its implementer");
  assert.equal(e.db.patches.length, 1);
  assert.equal(e.state.conflicts.get("org/app#285").blocked, undefined);

  // Sent back: the usual wait for a push.
  Object.assign(owner, { status: "in_review", executionState: waitingOnMe() });
  assert.match((await e.relay.sweepConflicts(REPO))[0].reason, /already sent back, waiting for a push/);
});

test("a cancelled blocker still holds it, as Paperclip counts it: the board is told to remove it; a restart remembers", async (t) => {
  const e = await env(t);
  const { blocker, owner } = blockedOwner(e);
  await e.relay.sweepConflicts(REPO);
  const restarted = createRelay(e.ctx, createStateStore(e.ctx.config.stateFile), { sleep: async () => {} });
  assert.equal((await restarted.sweepConflicts(REPO))[0].action, "skip");
  assert.equal(e.boardNotes().length, 1);

  // Cancelled never resolves by itself: told again, with what clears it.
  blocker.status = "cancelled";
  const [held] = await restarted.sweepConflicts(REPO);
  assert.equal(held.action, "held");
  assert.equal(e.db.patches.length, 0);
  assert.equal(e.boardNotes().length, 2);
  assert.match(e.boardNotes()[1].body, /it is blocked by ACM-3, and Paperclip won't move it to in progress until every blocker is done\. ACM-3 was cancelled, which Paperclip never counts as resolved: remove it from ACM-2\. It is sent back by itself once nothing blocks it\./);
  assert.equal((await restarted.sweepConflicts(REPO))[0].action, "skip");
  assert.equal(e.boardNotes().length, 2);

  // Removed: sent back on the next look.
  owner.blockedBy = [];
  assert.equal((await restarted.sweepConflicts(REPO))[0].action, "changes");
});

test("another blocker, or a push that still conflicts, tells the board again; a clean spell forgets the hold", async (t) => {
  const e = await env(t);
  const { owner, pr } = blockedOwner(e);
  await e.relay.sweepConflicts(REPO);

  const second = e.add("ACM-4", { status: "todo" });
  owner.blockedBy.push({ id: second.id });
  const [more] = await e.relay.sweepConflicts(REPO);
  assert.equal(more.action, "held");
  assert.equal(more.reason, "blocked by ACM-3, ACM-4");
  assert.equal(e.boardNotes().length, 2);
  assert.match(e.boardNotes()[1].body, /it is blocked by ACM-3, ACM-4, and Paperclip won't move it to in progress until every blocker is done\./);

  pr.head = { ...pr.head, sha: "s2" };
  assert.equal((await e.relay.sweepConflicts(REPO))[0].action, "held");
  assert.equal(e.boardNotes().length, 3);

  pr.mergeable = true;
  assert.equal((await e.relay.sweepConflicts(REPO))[0].action, "clean");
  assert.equal(e.state.conflicts.has("org/app#285"), false);
  assert.equal(e.db.patches.length, 0);
});

test("a blocker linked after the issue was read: Paperclip's refusal is held the same way, its blockers named", async (t) => {
  const e = await env(t);
  blockedOwner(e);
  e.db.hideBlockers = true; // the issue as read shows no blocker; the PATCH still meets it

  const [held] = await e.relay.sweepConflicts(REPO);
  assert.deepEqual(held, { pr: 285, identifier: "ACM-2", action: "held", reason: "blocked by ACM-3" });
  assert.equal(e.boardNotes().length, 1);
  assert.equal(e.failures().length, 0);
  assert.equal((await e.relay.sweepConflicts(REPO))[0].action, "skip");
  assert.equal(e.boardNotes().length, 1);

  // Any other caller sees the blockers named in the error itself.
  await assert.rejects(
    e.ctx.api.request("PATCH", "/api/issues/ACM-2", { status: "in_progress", comment: "x" }),
    (err) => err.status === 422 && /Issue is blocked by unresolved blockers \(ACM-3\)$/.test(err.message),
  );
});

test("an issue not waiting on you still gets its comment, blockers or not; a dry run holds nothing", async (t) => {
  const e = await env(t);
  const blocker = e.add("ACM-3", { status: "in_progress" });
  e.add("ACM-2", { status: "in_progress", blockedBy: [{ id: blocker.id }] });
  e.gh.pulls[REPO].push(pull(285, { title: "ACM-2: the change", head: { ref: "acm-2", sha: "s1" }, mergeable: false }));
  const [r] = await e.relay.sweepConflicts(REPO);
  assert.equal(r.action, "comment", "a comment moves nothing, so Paperclip takes it");
  assert.equal(e.boardNotes().length, 0);

  const dry = await env(t, { DRY_RUN: "true" });
  blockedOwner(dry);
  const [d] = await dry.relay.sweepConflicts(REPO);
  assert.equal(d.action, "held (dry run)");
  assert.equal(dry.state.conflicts.has("org/app#285"), false);
  assert.equal(dry.db.comments.length, 0);
});

test("a failed merge-queue check on a PR whose issue has an open blocker tells the board once and writes to no issue", async (t) => {
  const e = await env(t, { RELAY_MERGE_QUEUE: "true" });
  const blocker = e.add("ACM-3", { status: "in_progress" });
  const owner = e.add("ACM-2", { status: "in_review", executionState: waitingOnMe(), blockedBy: [{ id: blocker.id }] });
  const pr = pull(285, { title: "ACM-2: the change", head: { ref: "acm-2", sha: "s285" }, mergeable_state: "blocked" });
  e.gh.pulls[REPO].push(pr);
  e.gh.runs[REPO][777] = {
    id: 777, event: "merge_group", status: "completed", conclusion: "failure", head_sha: "mg-1",
    head_branch: "gh-readonly-queue/main/pr-285-mg-1", created_at: new Date().toISOString(),
    html_url: "https://github.com/org/app/actions/runs/777", jobs: [{ id: 7770, name: "test", conclusion: "failure" }],
  };
  const payload = { action: "dequeued", number: 285, reason: "CI_FAILURE", pull_request: pr, repository: { full_name: REPO }, sender: { login: QUEUE_BOT } };

  const answer = await e.relay.handle("pull_request", payload);
  await e.relay.idle();
  assert.equal(answer.action, "board note");
  assert.equal(answer.identifier, "ACM-2");
  assert.equal(answer.reason, "blocked by ACM-3");
  assert.equal(e.db.patches.length, 0);
  assert.equal(owner.status, "in_review");
  assert.equal(e.boardNotes().length, 1);
  assert.match(e.boardNotes()[0].body, /^PR #285 was dropped from the merge queue for a failed check, but ACM-2 can't be sent back to its agent: it is blocked by ACM-3, .*Send it back once nothing blocks it \(`pch changes ACM-2 "…"`\)\./);

  await e.relay.handle("pull_request", payload);
  await e.relay.idle();
  assert.equal(e.boardNotes().length, 1);
});
