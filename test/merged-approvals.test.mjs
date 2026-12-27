// Watchdog 23: an issue back at your approval stage after you merged its PR.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { ids, uuid } from "./fake-paperclip.mjs";
import { pull, startFakeGitHub } from "./fake-github.mjs";
import { createRelay } from "../src/relay.mjs";
import { createWatchdog } from "../src/watchdog.mjs";
import { loadConfig } from "../src/config.mjs";
import { namedRefs } from "../src/decisions.mjs";

const REPO = "org/app";
const MARKER = "Merge does not complete this issue";
const iso = (ms) => new Date(ms).toISOString();

async function env23(t, extra = {}) {
  const gh = await startFakeGitHub();
  const clock = { now: Date.now() };
  const env = await setup({
    env: {
      GITHUB_TOKEN: gh.token, GITHUB_API: gh.url, GITHUB_REPOS: REPO, GITHUB_WEBHOOK_SECRET: "s", GITHUB_OWNER_LOGIN: "Owner", RELAY_PORT: "0",
      WATCHDOG_STALL_SEC: "180", WATCHDOG_CI_RUNS: "false", ...extra,
    },
    now: () => clock.now,
  });
  t.after(async () => {
    await env.close();
    await gh.close();
  });
  const engineer = { id: uuid(), companyId: ids.company, name: "Engineer", status: "idle", adapterType: "claude_local" };
  env.db.agents.push(engineer);
  return {
    ...env, gh, clock, engineer,
    relay: createRelay(env.ctx, env.state, { sleep: async () => {} }),
    watchdog: createWatchdog(env.ctx, env.state),
    later: (min) => (clock.now += min * 60_000),
  };
}

let n = 700;
// The engineer hands the issue to the board's approval stage, with `handOff` as its comment.
function handOff(env, issue, body, at = env.clock.now) {
  Object.assign(issue, {
    status: "in_review", assigneeAgentId: null, assigneeUserId: ids.user, updatedAt: iso(at),
    executionState: {
      status: "pending", currentStageType: "approval", currentParticipant: { type: "user", userId: ids.user },
      returnAssignee: { type: "agent", agentId: env.engineer.id },
    },
  });
  env.db.comments.push({ id: uuid(), issueId: issue.id, identifier: issue.identifier, authorType: "agent", authorAgentId: env.engineer.id, authorUserId: null, body, createdAt: iso(at) });
  env.db.activity.push({ id: uuid(), action: "issue.updated", entityType: "issue", entityId: issue.id, actorType: "agent", actorId: env.engineer.id, agentId: env.engineer.id,
    createdAt: iso(at), details: { changes: { status: { from: "in_progress", to: "in_review" } } } });
}

function newIssue(env, fields = {}) {
  n += 1;
  const issue = { id: uuid(), identifier: `ACM-${n}`, companyId: ids.company, title: "Fix the parser", description: "Fix it.", status: "in_progress", assigneeAgentId: env.engineer.id, updatedAt: iso(env.clock.now), ...fields };
  env.db.issues.push(issue);
  return issue;
}

// The PR, open on GitHub, listed as the issue's work product.
function prOf(env, issue, number) {
  const p = pull(number, { title: `${issue.identifier}: fix the parser` });
  (env.gh.pulls[REPO] ??= []).push(p);
  env.db.workProducts[issue.id] = [...(env.db.workProducts[issue.id] ?? []), { id: uuid(), type: "pull_request", url: p.html_url, status: "active" }];
  return p;
}

// The PR merges: GitHub's record of it, and the relay's webhook (sent by `sender`, who queued it).
async function merge(env, issue, p, { sender = "Owner", mergedBy = "github-merge-queue[bot]" } = {}) {
  Object.assign(p, { state: "closed", merged: true, merged_at: iso(env.clock.now), merged_by: { login: mergedBy }, merge_commit_sha: "abcdef1234567890" });
  return env.relay.handle("pull_request", { action: "closed", pull_request: { ...p }, repository: { full_name: REPO }, sender: { login: sender } });
}

const approvals = (env, issue) => env.db.patches.filter((p) => p.issueId === issue.id && p.body.status === "done");
const leftLines = (env) => env.logs.filter((l) => l.msg === "watchdog: an issue back at your approval stage after its PR merged is left to you");

test("handed back to your approval stage after your merge: approved once, as your merge would have", async (t) => {
  const env = await env23(t);
  const issue = newIssue(env);
  const p = prOf(env, issue, 41);
  handOff(env, issue, `Ready for review: PR #41.\n\n${MARKER}: return it to the engineer after merge to tick the checklist line.`);
  env.later(30);
  const relayed = await merge(env, issue, p);
  assert.equal(relayed.action, "changes", "the merge sent it back for the rest of the work");
  assert.equal(issue.status, "in_progress");

  // The engineer does the rest and hands it back.
  env.later(60);
  handOff(env, issue, "The rest is done: the checklist line is ticked.");
  env.later(1);
  await env.watchdog.tick();
  const [approval, ...more] = approvals(env, issue);
  assert.equal(more.length, 0);
  assert.equal(issue.status, "done");
  assert.match(approval.body.comment, /^Approved: PR #41 merged into `main` by @Owner \(abcdef123456\) on /);
  assert.match(approval.body.comment, /It came back to your approval stage after the merge, and its hand-off doesn't say there is more to do\./);
  assert.match(approval.body.comment, /Relayed from GitHub by Paperclip Helper/);
  assert.equal(env.watchdog.stats.mergedApprovals, 1);
  const note = env.logs.find((l) => l.msg === "watchdog: a note for the board" && /approved/.test(l.text));
  assert.match(note.text, /ACM-\d+: back at your approval stage after you merged PR #41; approved/);

  env.later(5);
  await env.watchdog.tick();
  assert.equal(approvals(env, issue).length, 1, "once");
});

test("a hand-off back that still says the merge doesn't complete it, an open PR, or a branch that moved on: left to you", async (t) => {
  const env = await env23(t);
  const still = newIssue(env);
  const p1 = prOf(env, still, 51);
  handOff(env, still, `PR #51 is ready. ${MARKER}: the rollout remains.`);
  env.later(10);
  await merge(env, still, p1);
  env.later(30);
  handOff(env, still, `Part one done. ${MARKER}: the rollout still remains.`);

  const open = newIssue(env);
  const p2 = prOf(env, open, 52);
  handOff(env, open, `PR #52 is ready. ${MARKER}: a follow-up PR is coming.`);
  env.later(10);
  await merge(env, open, p2);
  prOf(env, open, 53); // the follow-up, still open
  env.later(30);
  handOff(env, open, "All done.");

  const moved = newIssue(env);
  const p3 = prOf(env, moved, 54);
  handOff(env, moved, `PR #54 is ready. ${MARKER}: one more commit.`);
  env.later(10);
  await merge(env, moved, p3);
  env.gh.branches[REPO] = { [p3.head.ref]: { name: p3.head.ref, commit: { sha: "sha-54-later" } } };
  env.later(30);
  handOff(env, moved, "All done.");

  env.later(1);
  await env.watchdog.tick();
  env.later(5);
  await env.watchdog.tick();
  for (const issue of [still, open, moved]) assert.equal(approvals(env, issue).length, 0, issue.identifier);
  const left = leftLines(env);
  assert.equal(left.length, 3, "said once each");
  assert.match(left.find((l) => l.issue === still.identifier).reason, /its hand-off says the merge doesn't complete it/);
  assert.match(left.find((l) => l.issue === open.identifier).reason, /PR #53 is still open/);
  assert.match(left.find((l) => l.issue === moved.identifier).reason, /its branch has moved on since PR #54 merged/);
});

test("a merge that wasn't yours (an agent's re-queue) is never approved for you", async (t) => {
  const env = await env23(t);
  const issue = newIssue(env);
  const p = prOf(env, issue, 61);
  handOff(env, issue, `PR #61 is queued again. ${MARKER}: the checklist needs a tick.`);
  env.later(10);
  await merge(env, issue, p, { sender: "agent-bot" });
  env.later(30);
  handOff(env, issue, "Checklist ticked; all done.");
  env.later(1);
  await env.watchdog.tick();
  assert.equal(approvals(env, issue).length, 0);
  assert.match(leftLines(env)[0].reason, /PR #61 wasn't merged by you/);
});

test("your own direct merge, from before the Helper recorded merges, counts by GitHub's merged_by", async (t) => {
  const env = await env23(t);
  const issue = newIssue(env);
  const p = prOf(env, issue, 62);
  Object.assign(p, { state: "closed", merged: true, merged_at: iso(env.clock.now), merged_by: { login: "Owner" }, merge_commit_sha: "1234567890abcdef" });
  env.later(30);
  handOff(env, issue, "The follow-up record is updated. Nothing left.");
  env.later(1);
  await env.watchdog.tick();
  assert.equal(issue.status, "done");
});

test("at your approval stage when the PR merged, the merge decided on another issue: approved only if its hand-off says the merge completes it", async (t) => {
  const env = await env23(t);
  // The re-review issue lists the PR and waits on you; the source issue too, naming the same PR.
  const review = newIssue(env, { title: "Re-review the PR" });
  const p = prOf(env, review, 71);
  handOff(env, review, "Approved head c0ffee1. Ready for the board.");
  const source = newIssue(env, { title: "Build the parser" });
  env.db.workProducts[source.id] = [{ id: uuid(), type: "pull_request", url: p.html_url, status: "active" }];
  handOff(env, source, `PR #71 (${p.html_url}) is in re-review on ${review.identifier}. Merge completes this issue.`);
  const other = newIssue(env, { title: "Another source" });
  env.db.workProducts[other.id] = [{ id: uuid(), type: "pull_request", url: p.html_url, status: "active" }];
  handOff(env, other, `PR #71 (${p.html_url}) covers part of this.`);
  env.later(10);
  const relayed = await merge(env, review, p);
  assert.equal(relayed.identifier, review.identifier);
  assert.equal(review.status, "done");

  env.later(1);
  await env.watchdog.tick();
  assert.equal(source.status, "done", "its hand-off says the merge completes it");
  assert.match(approvals(env, source)[0].body.comment, /It was waiting on you for the same merge, which was recorded on ACM-\d+, and its hand-off says the merge completes it\./);
  assert.equal(other.status, "in_review", "no such statement: left");
  assert.match(leftLines(env).find((l) => l.issue === other.identifier).reason, /it was at your approval stage before the merge, and its hand-off doesn't say the merge completes it/);
});

test("WATCHDOG_APPROVE_MERGED off, or a dry run: nothing approved", async (t) => {
  assert.equal(loadConfig({}).config.watchdogApproveMerged, true);
  assert.equal(loadConfig({ WATCHDOG_APPROVE_MERGED: "false" }).config.watchdogApproveMerged, false);
  assert.equal(loadConfig({}).config.relayMergeCompletesMarker, "Merge completes this issue");
  for (const extra of [{ WATCHDOG_APPROVE_MERGED: "false" }, { DRY_RUN: "true" }]) {
    const env = await env23(t, extra);
    const issue = newIssue(env);
    const p = prOf(env, issue, 81);
    Object.assign(p, { state: "closed", merged: true, merged_at: iso(env.clock.now), merged_by: { login: "Owner" }, merge_commit_sha: "1234567890abcdef" });
    env.later(30);
    handOff(env, issue, "All done.");
    env.later(1);
    await env.watchdog.tick();
    assert.equal(issue.status, "in_review", JSON.stringify(extra));
    assert.equal(approvals(env, issue).length, 0);
  }
});

test("a merged PR the issue only mentions (not its own), or an old direct merge, approves nothing", async (t) => {
  const env = await env23(t);
  // Another issue's PR, merged directly three days ago, named in an investigation's hand-off.
  const other = pull(12, { title: "ACM-1: something else" });
  Object.assign(other, { state: "closed", merged: true, merged_at: iso(env.clock.now - 3 * 86_400_000), merged_by: { login: "Owner" }, merge_commit_sha: "1234567890abcdef" });
  (env.gh.pulls[REPO] ??= []).push(other);
  const investigation = newIssue(env, { title: "Investigate the crash" });
  handOff(env, investigation, `Written up. The crash came in with ${other.html_url}; a fix needs your decision.`);

  // Its own PR, merged directly eight days ago: past the relay's week, too old to take for this round.
  const stale = newIssue(env);
  const p = prOf(env, stale, 91);
  Object.assign(p, { state: "closed", merged: true, merged_at: iso(env.clock.now - 8 * 86_400_000), merged_by: { login: "Owner" }, merge_commit_sha: "1234567890abcdef" });
  handOff(env, stale, "All done.");

  env.later(5);
  await env.watchdog.tick();
  assert.equal(investigation.status, "in_review");
  assert.equal(stale.status, "in_review");
  assert.match(leftLines(env).find((l) => l.issue === investigation.identifier).reason, /PR #12 isn't this issue's own/);
  assert.match(leftLines(env).find((l) => l.issue === stale.identifier).reason, /merged more than a week ago/);
});

test("a PR of the issue closed unmerged since the merge, or your comment since the merge: left to you", async (t) => {
  const env = await env23(t);
  const abandoned = newIssue(env);
  const p1 = prOf(env, abandoned, 92);
  handOff(env, abandoned, `PR #92 is ready. ${MARKER}: a follow-up PR is coming.`);
  env.later(10);
  await merge(env, abandoned, p1);
  env.later(10);
  const follow = prOf(env, abandoned, 93);
  Object.assign(follow, { state: "closed", merged: false, closed_at: iso(env.clock.now) });
  env.later(20);
  handOff(env, abandoned, "All done.");

  const reviewed = newIssue(env);
  const p2 = prOf(env, reviewed, 94);
  handOff(env, reviewed, `PR #94 is ready. ${MARKER}: the record needs updating.`);
  env.later(10);
  await merge(env, reviewed, p2);
  env.later(10);
  handOff(env, reviewed, "Record updated.");
  // You asked for more at your approval stage since the merge; the agent hands it back again.
  env.later(5);
  env.db.comments.push({ id: uuid(), issueId: reviewed.id, identifier: reviewed.identifier, authorType: "user", authorAgentId: null, authorUserId: ids.user, body: "Also update the changelog.", createdAt: iso(env.clock.now) });
  env.later(20);
  handOff(env, reviewed, "Changelog updated too.");

  env.later(1);
  await env.watchdog.tick();
  assert.equal(abandoned.status, "in_review");
  assert.equal(reviewed.status, "in_review");
  assert.match(leftLines(env).find((l) => l.issue === abandoned.identifier).reason, /PR #93 was closed without merging after PR #92 merged/);
  assert.match(leftLines(env).find((l) => l.issue === reviewed.identifier).reason, /you commented on it after PR #94 merged/);
});

test("a hand-off that answers the completes phrase with no doesn't count", async (t) => {
  const env = await env23(t);
  const review = newIssue(env, { title: "Re-review the PR" });
  const p = prOf(env, review, 95);
  handOff(env, review, "Approved head c0ffee1. Ready for the board.");
  const source = newIssue(env, { title: "Build the parser" });
  env.db.workProducts[source.id] = [{ id: uuid(), type: "pull_request", url: p.html_url, status: "active" }];
  handOff(env, source, `PR #95 is in re-review on ${review.identifier}.\n\n**Merge completes this issue:** **No** (the rollout remains).`);
  env.later(10);
  await merge(env, review, p);
  env.later(1);
  await env.watchdog.tick();
  assert.equal(source.status, "in_review");
});

test("your status change since the merge, without a comment, leaves it to you too; the relay's own hand-back doesn't", async (t) => {
  const env = await env23(t);
  const issue = newIssue(env);
  const p = prOf(env, issue, 96);
  handOff(env, issue, `PR #96 is ready. ${MARKER}: the record needs updating.`);
  env.later(10);
  await merge(env, issue, p);
  // The relay's hand-back, as Paperclip logs it: a user's status change made with its (signed) comment.
  env.db.activity.push({ id: uuid(), action: "issue.updated", entityType: "issue", entityId: issue.id, actorType: "user", actorId: ids.user, createdAt: iso(env.clock.now), details: { source: "comment", changes: { status: { from: "in_review", to: "in_progress" } } } });
  const control = newIssue(env);
  const p2 = prOf(env, control, 97);
  handOff(env, control, `PR #97 is ready. ${MARKER}: the record needs updating.`);
  await merge(env, control, p2);
  env.db.activity.push({ id: uuid(), action: "issue.updated", entityType: "issue", entityId: control.id, actorType: "user", actorId: ids.user, createdAt: iso(env.clock.now), details: { source: "comment", changes: { status: { from: "in_review", to: "in_progress" } } } });
  env.later(10);
  handOff(env, issue, "Record updated.");
  // You move it to backlog and back without a word; the agent hands it back again.
  env.later(5);
  env.db.activity.push({ id: uuid(), action: "issue.updated", entityType: "issue", entityId: issue.id, actorType: "user", actorId: ids.user, createdAt: iso(env.clock.now), details: { changes: { status: { from: "in_review", to: "in_progress" } } } });
  env.later(10);
  handOff(env, issue, "Record updated again.");
  handOff(env, control, "Record updated.");
  env.later(1);
  await env.watchdog.tick();
  assert.equal(issue.status, "in_review");
  assert.match(leftLines(env).find((l) => l.issue === issue.identifier).reason, /you changed its status after PR #96 merged/);
  assert.equal(control.status, "done", "the relay's own hand-back isn't yours");
});

// ---------------------------------------------------------------- PRs a comment only mentions

const noteOf = (env, issue) => env.logs.filter((l) => l.msg === "watchdog: a note for the board" && l.text.startsWith(`${issue.identifier} waits for your approval`));

// Another issue's PR, in GitHub's own terms.
function otherPr(env, number, fields = {}) {
  const p = pull(number, { title: `ACM-1: another change ${number}`, ...fields });
  (env.gh.pulls[REPO] ??= []).push(p);
  return p;
}
const mergedFields = (env, by = "Owner") => ({ state: "closed", merged: true, merged_at: iso(env.clock.now), merged_by: { login: by }, merge_commit_sha: "fedcba0987654321" });

// The issue's own PR merges while the issue is with its agent, so the merge approves nothing.
async function ownMergedEarly(env, number) {
  const issue = newIssue(env);
  const p = prOf(env, issue, number);
  assert.equal((await merge(env, issue, p)).action, "comment", "not at your stage yet");
  return issue;
}

test("another issue's PR a comment names, merged after the issue's own: the issue's own merge still approves it", async (t) => {
  const env = await env23(t);
  const issue = await ownMergedEarly(env, 101);
  env.later(60);
  const blocker = otherPr(env, 102, mergedFields(env));
  env.later(5);
  handOff(env, issue, `PR #101 is merged. The blocker's fix, ${blocker.html_url}, is in too. Merge completes this issue.`);
  env.later(1);
  await env.watchdog.tick();
  assert.equal(issue.status, "done");
  assert.match(approvals(env, issue)[0].body.comment, /^Approved: PR #101 merged into `main` by @Owner/);
});

test("another issue's PR a comment names, still open or closed without merging: the issue is approved", async (t) => {
  const env = await env23(t);
  const issue = await ownMergedEarly(env, 111);
  const gone = await ownMergedEarly(env, 113);
  env.later(60);
  const open = otherPr(env, 112);
  const closed = otherPr(env, 114, { state: "closed", merged: false, closed_at: iso(env.clock.now) });
  handOff(env, issue, `PR #111 is merged. ${open.html_url} builds on it.`);
  handOff(env, gone, `PR #113 is merged. ${closed.html_url} was given up.`);
  env.later(1);
  await env.watchdog.tick();
  assert.equal(issue.status, "done");
  assert.equal(gone.status, "done");
});

test("an open PR that may be the issue's still stops the approval: named after it further on in the title, on its branch name, or naming no issue", async (t) => {
  const env = await env23(t);
  for (const [i, fields] of [
    (id) => ({ title: `Follow-up for ${id}` }),
    (id) => ({ title: "Follow-up", head: { ref: `${id.toLowerCase()}-part-two`, sha: "x" } }),
    () => ({ title: "Follow-up" }),
  ].entries()) {
    const issue = await ownMergedEarly(env, 121 + i * 10);
    env.later(10);
    const open = otherPr(env, 122 + i * 10, fields(issue.identifier));
    handOff(env, issue, `Done. The follow-up is ${open.html_url}.`);
    env.later(4);
    await env.watchdog.tick();
    assert.equal(issue.status, "in_review", `case ${i}`);
    assert.match(leftLines(env).find((l) => l.issue === issue.identifier).reason, new RegExp(`PR #${122 + i * 10} is still open`));
  }
});

test("the issue's own PRs are found however many others its comments name", async (t) => {
  const env = await env23(t);
  // Its own PR is known only by its title, and its link comes after four others.
  const known = (number) => {
    const issue = newIssue(env);
    const p = pull(number, { title: `${issue.identifier}: fix the parser` });
    env.gh.pulls[REPO] = [...(env.gh.pulls[REPO] ?? []), p];
    return { issue, p };
  };
  const others = [141, 142, 143, 144].map((n) => otherPr(env, n, mergedFields(env)));
  const list = others.map((o) => o.html_url).join(" ");
  const a = known(145);
  await merge(env, a.issue, a.p);
  const b = known(146);
  await merge(env, b.issue, b.p);
  const next = pull(147, { title: `${b.issue.identifier}: part two` }); // still open
  env.gh.pulls[REPO].push(next);
  env.later(10);
  handOff(env, a.issue, `Checked against ${list}. This one: ${a.p.html_url}`);
  handOff(env, b.issue, `Checked against ${list}. This one: ${b.p.html_url} and ${next.html_url}`);
  env.later(1);
  await env.watchdog.tick();
  assert.equal(a.issue.status, "done");
  assert.equal(b.issue.status, "in_review");
  assert.match(leftLines(env).find((l) => l.issue === b.issue.identifier).reason, /PR #147 is still open/);
});

test("work products Paperclip can't list: nothing is decided on a guess, and it is tried again", async (t) => {
  const env = await env23(t);
  const issue = await ownMergedEarly(env, 151);
  // Its second PR is its own by its work product alone; its title names another issue.
  const second = otherPr(env, 152);
  env.db.workProducts[issue.id].push({ id: uuid(), type: "pull_request", url: second.html_url, status: "active" });
  env.later(10);
  handOff(env, issue, `PR #151 is merged, ${second.html_url} is next. See https://github.com/org/app/pull/151`);
  env.fake.fail("GET", new RegExp(`^/api/issues/${issue.id}/work-products$`), 500, { times: 100 });
  env.later(1);
  await env.watchdog.tick();
  assert.equal(approvals(env, issue).length, 0);
  assert.equal(leftLines(env).length, 0, "nothing concluded");
  env.fake.clearFailures();
  env.later(4);
  await env.watchdog.tick();
  assert.equal(issue.status, "in_review");
  assert.match(leftLines(env)[0].reason, /PR #152 is still open/);
});

// ---------------------------------------------------------------- merged in another issue's PR

test("nothing of its own left to merge, and the hand-off names a PR of another issue you merged: the board is told once per hand-off, nothing approved", async (t) => {
  const env = await env23(t);
  const issue = newIssue(env);
  const own = prOf(env, issue, 161);
  Object.assign(own, { state: "closed", merged: false, closed_at: iso(env.clock.now) });
  const other = newIssue(env, { title: "The other issue" });
  const fix = prOf(env, other, 162);
  env.later(5);
  await merge(env, other, fix);
  env.later(30);
  // Written the way agents do, with no link.
  handOff(env, issue, "PR #161 was closed: the fix is in PR #162, checked on `main`.");
  env.later(1);
  await env.watchdog.tick();
  assert.equal(issue.status, "in_review");
  assert.equal(approvals(env, issue).length, 0, "an approval is yours");
  const [note] = noteOf(env, issue);
  assert.match(note.text, /no open PR/);
  assert.match(note.text, /its hand-off names PR #162, which you merged on \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
  assert.ok(note.text.includes(`\`pch approve ${issue.identifier}\``));
  assert.ok(note.text.includes(fix.html_url));

  // Not again for the same hand-off, also after a restart.
  env.later(70);
  await env.watchdog.tick();
  await createWatchdog(env.ctx, env.state).tick();
  assert.equal(noteOf(env, issue).length, 1);

  // Handed back again: once more.
  env.later(10);
  handOff(env, issue, `Checked again: ${fix.html_url} has the fix.`);
  env.later(1);
  await env.watchdog.tick();
  assert.equal(noteOf(env, issue).length, 2);
});

test("no such note when a PR of the issue is open, the PR wasn't merged by you or isn't merged, or the hand-off says there is more to do", async (t) => {
  const env = await env23(t);
  const mine = otherPr(env, 171, mergedFields(env));
  const agents = otherPr(env, 172, mergedFields(env, "agent-bot"));
  const unmerged = otherPr(env, 173);
  const waiting = newIssue(env);
  prOf(env, waiting, 174); // its own, open: your merge will decide it
  handOff(env, waiting, `PR #174 is ready. It builds on ${mine.html_url}.`);
  const notYours = newIssue(env);
  handOff(env, notYours, `The fix is in ${agents.html_url}.`);
  const notYet = newIssue(env);
  handOff(env, notYet, `The fix is in ${unmerged.html_url}.`);
  const more = newIssue(env);
  handOff(env, more, `The first half is in ${mine.html_url}. ${MARKER}: the rollout remains.`);
  const none = newIssue(env);
  handOff(env, none, "Written up; nothing to merge.");
  env.later(1);
  await env.watchdog.tick();
  for (const issue of [waiting, notYours, notYet, more, none]) {
    assert.equal(noteOf(env, issue).length, 0, issue.identifier);
    assert.equal(issue.status, "in_review");
  }
});

test("a dry run logs the note once and records nothing", async (t) => {
  const env = await env23(t, { DRY_RUN: "true" });
  const issue = newIssue(env);
  handOff(env, issue, `The fix is in ${otherPr(env, 181, mergedFields(env)).html_url}.`);
  env.later(1);
  await env.watchdog.tick();
  env.later(70);
  await env.watchdog.tick();
  assert.equal(noteOf(env, issue).length, 1);
  assert.equal(env.state.nudges.entries().filter(([k]) => k.includes(issue.id)).length, 0);
});

test("namedRefs: links and bare numbers, the bare ones only with one repository", () => {
  const texts = ["The fix is in **PR #12** and pull request [#13](https://github.com/org/app/pull/13); issue #14 and https://github.com/other/repo/pull/15 aren't."];
  assert.deepEqual(namedRefs(texts, [REPO]), [{ repo: REPO, number: 13 }, { repo: REPO, number: 12 }]);
  assert.deepEqual(namedRefs(texts, [REPO, "org/web"]), [{ repo: REPO, number: 13 }]);
  assert.deepEqual(namedRefs([null, ""], [REPO]), []);
});
