// Which issue your decision on a PR goes to: the PR's own (or its subtask or blocker), never one
// the PR only mentions, and never one that has an open PR of its own (decisions.mjs resolveTarget).

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { ids, uuid } from "./fake-paperclip.mjs";
import { pull, startFakeGitHub } from "./fake-github.mjs";
import { createRelay } from "../src/relay.mjs";
import { createWatchdog } from "../src/watchdog.mjs";
import { decisionNote, workProductPr } from "../src/decisions.mjs";

const REPO = "org/app";
const repository = { full_name: REPO };
const owner = { login: "Owner" };
const waitingOnMe = () => ({
  status: "pending", currentStageType: "approval", currentParticipant: { type: "user", userId: ids.user },
  returnAssignee: { type: "agent", agentId: "a-implementer" },
});
const withReviewer = () => ({ status: "pending", currentStageType: "review", currentParticipant: { type: "agent", agentId: "a-reviewer" }, returnAssignee: { type: "agent", agentId: "a-implementer" } });
const lists = (number, extra = {}) => ({ type: "pull_request", url: `https://github.com/org/app/pull/${number}`, status: "active", ...extra });

async function env(t, extra = {}, { token = true } = {}) {
  const gh = await startFakeGitHub();
  const clock = { now: Date.now() };
  const e = await setup({
    env: {
      GITHUB_WEBHOOK_SECRET: "s", GITHUB_OWNER_LOGIN: "Owner", GITHUB_REPOS: REPO, RELAY_PORT: "0", WATCHDOG_STALL_SEC: "180", WATCHDOG_CI_RUNS: "false",
      ...(token ? { GITHUB_TOKEN: gh.token, GITHUB_API: gh.url } : {}), ...extra,
    },
    now: () => clock.now,
  });
  t.after(async () => {
    await e.close();
    await gh.close();
  });
  gh.pulls[REPO] = [];
  const relay = createRelay(e.ctx, e.state, { sleep: async () => {} });
  const add = (identifier, fields = {}) => {
    const issue = { id: uuid(), identifier, companyId: ids.company, status: "in_progress", ...fields };
    e.db.issues.push(issue);
    return issue;
  };
  const waiting = (identifier, fields = {}) => add(identifier, { status: "in_review", assigneeUserId: ids.user, executionState: waitingOnMe(), ...fields });
  const openPr = (number, fields = {}) => {
    const p = pull(number, fields);
    gh.pulls[REPO].push(p);
    return p;
  };
  const merge = async (p) => {
    Object.assign(p, { state: "closed", merged: true, merged_at: new Date(clock.now).toISOString(), merge_commit_sha: "abcdef1234567890" });
    const result = await relay.handle("pull_request", { action: "closed", pull_request: { ...p }, repository, sender: owner });
    await relay.idle();
    return result;
  };
  const review = async (p, state, body) => {
    const result = await relay.handle("pull_request_review", { action: "submitted", pull_request: { ...p }, review: { id: 5, state, body, html_url: `${p.html_url}#r5` }, repository, sender: owner });
    await relay.idle();
    return result;
  };
  // GitHub sends a comment's PR as an issue: no branch.
  const comment = async (p, body) => {
    const { head: _none, base: _base, mergeable: _m, ...issue } = p;
    const result = await relay.handle("issue_comment", { action: "created", issue: { ...issue, pull_request: {} }, comment: { body, html_url: `${p.html_url}#c1` }, repository, sender: owner });
    await relay.idle();
    return result;
  };
  const written = (issue) => [...e.db.patches.filter((p) => p.issueId === issue.id), ...e.db.comments.filter((c) => c.issueId === issue.id && !c.authorAgentId)];
  return { ...e, gh, clock, relay, add, waiting, openPr, merge, review, comment, written };
}

// PR #41 is ACM-1's, whose review is still with an agent. Its body mentions ACM-2, which waits on
// your approval of its own PR #52.
function mentioned(e, { ownPr = true } = {}) {
  const A = e.add("ACM-1", { status: "in_review", executionState: withReviewer() });
  const B = e.waiting("ACM-2");
  if (ownPr) e.db.workProducts[B.id] = [lists(52)];
  e.openPr(52, { title: "ACM-2: its own work" });
  const p = e.openPr(41, { title: "ACM-1: fix the parser", head: { ref: "acm-1-parser", sha: "s41" }, body: "Leaves the export alone (ACM-2 does that).\n\nCloses ACM-1" });
  return { A, B, p };
}

test("a merge whose PR only mentions the issue that waits on you leaves that issue alone; the PR's own is approved when it reaches the stage", async (t) => {
  for (const ownPr of [true, false]) {
    const e = await env(t);
    const { A, B, p } = mentioned(e, { ownPr });
    const result = await e.merge(p);
    assert.equal(result.identifier, "ACM-1");
    assert.equal(result.code, "not-waiting");
    assert.equal(e.written(B).length, 0, "nothing written to the issue it mentions");
    assert.equal(B.status, "in_review");
    assert.equal(A.status, "in_review");

    // ACM-1's reviewer hands it to the approval stage, after the merge.
    e.clock.now += 4 * 60_000;
    const at = new Date(e.clock.now).toISOString();
    Object.assign(A, { executionState: waitingOnMe(), assigneeUserId: ids.user, updatedAt: at });
    e.db.workProducts[A.id] = [lists(41)];
    e.db.activity.push({ id: uuid(), action: "issue.updated", entityType: "issue", entityId: A.id, actorType: "agent", actorId: "a-implementer", agentId: "a-implementer", createdAt: at, details: { changes: { status: { from: "in_progress", to: "in_review" } } } });
    e.clock.now += 60_000;
    await createWatchdog(e.ctx, e.state).tick();
    assert.equal(A.status, "done", "watchdog 23 approves the PR's own issue");
    assert.equal(B.status, "in_review");
  }
});

test("Request changes, /changes, /approve and a plain comment never reach an issue the PR only mentions", async (t) => {
  for (const act of [
    (e, p) => e.review(p, "changes_requested", "Rename it"),
    (e, p) => e.review(p, "commented", "/approve"),
    (e, p) => e.comment(p, "/changes Rename it"),
    (e, p) => e.comment(p, "/approve"),
    (e, p) => e.comment(p, "Looks close"),
  ]) {
    const e = await env(t);
    const { B, p } = mentioned(e, { ownPr: false });
    const result = await act(e, p);
    assert.equal(result.identifier, "ACM-1");
    assert.equal(result.action, "comment");
    assert.equal(e.written(B).length, 0);
    assert.equal(e.db.patches.length, 0);
  }
});

test("an issue only named in the body that lists the merged PR as its work product is approved", async (t) => {
  const e = await env(t);
  e.add("ACM-1");
  const B = e.waiting("ACM-2");
  e.db.workProducts[B.id] = [lists(41)];
  const p = e.openPr(41, { title: "ACM-1: fix the parser", body: "Reviewed in ACM-2." });
  const result = await e.merge(p);
  assert.deepEqual([result.identifier, result.action], ["ACM-2", "approve"]);
  assert.equal(B.status, "done");
});

test("a body whose only identifier is the issue goes on working; several, with nothing that ties one to the PR, decide nothing", async (t) => {
  const link = "https://paperclip.example.com/ACM/issues";
  const one = await env(t);
  const A = one.waiting("ACM-1");
  const only = one.openPr(41, { title: "Fix the parser", head: { ref: "fix-parser", sha: "s" }, body: `Fixes it.\n\n[ACM-1](${link}/ACM-1)` });
  assert.equal((await one.merge(only)).action, "approve");
  assert.equal(A.status, "done");

  const two = await env(t);
  const first = two.add("ACM-3");
  const B = two.waiting("ACM-2");
  const p = two.openPr(42, { title: "Fix the parser", head: { ref: "fix-parser", sha: "s" }, body: "Found in ACM-3; the rest is tracked in ACM-2." });
  const merged = await two.merge(p);
  assert.equal(merged.code, "untied");
  assert.equal(merged.identifier, "ACM-3");
  assert.equal(two.db.patches.length, 0);
  assert.equal(two.written(B).length, 0);
  assert.match(two.written(first)[0].body, /_Not recorded as a decision: nothing says which issue this PR belongs to: its title and branch name none, and none of those it mentions \(ACM-3, ACM-2\) lists it as a work product\./);
  await two.comment(p, "/approve");
  assert.match(two.gh.comments.at(-1).body, /nothing says which one it belongs to/);
  assert.equal(two.db.patches.length, 0);
});

test("an identifier later in the title is a mention when the branch names the PR's own issue", async (t) => {
  const e = await env(t);
  const own = e.waiting("ACM-1");
  const other = e.waiting("ACM-5");
  const p = e.openPr(41, { title: "Fix the parser broken by ACM-5", head: { ref: "acm-1-parser", sha: "s" } });
  assert.equal((await e.merge(p)).identifier, "ACM-1");
  assert.equal(own.status, "done");
  assert.equal(other.status, "in_review");
});

test("a title and a workspace branch that name different issues: the title's is the PR's own", async (t) => {
  const e = await env(t);
  const own = e.add("ACM-1", { status: "in_review", executionState: withReviewer() });
  const other = e.waiting("ACM-5");
  e.db.executionWorkspaces.push({ id: uuid(), companyId: ids.company, sourceIssueId: other.id, mode: "isolated_workspace", status: "active", branchName: "shared" });
  const result = await e.merge(e.openPr(41, { title: "ACM-1: fix the parser", head: { ref: "shared", sha: "s" } }));
  assert.equal(result.identifier, "ACM-1");
  assert.equal(own.status, "in_review");
  assert.equal(e.written(other).length, 0);

  const only = await e.merge(e.openPr(42, { title: "Fix the parser", head: { ref: "shared", sha: "s" }, body: "Found in ACM-1; see ACM-7." }));
  assert.equal(only.identifier, "ACM-5", "without a title, the branch's workspace says");
  assert.equal(other.status, "done");
});

test("a /approve on a PR whose branch names its issue: the branch is read from GitHub, and the issue the body mentions is left", async (t) => {
  const e = await env(t);
  const own = e.waiting("ACM-1");
  const B = e.waiting("ACM-2");
  const p = e.openPr(41, { title: "Fix the parser", head: { ref: "acm-1-parser", sha: "s" }, body: "The rest is tracked in ACM-2." });
  const result = await e.comment(p, "/approve");
  assert.deepEqual([result.identifier, result.action], ["ACM-1", "approve"]);
  assert.equal(own.status, "done");
  assert.equal(e.written(B).length, 0);
});

test("a blocker or subtask that has an open PR of its own is never approved by another PR's merge; once that PR is closed, as before", async (t) => {
  for (const relation of ["blocker", "subtask"]) {
    for (const token of [true, false]) {
      const e = await env(t, {}, { token });
      const A = e.add("ACM-1", { status: relation === "blocker" ? "blocked" : "in_progress" });
      const B = e.waiting("ACM-2", relation === "subtask" ? { parentId: A.id } : {});
      if (relation === "blocker") A.blockedBy = [{ id: B.id, identifier: "ACM-2", status: "in_review" }];
      const product = { type: "pull_request", externalId: "org/app#52", status: "ready_for_review" };
      e.db.workProducts[B.id] = [product];
      const own = e.openPr(52, { title: "ACM-2: its own work" });
      const label = `${relation}, ${token ? "GitHub's state" : "the work product's own"}`;
      const result = await e.merge(e.openPr(41, { title: "ACM-1: fix the parser" }));
      assert.equal(result.identifier, "ACM-1", label);
      assert.deepEqual(result.passedOver, ["ACM-2 (PR #52 is open)"], label);
      assert.equal(e.written(B).length, 0, label);
      assert.equal((await e.review(e.openPr(42, { title: "ACM-1: more" }), "changes_requested", "No")).identifier, "ACM-1", label);
      assert.equal(e.written(B).length, 0, label);

      own.state = "closed";
      if (!token) product.metadata = { repo: REPO, number: 52, state: "closed" };
      assert.equal((await e.merge(e.openPr(43, { title: "ACM-1: the last of it" }))).identifier, "ACM-2", label);
      assert.equal(B.status, "done", label);
    }
  }
});

test("the PR's own issue with a second PR still open: the first merge doesn't approve it, the last one does; Request changes is recorded", async (t) => {
  const e = await env(t);
  const A = e.waiting("ACM-1");
  e.db.workProducts[A.id] = [lists(41), lists(42)];
  const one = e.openPr(41, { title: "ACM-1: part one" });
  const two = e.openPr(42, { title: "ACM-1: part two" });
  const first = await e.merge(one);
  assert.equal(first.code, "open-pr");
  assert.equal(e.db.patches.length, 0);
  assert.equal(A.status, "in_review");
  assert.match(e.written(A)[0].body, /^PR #41 merged into `main`[\s\S]*_Not recorded as a decision: ACM-1 lists another pull request that is still open \(PR #42\)\. Merging the last one approves it, or `pch approve ACM-1`\._/);

  await e.comment(two, "/changes Split it");
  assert.equal(A.status, "in_progress", "a change request on one of its PRs is still one");
  Object.assign(A, { status: "in_review", executionState: waitingOnMe() });
  assert.equal((await e.merge(two)).action, "approve");
  assert.equal(A.status, "done");
});

test("with another PR of the issue open, a merge neither closes it with its stages wiped nor takes it out of a block; the keep-open marker still hands it back", async (t) => {
  const wiped = await env(t);
  const W = wiped.add("ACM-1", { status: "in_review" });
  wiped.db.activity.push({ id: uuid(), action: "issue.updated", entityType: "issue", entityId: W.id, actorType: "agent", actorId: "a", agentId: "a", createdAt: new Date().toISOString(), details: { changes: { executionPolicy: { from: { stages: [{ id: "s" }] }, to: null } } } });
  wiped.db.workProducts[W.id] = [lists(42)];
  wiped.openPr(42, { title: "ACM-1: part two" });
  assert.equal((await wiped.merge(wiped.openPr(41, { title: "ACM-1: part one" }))).code, "open-pr");
  assert.equal(W.status, "in_review");

  const blocked = await env(t);
  const K = blocked.add("ACM-1", { status: "blocked", assigneeAgentId: uuid(), executionPolicy: { stages: [{ id: "s1", type: "approval", participants: [{ type: "user", userId: ids.user }] }] } });
  blocked.db.workProducts[K.id] = [lists(42)];
  blocked.openPr(42, { title: "ACM-1: part two" });
  assert.equal((await blocked.merge(blocked.openPr(41, { title: "ACM-1: part one" }))).code, "open-pr");
  assert.equal(K.status, "blocked");

  const step = await env(t);
  const S = step.waiting("ACM-1", { description: "Two slices. Merge does not complete this issue." });
  step.db.workProducts[S.id] = [lists(42)];
  step.openPr(42, { title: "ACM-1: part two" });
  assert.equal((await step.merge(step.openPr(41, { title: "ACM-1: part one" }))).action, "changes");
  assert.equal(S.status, "in_progress");
});

test("workProductPr reads the PR from its URL, its metadata or its externalId; decisionNote explains the two new reasons", () => {
  assert.deepEqual(workProductPr(lists(12)), { repo: REPO, number: 12 });
  assert.deepEqual(workProductPr({ type: "pull_request", metadata: { repo: "Org/App", number: "12" } }), { repo: REPO, number: 12 });
  assert.deepEqual(workProductPr({ type: "pull_request", externalId: "org/app#12" }), { repo: REPO, number: 12 });
  assert.equal(workProductPr({ type: "pull_request", externalId: "12" }), null);
  const base = { kind: "approve", asked: "Your `/approve`", identifiers: ["ACM-1"] };
  const open = decisionNote({ ...base, result: { identifier: "ACM-1", action: "comment", code: "open-pr", openPrs: ["PR #42"] } });
  assert.match(open, /ACM-1 lists another pull request that is still open \(PR #42\)/);
  assert.match(open, /Your text was added to ACM-1 as a comment\./);
});
