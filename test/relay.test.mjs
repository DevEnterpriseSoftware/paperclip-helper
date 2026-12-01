import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, sign } from "./helpers.mjs";
import { ids, uuid } from "./fake-paperclip.mjs";
import { createRelay } from "../src/relay.mjs";
import { isWorkProductOf } from "../src/decisions.mjs";
import { verifySignature } from "../src/webhook-server.mjs";
import { findIdentifiers } from "../src/identifiers.mjs";
import { createStateStore } from "../src/store.mjs";
import { signed, SIGNATURE } from "../src/util.mjs";

const SECRET = "test-secret";
// Most of these check the notes as comments (RELAY_QUIET_NOTES=false); quiet-notes.test.mjs checks the document.
const RELAY_ENV = { GITHUB_WEBHOOK_SECRET: SECRET, GITHUB_OWNER_LOGIN: "Owner", GITHUB_REPOS: "org/app", RELAY_PORT: "0", RELAY_QUIET_NOTES: "false" };

// A stage waiting on you remembers who handed the work in (returnAssignee), as Paperclip's does.
const waitingOnMe = { status: "pending", currentStageType: "approval", currentParticipant: { type: "user", userId: ids.user }, returnAssignee: { type: "agent", agentId: "a-implementer" } };

// Parent ACM-1 (named by the PR) with child ACM-2, whose approval waits on the operator.
function seed(db) {
  const parent = { id: uuid(), identifier: "ACM-1", companyId: ids.company, status: "in_progress", title: "Feature" };
  const child = {
    id: uuid(),
    identifier: "ACM-2",
    companyId: ids.company,
    parentId: parent.id,
    status: "in_review",
    executionState: waitingOnMe,
  };
  db.issues.push(parent, child);
  return { parent, child };
}

const repo = { full_name: "Org/App" };
const pr = (extra = {}) => ({
  number: 8,
  title: "ACM-1: add the thing",
  head: { ref: "acm-1-thing" },
  body: "Closes ACM-1",
  html_url: "https://github.com/org/app/pull/8",
  base: { ref: "main" },
  merged: true,
  merge_commit_sha: "abcdef1234567890",
  ...extra,
});
const owner = { login: "owner" };

async function relayEnv(t, extra = {}, options = {}) {
  const env = await setup({ env: { ...RELAY_ENV, ...extra } });
  t.after(env.close);
  const relay = createRelay(env.ctx, env.state, options);
  return { ...env, relay };
}

test("finds every identifier the PR names, in order", () => {
  const ids = findIdentifiers({ title: "ACM-3 and acm-4", head: { ref: "feat/ACM-3" }, body: "See OPS-12, ACM-5" }, ["ACM", "OPS"]);
  assert.deepEqual(ids, ["ACM-3", "ACM-4", "OPS-12", "ACM-5"]);
  assert.deepEqual(findIdentifiers({ title: "ACM-3", body: "OPS-12" }, ["OPS"]), ["OPS-12"]);
});

test("a PR work product matches by URL, or by repository and number, never by a bare number", () => {
  const p = { number: 12, html_url: "https://github.com/Org/App/pull/12" };
  const wp = (extra) => ({ type: "pull_request", ...extra });
  assert.equal(isWorkProductOf(wp({ url: "https://github.com/org/app/pull/12" }), p), true);
  assert.equal(isWorkProductOf(wp({ metadata: { repo: "org/app", number: 12 } }), p), true);
  assert.equal(isWorkProductOf(wp({ externalId: "Org/App#12" }), p), true);
  assert.equal(isWorkProductOf(wp({ externalId: "12" }), p), false);
  assert.equal(isWorkProductOf(wp({ url: "https://github.com/org/other/pull/12" }), p), false);
  assert.equal(isWorkProductOf(wp({ metadata: { repo: "org/other", number: 12 } }), p), false);
  assert.equal(isWorkProductOf({ type: "branch", url: "https://github.com/org/app/pull/12" }, p), false);
});

test("signatures: valid, wrong, missing", () => {
  const body = Buffer.from('{"a":1}');
  assert.equal(verifySignature(SECRET, body, sign(SECRET, body)), true);
  assert.equal(verifySignature(SECRET, body, sign("other", body)), false);
  assert.equal(verifySignature(SECRET, body, undefined), false);
  assert.equal(verifySignature("", body, sign("", body)), false);
});

test("a merge by the owner approves the child whose approval waits on them", async (t) => {
  const { relay, db } = await relayEnv(t);
  const { child } = seed(db);
  const result = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.deepEqual(result, { identifier: "ACM-2", action: "approve", status: "done" });
  assert.equal(db.patches.length, 1);
  assert.equal(db.patches[0].issueId, child.id);
  assert.equal(db.patches[0].body.status, "done");
  assert.match(db.patches[0].body.comment, /^Approved: PR #8 merged into `main` by @owner \(abcdef123456\)/);
});

test("a merge that only clears your escalated review also approves your approval stage that follows", async (t) => {
  // The review stage hit its round cap and went to the operator; approving it
  // moved the issue to the approval stage, again the operator's, and left it in review.
  const { relay, db } = await relayEnv(t);
  const { child } = seed(db);
  child.executionState = { ...waitingOnMe, currentStageType: "review" };
  child.nextStages = [{ type: "approval", participant: { type: "user", userId: ids.user } }];
  const result = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.deepEqual(result, { identifier: "ACM-2", action: "approve", status: "done", stages: ["review", "approval"] });
  assert.equal(db.patches.length, 2);
  assert.match(db.patches[1].body.comment, /^Approved at the approval stage as well: PR #8 was merged\./);
  assert.equal(child.status, "done");
});

test("a merge stops at a stage that is someone else's, and says so", async (t) => {
  const { relay, db, logs } = await relayEnv(t);
  const { child } = seed(db);
  child.executionState = { ...waitingOnMe, currentStageType: "review" };
  child.nextStages = [{ type: "approval", participant: { type: "agent", agentId: "a-approver" } }];
  const result = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.equal(db.patches.length, 1);
  assert.equal(result.status, "in_review");
  assert.equal(result.warning, "asked for done, issue is in_review (approval pending with agent a-approver)");
  assert.ok(logs.some((l) => l.msg === "relay: the decision didn't move the issue where it was sent"));
});

test("issue prefixes come from Paperclip when ISSUE_PREFIXES is empty", async (t) => {
  const { relay, db } = await relayEnv(t);
  seed(db);
  const result = await relay.handle("pull_request", {
    action: "closed",
    pull_request: pr({ title: "no id here", head: { ref: "x" }, body: "" }),
    repository: repo,
    sender: owner,
  });
  assert.deepEqual(result, { ignored: "PR #8 names no ACM issue" });
});

test("a merge by someone else, or a close, only comments", async (t) => {
  const { relay, db } = await relayEnv(t);
  seed(db);
  const other = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: { login: "bot" } });
  assert.equal(other.action, "comment");
  const closed = await relay.handle("pull_request", { action: "closed", pull_request: pr({ merged: false }), repository: repo, sender: owner });
  assert.equal(closed.action, "comment");
  assert.equal(db.patches.length, 0);
  assert.equal(db.comments.length, 2);
  assert.match(db.comments[0].body, /merged by @bot, not by the approver/);
  assert.match(db.comments[1].body, /closed without merging/);
});

test("reviews: request changes, /approve, plain text, and a GitHub approval", async (t) => {
  const { relay, db } = await relayEnv(t);
  const { child } = seed(db);
  const review = (state, body) => ({
    action: "submitted",
    pull_request: pr({ merged: false }),
    review: { id: 55, state, body, html_url: "https://github.com/org/app/pull/8#review-55" },
    repository: repo,
    sender: owner,
  });

  assert.deepEqual(await relay.handle("pull_request_review", review("approved", "LGTM")), {
    ignored: "GitHub approval (merge to approve in Paperclip)",
  });
  assert.equal((await relay.handle("pull_request_review", review("commented", "Nice work"))).action, "comment");
  assert.match(db.comments.at(-1).body, /^Review on PR #8/);
  assert.equal(db.comments.at(-1).identifier, "ACM-2");

  const changes = await relay.handle("pull_request_review", review("changes_requested", "Rename it"));
  assert.deepEqual(changes, { identifier: "ACM-2", action: "changes", status: "in_progress" });
  assert.equal(db.patches.at(-1).issueId, child.id);
  assert.match(db.patches.at(-1).body.comment, /^Changes requested on PR #8.*\n\nRename it\n\nInline comments, if any: `gh api repos\/Org\/App\/pulls\/8\/reviews\/55\/comments`/s);

  // Resubmitted: back in review, the stage waiting on you again.
  Object.assign(child, { status: "in_review", executionState: waitingOnMe });
  const approve = await relay.handle("pull_request_review", review("commented", "/approve ship it"));
  assert.equal(approve.action, "approve");
  assert.match(db.patches.at(-1).body.comment, /\n\nship it\n/);
});

test("only the owner decides; other reviewers and commenters are ignored", async (t) => {
  const { relay, db } = await relayEnv(t);
  seed(db);
  const r = await relay.handle("pull_request_review", {
    action: "submitted",
    pull_request: pr(),
    review: { id: 1, state: "changes_requested", body: "no" },
    repository: repo,
    sender: { login: "someone" },
  });
  assert.deepEqual(r, { ignored: "review by @someone" });
  const c = await relay.handle("issue_comment", {
    action: "created",
    issue: { number: 8, title: "ACM-1", pull_request: {} },
    comment: { body: "/changes nope" },
    repository: repo,
    sender: { login: "someone" },
  });
  assert.deepEqual(c, { ignored: "comment by @someone" });
  assert.equal(db.patches.length + db.comments.length, 0);
});

test("PR comments: /changes decides, anything else is copied", async (t) => {
  const { relay, db } = await relayEnv(t);
  seed(db);
  const comment = (body) => ({
    action: "created",
    issue: { number: 8, title: "ACM-1: thing", body: "", pull_request: {} },
    comment: { body, html_url: "https://github.com/org/app/pull/8#c1" },
    repository: repo,
    sender: owner,
  });
  assert.equal((await relay.handle("issue_comment", comment("Looks close"))).action, "comment");
  const r = await relay.handle("issue_comment", comment("/changes use the other API"));
  assert.equal(r.action, "changes");
  assert.match(db.patches.at(-1).body.comment, /Changes requested on PR #8.*use the other API/s);
  assert.deepEqual(await relay.handle("issue_comment", { ...comment("x"), issue: { number: 1, title: "ACM-1" } }), {
    ignored: "comment on an issue, not a PR",
  });
});

test("when the decision isn't waiting on the owner, a merge only comments", async (t) => {
  const { relay, db } = await relayEnv(t);
  const { child } = seed(db);
  child.executionState = { status: "pending", currentParticipant: { type: "agent", agentId: "a1" } };
  const r = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.equal(r.action, "comment");
  assert.equal(r.reason, "decision is not waiting on you");
  assert.equal(r.identifier, "ACM-1");
  assert.equal(db.patches.length, 0);
});

// Paperclip blocked the PR's own issue for the board (its agent's repairs ran out): no blocker,
// no hold, its approval stage not started. The PR's title names it.
function blockedForBoard(db) {
  const issue = {
    id: uuid(), identifier: "ACM-1", companyId: ids.company, status: "blocked", title: "Feature", assigneeAgentId: uuid(),
    executionPolicy: { stages: [{ id: "s1", type: "approval", participants: [{ type: "user", userId: ids.user }] }] },
  };
  db.issues.push(issue);
  return issue;
}

test("your merge of a blocked issue's PR: back to its approval stage (no comment), then approved there", async (t) => {
  const { relay, db } = await relayEnv(t);
  const issue = blockedForBoard(db);
  const r = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.deepEqual(db.patches.map((p) => p.body.status), ["in_review", "done"]);
  assert.deepEqual(db.patches[0].body, { status: "in_review" }, "nobody woken by the move");
  assert.match(db.patches[1].body.comment, /^Approved: PR #8 merged into `main` by @owner/);
  assert.equal(issue.status, "done");
  assert.deepEqual({ identifier: r.identifier, action: r.action, status: r.status, reopened: r.reopened }, { identifier: "ACM-1", action: "approve", status: "done", reopened: "back to its approval stage first: it was blocked" });
});

test("a merge of a blocked issue's PR changes nothing there when it is blocked for another reason, or merged by someone else", async (t) => {
  const blocker = await relayEnv(t);
  const a = blockedForBoard(blocker.db);
  a.blockedBy = [{ id: uuid(), identifier: "ACM-9", status: "in_progress" }];
  await blocker.relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.ok(!blocker.db.patches.some((p) => p.issueId === a.id && p.body.status), "an open blocker: not the merge's to settle");

  const held = await relayEnv(t);
  const b = blockedForBoard(held.db);
  b.executionBlocker = { cause: "legacy_execution_requires_reconciliation" };
  await held.relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.ok(!held.db.patches.some((p) => p.issueId === b.id && p.body.status));

  const keep = await relayEnv(t);
  const k = blockedForBoard(keep.db);
  k.description = "Two slices. Merge does not complete this issue.";
  const kr = await keep.relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.equal(kr.code, "not-waiting");
  assert.match(kr.reason, /^blocked, and the issue says the merge doesn't complete it$/);
  assert.equal(k.status, "blocked", "the rest is its agent's, but a move out of the block is left to the board");
  assert.ok(!keep.db.patches.some((p) => p.issueId === k.id && p.body.status));

  const other = await relayEnv(t);
  const c = blockedForBoard(other.db);
  await other.relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: { login: "someone[bot]" } });
  assert.equal(c.status, "blocked");
  assert.ok(!other.db.patches.some((p) => p.issueId === c.id && p.body.status), "not an approval: only your merge is");
});

test("a merge naming a blocked issue approves its blocker when that waits on the owner", async (t) => {
  // The PR named the blocked issue; the work in review was the
  // issue blocking it, which is neither named nor a subtask of the one named.
  const { relay, db } = await relayEnv(t);
  const blocker = { id: uuid(), identifier: "ACM-5", companyId: ids.company, status: "in_review", executionState: waitingOnMe };
  const blocked = { id: uuid(), identifier: "ACM-1", companyId: ids.company, status: "blocked", blockedBy: [{ id: blocker.id }] };
  db.issues.push(blocked, blocker);
  const result = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.deepEqual(result, { identifier: "ACM-5", action: "approve", status: "done", via: "blocks ACM-1" });
  assert.equal(db.patches.length, 1);
  assert.equal(db.patches[0].issueId, blocker.id);
  assert.equal(db.comments.filter((c) => c.identifier === "ACM-1").length, 0);
});

test("a merge reaches a subtask of a subtask, and a subtask of a blocker", async (t) => {
  const { relay, db } = await relayEnv(t);
  const { child } = seed(db);
  child.status = "in_progress";
  child.executionState = null;
  const grandchild = { id: uuid(), identifier: "ACM-7", companyId: ids.company, parentId: child.id, status: "in_review", executionState: waitingOnMe };
  db.issues.push(grandchild);
  const deep = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.deepEqual(deep, { identifier: "ACM-7", action: "approve", status: "done", via: "subtask of ACM-2" });

  const blocker = { id: uuid(), identifier: "ACM-8", companyId: ids.company, status: "in_progress" };
  const under = { id: uuid(), identifier: "ACM-9", companyId: ids.company, parentId: blocker.id, status: "in_review", executionState: waitingOnMe };
  db.issues.push(blocker, under);
  db.issues.find((i) => i.identifier === "ACM-1").blockedBy = [{ id: blocker.id }];
  const viaBlocker = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.deepEqual(viaBlocker, { identifier: "ACM-9", action: "approve", status: "done", via: "subtask of ACM-8" });
});

test("an issue the PR names, or its subtask, wins over a blocker that also waits", async (t) => {
  const { relay, db } = await relayEnv(t);
  const { parent, child } = seed(db);
  const blocker = { id: uuid(), identifier: "ACM-5", companyId: ids.company, status: "in_review", executionState: waitingOnMe };
  db.issues.push(blocker);
  parent.blockedBy = [{ id: blocker.id }];
  const result = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.deepEqual(result, { identifier: "ACM-2", action: "approve", status: "done" });
  assert.equal(child.status, "done");
  assert.equal(blocker.status, "in_review");
});

test("blockers that block each other don't loop, and with nothing waiting the named issue gets the comment", async (t) => {
  const { relay, db } = await relayEnv(t);
  const a = { id: uuid(), identifier: "ACM-1", companyId: ids.company, status: "blocked" };
  const b = { id: uuid(), identifier: "ACM-5", companyId: ids.company, status: "blocked", blockedBy: [{ id: a.id }] };
  a.blockedBy = [{ id: b.id }];
  db.issues.push(a, b);
  const result = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.equal(result.identifier, "ACM-1");
  assert.equal(result.action, "comment");
  assert.equal(result.reason, "decision is not waiting on you");
  assert.equal(db.patches.length, 0);
});

test("with several waiting, the one with this PR as a work product wins", async (t) => {
  const { relay, db } = await relayEnv(t);
  const { parent, child } = seed(db);
  const sibling = { id: uuid(), identifier: "ACM-3", companyId: ids.company, parentId: parent.id, status: "in_review", executionState: waitingOnMe };
  db.issues.push(sibling);
  db.workProducts[sibling.id] = [{ type: "pull_request", url: "https://github.com/org/app/pull/8" }];
  const r = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.equal(r.identifier, "ACM-3");
  assert.equal(child.status, "in_review");
});

test("with several waiting and none listing this PR, a merge only comments", async (t) => {
  const { relay, db } = await relayEnv(t);
  const { parent, child } = seed(db);
  const sibling = { id: uuid(), identifier: "ACM-3", companyId: ids.company, parentId: parent.id, status: "in_review", executionState: waitingOnMe };
  db.issues.push(sibling);
  const r = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.equal(r.action, "comment");
  assert.equal(r.reason, "several issues wait on you (ACM-2, ACM-3) and none lists this PR");
  assert.equal(db.patches.length, 0);
  assert.equal(child.status, "in_review");
  assert.equal(sibling.status, "in_review");
  assert.match(db.comments.at(-1).body, /Not recorded as a decision: ACM-2, ACM-3 all wait on you/);
});

test("dry run records nothing", async (t) => {
  const { relay, db } = await relayEnv(t, { DRY_RUN: "true" });
  seed(db);
  const r = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.equal(r.action, "approve (dry run)");
  assert.equal(db.patches.length + db.comments.length, 0);
});

test("repositories outside GITHUB_REPOS are ignored, pings answered", async (t) => {
  const { relay } = await relayEnv(t);
  assert.deepEqual(await relay.handle("ping", { zen: "Keep it simple.", repository: repo }), { pong: true, zen: "Keep it simple." });
  const r = await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: { full_name: "evil/repo" }, sender: owner });
  assert.deepEqual(r, { ignored: "repository evil/repo is not in GITHUB_REPOS" });
});

// ---- linking PRs: post the URL when a PR opens, so Paperclip shows it on the issue

const opened = (action = "opened", extra = {}, sender = { login: "agent-bot" }) => ({
  action,
  pull_request: pr({ merged: false, ...extra }),
  repository: repo,
  sender,
});

test("an opened PR posts one comment with its URL on the issue it names", async (t) => {
  const { relay, db } = await relayEnv(t);
  const parent = { id: uuid(), identifier: "ACM-1", companyId: ids.company, status: "in_progress" };
  db.issues.push(parent);
  const r = await relay.handle("pull_request", opened());
  assert.deepEqual(r, { identifier: "ACM-1", action: "comment" });
  assert.equal(db.comments.length, 1);
  assert.equal(
    db.comments[0].body,
    "PR #8 opened by @agent-bot: https://github.com/org/app/pull/8\n\n_Relayed from GitHub by Paperclip Helper._",
  );
  assert.equal(db.patches.length, 0, "informational only: no decision");
});

test("reopened and ready-for-review PRs post their URL too; other actions don't", async (t) => {
  const { relay, db } = await relayEnv(t);
  seed(db);
  await relay.handle("pull_request", opened("reopened"));
  await relay.handle("pull_request", opened("ready_for_review"));
  assert.deepEqual(await relay.handle("pull_request", opened("synchronize")), { ignored: "pull_request.synchronize" });
  assert.deepEqual(
    db.comments.map((c) => c.body),
    [
      "PR #8 reopened by @agent-bot: https://github.com/org/app/pull/8\n\n_Relayed from GitHub by Paperclip Helper._",
      "PR #8 opened by @agent-bot: https://github.com/org/app/pull/8\n\n_Relayed from GitHub by Paperclip Helper._",
    ],
  );
});

test("with a parent/subtask split, the URL goes to the subtask waiting on you", async (t) => {
  const { relay, db } = await relayEnv(t);
  const { child } = seed(db);
  const r = await relay.handle("pull_request", opened());
  assert.equal(r.identifier, "ACM-2");
  assert.equal(db.comments.length, 1);
  assert.equal(db.comments[0].issueId, child.id);
  assert.match(db.comments[0].body, /https:\/\/github\.com\/org\/app\/pull\/8\n\n_Relayed from GitHub by Paperclip Helper\._$/);
});

test("an opened PR's URL goes to its own issue, never to a blocker or another issue its body mentions that waits on you", async (t) => {
  // A PR was linked on another issue, which waited on the board: the link
  // followed the merge-decision search out to an issue that wasn't the PR's.
  const { relay, db } = await relayEnv(t);
  const blocker = { id: uuid(), identifier: "ACM-5", companyId: ids.company, status: "in_review", executionState: waitingOnMe };
  const mentioned = { id: uuid(), identifier: "ACM-6", companyId: ids.company, status: "in_review", executionState: waitingOnMe };
  const own = { id: uuid(), identifier: "ACM-1", companyId: ids.company, status: "in_progress", blockedBy: [{ id: blocker.id }] };
  db.issues.push(own, blocker, mentioned);
  const r = await relay.handle("pull_request", opened("opened", { body: "Builds on ACM-6." }));
  assert.deepEqual(r, { identifier: "ACM-1", action: "comment" });
  assert.deepEqual(db.comments.map((c) => c.identifier), ["ACM-1"]);

  // The merge decision still goes where it waits on you.
  const merged = await relay.handle("pull_request", { action: "closed", pull_request: pr({ body: "" }), repository: repo, sender: owner });
  assert.equal(merged.identifier, "ACM-5");
});

test("RELAY_LINK_PRS=false ignores opened PRs; a PR that names no issue is ignored", async (t) => {
  const off = await relayEnv(t, { RELAY_LINK_PRS: "false" });
  seed(off.db);
  assert.deepEqual(await off.relay.handle("pull_request", opened()), { ignored: "pull_request.opened" });
  assert.equal(off.db.comments.length, 0);

  const on = await relayEnv(t);
  seed(on.db);
  const r = await on.relay.handle("pull_request", opened("opened", { title: "Tidy up", head: { ref: "tidy" }, body: "" }));
  assert.deepEqual(r, { ignored: "PR #8 names no ACM issue" });
  assert.equal(on.db.comments.length, 0);
});

test("HTTP: a redelivered opened event is posted once", async (t) => {
  const { relay, db } = await relayEnv(t);
  seed(db);
  const port = await relay.start();
  t.after(() => relay.stop());
  const payload = JSON.stringify(opened());
  const deliver = () =>
    fetch(`http://127.0.0.1:${port}/hooks/github`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": "open-1", "x-hub-signature-256": sign(SECRET, payload) },
      body: payload,
    });
  assert.equal((await (await deliver()).json()).action, "comment");
  assert.deepEqual(await (await deliver()).json(), { duplicate: "open-1" });
  assert.equal(db.comments.length, 1);
});

test("HTTP: signature check, JSON summary, duplicate deliveries, and redelivery after a failure", async (t) => {
  const env = await relayEnv(t);
  const { relay, db, fake } = env;
  seed(db);
  const port = await relay.start();
  t.after(() => relay.stop());
  const url = `http://127.0.0.1:${port}/hooks/github`;
  const payload = JSON.stringify({ action: "closed", pull_request: pr(), repository: repo, sender: owner });
  const deliver = (delivery, signature = sign(SECRET, payload)) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": delivery, "x-hub-signature-256": signature },
      body: payload,
    });

  assert.equal((await fetch(url)).status, 405);
  assert.deepEqual(await (await fetch(url)).json(), { error: "POST only" });
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  assert.equal((await deliver("d0", "sha256=00")).status, 401);

  // Paperclip fails the first time (500): the relay answers 502 and forgets the
  // delivery, so a redelivery is handled.
  fake.fail("PATCH", /^\/api\/issues\/ACM-2$/, 500);
  const failed = await deliver("d1");
  assert.equal(failed.status, 502);
  const redelivered = await deliver("d1");
  assert.equal(redelivered.status, 200);
  assert.deepEqual(await redelivered.json(), { identifier: "ACM-2", action: "approve", status: "done" });
  assert.equal(relay.stats.approvals, 1, "counted for the lifetime metrics");
  assert.equal(relay.stats.changeRequests, 0);
  const duplicate = await deliver("d1");
  assert.deepEqual(await duplicate.json(), { duplicate: "d1" });
  assert.equal(db.patches.length, 1);

  // Delivery ids survive a restart.
  const again = createStateStore(env.ctx.config.stateFile);
  assert.equal(again.deliveries.has("d1"), true);
});

test("every message ends with one italic line naming the helper, and only one", async (t) => {
  assert.equal(signed("Done."), `Done.\n\n${SIGNATURE}`);
  assert.equal(signed(signed("Done.")), signed("Done."));
  const nudge = "Please continue.\n\n_Paperclip Helper watchdog, nudge 1/2._";
  assert.equal(signed(`${nudge}\n`), nudge);
  // Naming the helper mid-text is not a signature.
  assert.equal(signed("_Paperclip Helper_ did this.\nMore."), `_Paperclip Helper_ did this.\nMore.\n\n${SIGNATURE}`);

  const { relay, db } = await relayEnv(t);
  seed(db);
  const ends = /\n\n_Relayed from GitHub by Paperclip Helper\._$/;
  await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  assert.match(db.patches.at(-1).body.comment, ends); // merge → approval
  await relay.handle("pull_request", { action: "closed", pull_request: pr({ merged: false }), repository: repo, sender: owner });
  assert.match(db.comments.at(-1).body, ends); // closed without merging
  await relay.handle("issue_comment", {
    action: "created",
    issue: { number: 8, title: "ACM-1: thing", body: "", pull_request: {} },
    comment: { body: "Looks close", html_url: "https://github.com/org/app/pull/8#c1" },
    repository: repo,
    sender: owner,
  });
  assert.match(db.comments.at(-1).body, ends); // copied PR comment
});

// ---------------------------------------------------------------- failures that must not lose a decision

test("Paperclip failing while the relay looks for the issue fails the delivery, so a Redeliver approves it", async (t) => {
  const env = await relayEnv(t);
  const { relay, db, fake } = env;
  const { child } = seed(db);
  const port = await relay.start();
  t.after(() => relay.stop());
  const payload = JSON.stringify({ action: "closed", pull_request: pr(), repository: repo, sender: owner });
  const deliver = () =>
    fetch(`http://127.0.0.1:${port}/hooks/github`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": "d-down", "x-hub-signature-256": sign(SECRET, payload) },
      body: payload,
    });
  // Paperclip answers 503 to every issue read (twice: GETs are retried once).
  fake.fail("GET", /^\/api\/issues\/ACM-1$/, 503, { times: 2 });
  const failed = await deliver();
  assert.equal(failed.status, 502, "not 'no Paperclip issue found'");
  assert.equal(db.comments.length, 0);
  assert.equal(child.status, "in_review");
  // The delivery was forgotten on disk too.
  assert.equal(createStateStore(env.ctx.config.stateFile).deliveries.has("d-down"), false);
  const redelivered = await deliver();
  assert.equal(redelivered.status, 200);
  assert.equal(child.status, "done");
});

test("HTTP: a slow delivery is answered before GitHub gives up, and finishes after", async (t) => {
  const env = await relayEnv(t, {}, { answerWithinMs: 100 });
  const { relay, db, fake } = env;
  const { child } = seed(db);
  const port = await relay.start();
  t.after(() => relay.stop());
  const payload = JSON.stringify({ action: "closed", pull_request: pr(), repository: repo, sender: owner });
  const deliver = (delivery) =>
    fetch(`http://127.0.0.1:${port}/hooks/github`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": delivery, "x-hub-signature-256": sign(SECRET, payload) },
      body: payload,
    });

  // Paperclip takes its time over the PR's issue: GitHub gets a 202 meanwhile.
  fake.slow("GET", /^\/api\/issues\/ACM-1$/, 400);
  const started = Date.now();
  const answer = await deliver("slow-1");
  assert.equal(answer.status, 202);
  assert.ok(Date.now() - started < 350, "answered before the work finished");
  assert.equal((await answer.json()).accepted, "slow-1");
  assert.equal(child.status, "in_review", "still working");
  // A redelivery while it's still going changes nothing, and isn't remembered yet.
  const meanwhile = await deliver("slow-1");
  assert.equal(meanwhile.status, 409);
  assert.equal((await meanwhile.json()).inProgress, "slow-1");
  // The watchdog saves the same state file every tick: a crash after it can still be redelivered.
  env.state.touch();
  env.state.save();
  assert.equal(createStateStore(env.ctx.config.stateFile).deliveries.has("slow-1"), false, "a crash now can be redelivered");
  await relay.idle();
  assert.equal(child.status, "done");
  assert.equal(db.patches.length, 1);
  assert.equal(relay.stats.answeredLate, 1);
  assert.equal(createStateStore(env.ctx.config.stateFile).deliveries.has("slow-1"), true);

  // Slow and then failing: forgotten, on disk too, so a Redeliver tries again.
  child.status = "in_review";
  child.executionState = waitingOnMe;
  fake.slow("GET", /^\/api\/issues\/ACM-1$/, 400);
  fake.fail("PATCH", /^\/api\/issues\/ACM-2$/, 500);
  assert.equal((await deliver("slow-2")).status, 202);
  await relay.idle();
  assert.equal(relay.stats.failed, 1);
  assert.equal(createStateStore(env.ctx.config.stateFile).deliveries.has("slow-2"), false);
  const redelivered = await deliver("slow-2");
  assert.equal(redelivered.status, 200);
  assert.equal(child.status, "done");
});

test("an issue that doesn't exist is still 'not found', not a failure", async (t) => {
  const { relay } = await relayEnv(t);
  const r = await relay.handle("pull_request", { action: "closed", pull_request: pr({ title: "ACM-99: gone", head: { ref: "x" }, body: "" }), repository: repo, sender: owner });
  assert.equal(r.action, "none");
  assert.match(r.reason, /no Paperclip issue found/);
});

test("a merge whose issue isn't waiting on you says so, and doesn't read as an approval", async (t) => {
  const { relay, db } = await relayEnv(t);
  const { child } = seed(db);
  child.executionState = { status: "pending", currentStageType: "review", currentParticipant: { type: "agent", agentId: "a1" } };
  await relay.handle("pull_request", { action: "closed", pull_request: pr(), repository: repo, sender: owner });
  const [note] = db.comments;
  assert.doesNotMatch(note.body, /^Approved:/);
  assert.match(note.body, /^PR #8 merged into `main` by @owner/);
  assert.match(note.body, /_Not recorded as a decision: it is in_progress with no stage waiting on you\._/);
});

test("an organisation webhook's ping, which names no repository, is answered", async (t) => {
  const { relay } = await relayEnv(t);
  assert.deepEqual(await relay.handle("ping", { zen: "Keep it logically awesome.", hook: { type: "Organization" } }), { pong: true, zen: "Keep it logically awesome." });
});
