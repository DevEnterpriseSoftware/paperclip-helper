// CI_SECOND_GATES: a CI run whose verdict is finished only once a second workflow, started by
// workflow_run, has reported through a commit status (second-gate.mjs), for watchdog 11, the
// restore of an escalated issue, the relay's merge-queue drops, `pch why` and `pch check`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { captureOutput, minutesAgo, setup } from "./helpers.mjs";
import { ids, uuid } from "./fake-paperclip.mjs";
import { pull, startFakeGitHub } from "./fake-github.mjs";
import { createWatchdog } from "../src/watchdog.mjs";
import { createRelay } from "../src/relay.mjs";
import { loadConfig } from "../src/config.mjs";
import { advise } from "../src/advice.mjs";
import { BACKSTOP_MARK, EXHAUSTED } from "../src/ci-runs.mjs";
import * as cmd from "../src/commands.mjs";

const REPO = "org/app";
const GATES = "org/app|checks.yml|slow-gate|slow-lanes run-{run_id} try-{attempt}";
const FIRST = 40500000100;
const SHA = "feed57010aa";
const urlOf = (id) => `https://github.com/org/app/actions/runs/${id}`;
const HOUR = 60;

async function watchdogEnv(t, extra = {}) {
  const gh = await startFakeGitHub();
  t.after(gh.close);
  const clock = { now: Date.now() };
  const env = await setup({
    env: { WATCHDOG_STALL_SEC: "180", GITHUB_TOKEN: gh.token, GITHUB_API: gh.url, GITHUB_REPOS: REPO, CI_SECOND_GATES: GATES, ...extra },
    now: () => clock.now,
  });
  t.after(env.close);
  gh.runs[REPO] = {};
  gh.statuses[REPO] = {};
  gh.pulls[REPO] = [pull(57, { head: { ref: "acm-310", sha: SHA } })];
  const at = (min) => new Date(clock.now - min * 60_000).toISOString();
  return { ...env, gh, clock, at, watchdog: createWatchdog(env.ctx, env.state), later: (min) => (clock.now += min * 60_000) };
}

// A run of the first workflow.
function firstRun(env, { id = FIRST, event = "pull_request", conclusion = "success", attempt = 1, finished = 5, created = 60, ...rest } = {}) {
  const run = {
    id, name: "checks", path: ".github/workflows/checks.yml", event, status: conclusion ? "completed" : "in_progress", conclusion, run_attempt: attempt,
    display_title: "Add the widget", head_branch: "acm-310", head_sha: SHA, created_at: env.at(created), run_started_at: env.at(created), updated_at: env.at(finished),
    html_url: urlOf(id), pull_requests: [{ number: 57 }], jobs: [], ...rest,
  };
  env.gh.runs[REPO][id] = run;
  return run;
}

// The second workflow's run for a first run, on the default branch's commit as workflow_run runs are.
function secondRun(env, { id = FIRST + 50, of = FIRST, attempt = 1, status = "completed", conclusion = "success", finished = 5, jobs = [], title } = {}) {
  const run = {
    id, name: "slow lanes", path: ".github/workflows/slow.yml", event: "workflow_run", status, conclusion: status === "completed" ? conclusion : null, run_attempt: 1,
    display_title: title ?? `slow-lanes run-${of} try-${attempt} Add the widget`, head_branch: "main", head_sha: "main0001", created_at: env.at(59), updated_at: env.at(finished),
    html_url: urlOf(id), pull_requests: [], jobs,
  };
  env.gh.runs[REPO][id] = run;
  return run;
}

// A commit status, added as the newest on the commit.
function publish(env, state, { run = FIRST + 50, description = null, context = "slow-gate", login = "github-actions[bot]", at = 5, sha = SHA } = {}) {
  const when = env.at(at);
  const row = { id: 1, state, description, context, target_url: run ? urlOf(run) : null, creator: { login }, created_at: when, updated_at: when };
  (env.gh.statuses[REPO][sha] ??= []).unshift(row);
  return row;
}

// Dana named the first run and ended her run with the issue in progress.
function waiting(env, { status = "in_progress", said = 50, body = `Pushed. Waiting on ${urlOf(FIRST)}.` } = {}) {
  const dana = { id: uuid(), companyId: ids.company, name: "Dana", status: "idle" };
  env.db.agents.push(dana);
  const issue = { id: uuid(), identifier: "ACM-310", companyId: ids.company, status, assigneeAgentId: dana.id, updatedAt: env.at(Math.min(said, 20)) };
  env.db.issues.push(issue);
  env.db.comments.push({ issueId: issue.id, identifier: issue.identifier, authorAgentId: dana.id, createdAt: env.at(said), body });
  env.db.issueRuns[issue.id] = [{ runId: uuid(), agentId: dana.id, status: "succeeded", createdAt: env.at(said + 10), startedAt: env.at(said + 10), finishedAt: env.at(said) }];
  return { dana, issue };
}

const posted = (env, issue) => env.db.comments.filter((c) => c.issueId === issue.id && !c.authorAgentId).map((c) => c.body);
const monitorOf = (issue) => (issue.executionState?.monitor?.status === "scheduled" ? issue.executionPolicy?.monitor : null);
async function ticks(env, n = 3, min = 4) {
  for (let i = 0; i < n; i += 1) {
    await env.watchdog.tick();
    env.later(min);
  }
}

// ---------------------------------------------------------------- the setting

test("CI_SECOND_GATES: a repository, its first workflow's file, the status context and the second run's title, per entry", () => {
  assert.deepEqual(loadConfig({}).config.secondGates, []);
  const two = loadConfig({ GITHUB_REPOS: "Org/App,org/two", CI_SECOND_GATES: `Org/App | checks.yml | slow-gate | slow-lanes run-{run_id} try-{attempt} ; org/two|ci.yaml|late/verdict|late {run_id}.{attempt}:` });
  assert.deepEqual(two.problems, []);
  assert.deepEqual(two.config.secondGates, [
    { repo: "org/app", workflow: "checks.yml", context: "slow-gate", title: "slow-lanes run-{run_id} try-{attempt}" },
    { repo: "org/two", workflow: "ci.yaml", context: "late/verdict", title: "late {run_id}.{attempt}:" },
  ]);
  const problem = (value, repos = REPO) => loadConfig({ GITHUB_REPOS: repos, CI_SECOND_GATES: value }).problems;
  assert.match(problem("org/app|checks.yml|slow-gate")[0], /^CI_SECOND_GATES: "org\/app\|checks\.yml\|slow-gate" needs four parts/);
  assert.match(problem("app|checks.yml|g|{run_id} {attempt}")[0], /owner\/repo/);
  assert.match(problem("org/app|checks|g|{run_id} {attempt}")[0], /\.yml or \.yaml/);
  assert.match(problem("org/app|checks.yml|g|lanes {run_id}")[0], /\{run_id\} and \{attempt\}/);
  assert.match(problem("org/other|checks.yml|g|{run_id} {attempt}")[0], /org\/other is not in GITHUB_REPOS/);
  assert.match(problem(`${GATES};${GATES}`)[0], /org\/app is there twice/);
});

// ---------------------------------------------------------------- the rule, row by row

test("without the setting a green run is finished and green at once, and no status is read", async (t) => {
  const env = await watchdogEnv(t, { CI_SECOND_GATES: "" });
  firstRun(env);
  secondRun(env, { status: "in_progress" });
  publish(env, "pending");
  const { issue } = waiting(env);
  await env.watchdog.tick();
  assert.equal(posted(env, issue).length, 1);
  assert.match(posted(env, issue)[0], /with \*\*success\*\*/);
  assert.ok(!env.gh.requests.some((r) => /statuses|workflows/.test(r.path)));
});

test("a first run still going keeps waiting, and the gate isn't read", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env, { conclusion: null });
  publish(env, "success");
  const { issue } = waiting(env);
  await ticks(env);
  assert.equal(posted(env, issue).length, 0);
  assert.ok(monitorOf(issue));
  assert.ok(!env.gh.requests.some((r) => /statuses/.test(r.path)));
});

test("a first run that failed is reported as before, without reading the gate", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env, { conclusion: "failure", jobs: [{ name: "unit", conclusion: "failure" }] });
  publish(env, "success");
  const { issue } = waiting(env);
  await ticks(env);
  assert.equal(posted(env, issue).length, 1);
  assert.match(posted(env, issue)[0], /with \*\*failure\*\*[\s\S]*Failed jobs: `unit`/);
  assert.ok(!env.gh.requests.some((r) => /statuses/.test(r.path)));
});

for (const event of ["pull_request", "merge_group", "push", "schedule"]) {
  test(`${event}: green with the gate pending is not finished: no message, and the backstop monitor stays; then green with it`, async (t) => {
    const env = await watchdogEnv(t);
    firstRun(env, { event });
    const second = secondRun(env, { status: "in_progress" });
    publish(env, "pending", { at: 50 });
    const { issue } = waiting(env);
    await ticks(env, 5);
    assert.equal(posted(env, issue).length, 0);
    assert.ok(monitorOf(issue)?.notes.startsWith(`${BACKSTOP_MARK} for CI run ${urlOf(FIRST)}`));

    Object.assign(second, { status: "completed", conclusion: "success", updated_at: env.at(0) });
    publish(env, "success", { at: 0 });
    env.later(1);
    await ticks(env);
    const [report, ...more] = posted(env, issue);
    assert.equal(more.length, 0, "once");
    assert.match(report, /the CI run you were waiting on has finished[\s\S]*checks run 40500000100 on `acm-310`[\s\S]*with \*\*success\*\*, and so did its second gate, `slow-gate`/);
    assert.match(report, /continue from where you were waiting on it/);
  });
}

for (const state of ["failure", "error"]) {
  test(`green with the gate at ${state} is finished and red: the agent gets the status's description and link`, async (t) => {
    const env = await watchdogEnv(t);
    firstRun(env);
    secondRun(env, { conclusion: "failure", jobs: [{ id: 7, name: "slow (2)", conclusion: "failure" }, { id: 8, name: "slow (1)", conclusion: "success" }] });
    publish(env, "pending", { at: 50 });
    publish(env, state, { description: "1 of 2 slow lanes failed" });
    const { issue } = waiting(env);
    await ticks(env);
    const [report, ...more] = posted(env, issue);
    assert.equal(more.length, 0);
    assert.match(report, new RegExp(`its second gate, \`slow-gate\`, finished .* with \\*\\*${state}\\*\\*: "1 of 2 slow lanes failed"`));
    assert.ok(report.includes(urlOf(FIRST + 50)), "the status's target_url");
    assert.match(report, /Failed jobs: `slow \(2\)`\./);
    assert.match(report, /Please look at the failed jobs and continue/);
    assert.doesNotMatch(report, /\*\*success\*\*/);
    const line = env.logs.find((l) => l.msg === "watchdog: nudged");
    assert.equal(line.conclusion, "failure");
    assert.equal(line.gate, "slow-gate");
  });
}

test("workflow_dispatch, and another workflow in the repository, have no second gate", async (t) => {
  for (const extra of [{ event: "workflow_dispatch" }, { path: ".github/workflows/other-checks.yml" }]) {
    const env = await watchdogEnv(t);
    env.gh.repos[REPO] = { default_branch: "main" };
    env.gh.branches[REPO] = { "acm-310": { commit: { sha: SHA } } };
    firstRun(env, extra);
    const { issue } = waiting(env);
    await ticks(env);
    assert.equal(posted(env, issue).length, 1);
    assert.ok(!env.gh.requests.some((r) => /statuses/.test(r.path)));
  }
});

// ---------------------------------------------------------------- the right status

test("the newest status on the commit belongs to another run: this run's own decides, red or still pending", async (t) => {
  const red = await watchdogEnv(t);
  firstRun(red);
  secondRun(red, { conclusion: "failure" });
  secondRun(red, { id: FIRST + 90, of: FIRST - 40 });
  publish(red, "failure", { description: "a lane failed" });
  publish(red, "success", { run: FIRST + 90, at: 1 });
  const a = waiting(red);
  await ticks(red);
  assert.match(posted(red, a.issue)[0], /second gate, `slow-gate`, .*\*\*failure\*\*: "a lane failed"/);

  const open = await watchdogEnv(t);
  firstRun(open);
  secondRun(open, { status: "queued" });
  secondRun(open, { id: FIRST + 90, of: FIRST - 40 });
  publish(open, "pending", { at: 50 });
  publish(open, "success", { run: FIRST + 90, at: 1 });
  const b = waiting(open);
  await ticks(open, 5);
  assert.equal(posted(open, b.issue).length, 0);
});

test("a status in another context, or one github-actions[bot] didn't write, is not the gate; nor is one past the first page missed", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env);
  secondRun(env, { conclusion: "failure" });
  publish(env, "failure", { description: "a lane failed" });
  publish(env, "success", { login: "mallory", at: 4 });
  for (let i = 0; i < 230; i += 1) publish(env, "success", { context: `lint-${i}`, at: 3 });
  const { issue } = waiting(env);
  await ticks(env);
  assert.match(posted(env, issue)[0], /\*\*failure\*\*: "a lane failed"/);
  assert.ok(env.gh.requests.some((r) => /statuses\?.*page=3/.test(r.path)));
});

test("attempt 1 does not match attempt 10, nor a run whose id only starts the same", async (t) => {
  for (const title of [`slow-lanes run-${FIRST} try-10 Add the widget`, `slow-lanes run-${FIRST}7 try-1 Add the widget`]) {
    const env = await watchdogEnv(t);
    firstRun(env);
    secondRun(env, { status: "queued" });
    secondRun(env, { id: FIRST + 90, title });
    publish(env, "pending", { at: 50 });
    publish(env, "success", { run: FIRST + 90, at: 1 });
    const { issue } = waiting(env);
    await ticks(env, 4);
    assert.equal(posted(env, issue).length, 0, title);
  }
});

test("a second attempt is read against its own second run: the first attempt's green doesn't count", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env, { attempt: 2 });
  secondRun(env, { attempt: 1 });
  secondRun(env, { id: FIRST + 60, attempt: 2, conclusion: "failure" });
  publish(env, "failure", { run: FIRST + 60, description: "only a first attempt is accepted" });
  publish(env, "success", { at: 2 });
  const { issue } = waiting(env);
  await ticks(env);
  assert.match(posted(env, issue)[0], /run 40500000100 \(attempt 2\)[\s\S]*\*\*failure\*\*: "only a first attempt is accepted"/);
});

// ---------------------------------------------------------------- the newest run

test("a newer run of the same event on the commit: silence for the old one, and the new one is followed to its end", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env);
  secondRun(env, { conclusion: "cancelled", finished: 40 }); // replaced: it ended without a verdict
  publish(env, "pending", { at: 50 });
  const newer = firstRun(env, { id: FIRST + 200, conclusion: null });
  firstRun(env, { id: FIRST + 300, event: "push" }); // another event's run is not a newer one
  const { dana, issue } = waiting(env);
  await ticks(env, 5);
  assert.equal(posted(env, issue).length, 0, "neither the old run's green nor its missing verdict");
  assert.match(monitorOf(issue).notes, new RegExp(urlOf(newer.id)), "the backstop watches the run that counts");

  Object.assign(newer, { status: "completed", conclusion: "success", updated_at: env.at(0) });
  secondRun(env, { id: FIRST + 250, of: newer.id, finished: 0 });
  publish(env, "success", { run: FIRST + 250, at: 0 });
  // Dana says she still waits on the run she named, just after: that is the same wait, not having seen it.
  env.later(1);
  env.db.comments.push({ issueId: issue.id, authorAgentId: dana.id, createdAt: env.at(0), body: `Still waiting on ${urlOf(FIRST)}.` });
  issue.updatedAt = env.at(0);
  env.later(4);
  await ticks(env, 3);
  const [report, ...more] = posted(env, issue);
  assert.equal(more.length, 0);
  assert.match(report, /run 40500000300 .*\*\*success\*\*/);
  assert.match(report, /It replaced run 40500000100, the one you named, on the same commit\./);
});

test("a newer run that failed is reported from the first run alone", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env);
  firstRun(env, { id: FIRST + 200, conclusion: "failure", jobs: [{ name: "unit", conclusion: "failure" }] });
  const { issue } = waiting(env);
  await ticks(env);
  assert.equal(posted(env, issue).length, 1);
  assert.match(posted(env, issue)[0], /run 40500000300[\s\S]*Failed jobs: `unit`/);
  assert.ok(!env.gh.requests.some((r) => /statuses/.test(r.path)));
});

// ---------------------------------------------------------------- no time limit, and the two that have one

test("no time limit while the second run is open: the backstop is moved out before it fires, for days, and the report still comes", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env);
  const second = secondRun(env, { status: "queued" });
  publish(env, "pending", { at: 50 });
  const { issue } = waiting(env);
  await env.watchdog.tick();
  assert.ok(monitorOf(issue));
  for (let h = 0; h < 10 * 24; h += 1) {
    env.later(HOUR);
    await env.watchdog.tick();
    env.state.save({ force: true });
    assert.ok(Date.parse(monitorOf(issue).nextCheckAt) > env.clock.now + HOUR * 60_000, `hour ${h}: it never comes due`);
  }
  assert.equal(posted(env, issue).length, 0);
  const moved = env.logs.filter((l) => l.msg === "watchdog: moved the CI backstop monitor out: the run's second gate is still open");
  assert.ok(moved.length > 30 && moved.length < 90, `every few hours, not every tick (${moved.length})`);
  assert.equal(env.logs.filter((l) => /keeps being replaced or refused/.test(l.msg)).length, 0);

  Object.assign(second, { status: "completed", conclusion: "failure", updated_at: env.at(0) });
  publish(env, "failure", { at: 0, description: "a lane failed" });
  env.later(5);
  await ticks(env);
  assert.equal(posted(env, issue).length, 1);
});

test("a move Paperclip refuses is tried again before the backstop comes due, also with a long stall window", async (t) => {
  const env = await watchdogEnv(t, { WATCHDOG_STALL_SEC: "7200", WATCHDOG_CI_BACKSTOP_MIN: "60" });
  firstRun(env);
  secondRun(env, { status: "queued" });
  publish(env, "pending", { at: 50 });
  const { issue } = waiting(env);
  await env.watchdog.tick();
  const { nextCheckAt } = monitorOf(issue);
  env.fake.fail("PATCH", `/api/issues/${issue.id}`, 422);
  for (let i = 0; i < 55; i += 1) {
    env.later(1);
    await env.watchdog.tick();
  }
  assert.equal(env.logs.filter((l) => l.msg === "watchdog: Paperclip refused the CI backstop monitor").length, 1);
  assert.ok(Date.parse(monitorOf(issue).nextCheckAt) > Date.parse(nextCheckAt), "moved out in the end");
});

test("an issue with no backstop (blocked) is still told, however long the second run queued", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env);
  const second = secondRun(env, { status: "queued" });
  publish(env, "pending", { at: 50 });
  const { issue } = waiting(env, { status: "blocked" });
  for (let h = 0; h < 5 * 24; h += 4) {
    await env.watchdog.tick();
    env.later(4 * HOUR);
  }
  assert.equal(posted(env, issue).length, 0);
  Object.assign(second, { status: "completed", updated_at: env.at(0) });
  publish(env, "success", { at: 0 });
  env.later(5);
  await ticks(env);
  assert.equal(posted(env, issue).length, 1);
});

test("the second run completed with its last status still pending: waited on for 10 minutes, then red with the reason", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env);
  secondRun(env, { conclusion: "cancelled", finished: 1 });
  publish(env, "pending", { at: 50 });
  const { issue } = waiting(env);
  await env.watchdog.tick();
  env.later(8);
  await env.watchdog.tick();
  assert.equal(posted(env, issue).length, 0, "9 minutes after it completed");
  env.later(4);
  await ticks(env);
  const [report, ...more] = posted(env, issue);
  assert.equal(more.length, 0);
  assert.match(report, /second gate, `slow-gate`, counts as \*\*failure\*\*: the second CI run ended without a verdict/);
  assert.ok(report.includes(urlOf(FIRST + 50)));
});

test("no status 10 minutes after the green run: red with the reason; while the second run is still open, never", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env, { finished: 1 });
  const { issue } = waiting(env);
  await env.watchdog.tick();
  assert.ok(monitorOf(issue), "not found is not finished");
  env.later(8);
  await env.watchdog.tick();
  assert.equal(posted(env, issue).length, 0);
  env.later(4);
  await ticks(env);
  assert.equal(posted(env, issue).length, 1);
  assert.match(posted(env, issue)[0], /counts as \*\*failure\*\*: no verdict was published by the second CI run/);

  // It hasn't written its first status: its own first job waits for a runner.
  const queued = await watchdogEnv(t);
  firstRun(queued);
  const second = secondRun(queued, { status: "queued" });
  const w = waiting(queued);
  await ticks(queued, 12);
  assert.equal(posted(queued, w.issue).length, 0);
  Object.assign(second, { status: "completed", conclusion: "cancelled", updated_at: queued.at(0) });
  queued.later(12);
  await ticks(queued);
  assert.match(posted(queued, w.issue)[0], /no verdict was published by the second CI run/);
});

test("a first run can start several second runs: while one is open there is a verdict to wait for", async (t) => {
  for (const withStatus of [false, true]) {
    const env = await watchdogEnv(t);
    firstRun(env);
    const lanes = secondRun(env, { id: FIRST + 40, status: "queued" });
    secondRun(env, { conclusion: "skipped", finished: 30 }); // started later, with nothing to do
    if (withStatus) publish(env, "pending", { at: 50 });
    const { issue } = waiting(env);
    await ticks(env, 12);
    assert.equal(posted(env, issue).length, 0);
    Object.assign(lanes, { status: "completed", conclusion: "failure", updated_at: env.at(0) });
    publish(env, "failure", { run: lanes.id, at: 0, description: "a lane failed" });
    env.later(5);
    await ticks(env);
    assert.match(posted(env, issue)[0], /"a lane failed"/);
  }
});

test("what the agent did between the green run and the gate's verdict isn't having seen it", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env, { finished: 45 });
  secondRun(env, { conclusion: "failure" });
  publish(env, "failure", { at: 5 });
  const { dana, issue } = waiting(env);
  env.db.comments.push({ issueId: issue.id, authorAgentId: dana.id, createdAt: env.at(30), body: "The first run is green; the slow lanes are still queued." });
  env.db.issueRuns[issue.id].unshift({ runId: uuid(), agentId: dana.id, status: "succeeded", createdAt: env.at(35), startedAt: env.at(35), finishedAt: env.at(30) });
  await ticks(env);
  assert.equal(posted(env, issue).length, 1);
});

// The second workflow had nothing to run for the commit: its status is there within a minute, and the
// first run's own lanes queue for hours after it. `said` and `ran`: the agent's last comment and run.
function gateFirst(env, { state = "success", gateAt = 16 * HOUR, finished = 1, ...rest } = {}) {
  firstRun(env, { finished, created: gateAt + 1 });
  secondRun(env, { conclusion: state, finished: gateAt, ...rest });
  publish(env, state, { at: gateAt, description: state === "failure" ? "a lane failed" : null });
}

test("a gate that reported hours before the first run finished: the agent, which ran in between, is told once, straight away when the backstop stands", async (t) => {
  const env = await watchdogEnv(t);
  // The gate reported 12 hours before Dana's last run and comment; the run itself is still queued then.
  const run = firstRun(env, { conclusion: null, created: 12 * HOUR });
  Object.assign(run, { status: "queued" });
  secondRun(env, { finished: 12 * HOUR });
  publish(env, "success", { at: 12 * HOUR });
  const { issue } = waiting(env, { said: 5, body: `${urlOf(FIRST)} hasn't started its last lane yet. Submitting once it is green.` });
  issue.updatedAt = env.at(4);
  await env.watchdog.tick();
  assert.ok(monitorOf(issue), "the backstop stands");
  env.later(4 * HOUR);
  Object.assign(run, { status: "completed", conclusion: "success", updated_at: env.at(0) });
  env.later(1);
  await env.watchdog.tick();
  assert.equal(posted(env, issue).length, 1, "without waiting out the stall window");
  assert.match(posted(env, issue)[0], new RegExp(`finished ${env.at(1).replace(/\.\d+Z$/, "Z")} with \\*\\*success\\*\\*, and so did its second gate`), "when both halves had finished");
  await ticks(env, 4);
  assert.equal(posted(env, issue).length, 1, "once");
});

test("a gate that reported first: without a monitor the stall window counts from the first run's end, a red one too", async (t) => {
  for (const state of ["success", "failure"]) {
    const env = await watchdogEnv(t);
    gateFirst(env, { state });
    const { issue } = waiting(env, { status: "blocked", said: 4 * HOUR });
    await env.watchdog.tick();
    assert.equal(posted(env, issue).length, 0, `${state}: finished a minute ago`);
    env.later(4);
    await ticks(env);
    assert.equal(posted(env, issue).length, 1, state);
    assert.match(posted(env, issue)[0], new RegExp(`\\*\\*${state}\\*\\*`));
  }
});

test("a second run that ended without a verdict hours before the first run finished: red 10 minutes after the first run's end", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env, { finished: 1, created: 12 * HOUR });
  secondRun(env, { conclusion: "cancelled", finished: 11 * HOUR });
  publish(env, "pending", { at: 12 * HOUR });
  const { issue } = waiting(env, { said: 4 * HOUR });
  await env.watchdog.tick();
  env.later(8);
  await env.watchdog.tick();
  assert.equal(posted(env, issue).length, 0);
  env.later(4);
  await ticks(env);
  assert.equal(posted(env, issue).length, 1);
  assert.match(posted(env, issue)[0], /the second CI run ended without a verdict/);
});

test("a gate that reported first, and an agent that ran after both halves had finished: silence", async (t) => {
  const env = await watchdogEnv(t);
  gateFirst(env, { finished: 60 });
  const { issue } = waiting(env, { said: 10, body: `CI run ${FIRST} is green; carrying on.` });
  await ticks(env, 4);
  assert.equal(posted(env, issue).length, 0);
});

test("a second run re-run after its red verdict is reported again; the same verdict from another second run isn't", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env);
  const second = secondRun(env, { conclusion: "failure" });
  publish(env, "failure");
  const { dana, issue } = waiting(env);
  await ticks(env);
  assert.equal(posted(env, issue).length, 1);
  secondRun(env, { id: FIRST + 70, conclusion: "failure" });
  publish(env, "failure", { run: FIRST + 70, at: 0 });
  env.later(4);
  await ticks(env);
  assert.equal(posted(env, issue).length, 1, "the same news");

  // Dana re-ran its failed lanes and waits again.
  Object.assign(second, { run_attempt: 2, status: "in_progress", conclusion: null });
  publish(env, "pending", { at: 0 });
  env.db.comments.push({ issueId: issue.id, authorAgentId: dana.id, createdAt: env.at(0), body: `A slow lane was flaky: re-ran it. Waiting on ${urlOf(FIRST)}.` });
  issue.updatedAt = env.at(0);
  await ticks(env);
  assert.equal(posted(env, issue).length, 1);
  Object.assign(second, { status: "completed", conclusion: "success", updated_at: env.at(0) });
  publish(env, "success", { at: 0 });
  env.later(4);
  await ticks(env);
  assert.equal(posted(env, issue).length, 2);
  assert.match(posted(env, issue)[1], /\*\*success\*\*, and so did its second gate/);
});

// ---------------------------------------------------------------- GitHub refusing, or not answering

for (const status of [401, 403]) {
  test(`a refused status read (${status}) reports neither green nor red, and warns once with the missing permission`, async (t) => {
    const env = await watchdogEnv(t);
    firstRun(env);
    secondRun(env);
    publish(env, "success");
    env.gh.fail["GET statuses"] = status;
    const { issue } = waiting(env);
    await ticks(env, 5);
    assert.equal(posted(env, issue).length, 0);
    assert.ok(monitorOf(issue), "the wait keeps its backstop");
    const warned = env.logs.filter((l) => l.level === "warn" && /commit statuses/.test(l.msg));
    assert.equal(warned.length, 1);
    assert.match(warned[0].msg, /Commit statuses: Read/);

    delete env.gh.fail["GET statuses"];
    await ticks(env);
    assert.equal(posted(env, issue).length, 1, "reported once the token can read them");
  });
}

test("GitHub not answering the status read is no verdict and no refusal", async (t) => {
  const env = await watchdogEnv(t, { PAPERCLIP_TIMEOUT_SEC: "10" });
  firstRun(env);
  env.gh.fail["GET statuses"] = 502;
  const { issue } = waiting(env, { status: "blocked" });
  await env.watchdog.tick();
  assert.equal(posted(env, issue).length, 0);
  assert.equal(env.logs.filter((l) => l.level === "warn").length, 0);
});

// ---------------------------------------------------------------- re-runs

test("a run with a second gate is never re-run, whichever part failed; one without still is", async (t) => {
  const flaky = { WATCHDOG_CI_RERUN_JOBS: "slow|e2e" };
  const first = await watchdogEnv(t, flaky);
  firstRun(first, { conclusion: "failure", jobs: [{ name: "e2e", conclusion: "failure" }] });
  const a = waiting(first);
  await ticks(first);
  assert.equal(first.gh.reruns.length, 0);
  assert.equal(posted(first, a.issue).length, 1, "reported instead");

  const gate = await watchdogEnv(t, flaky);
  firstRun(gate);
  secondRun(gate, { conclusion: "failure", jobs: [{ name: "slow (1)", conclusion: "failure" }] });
  publish(gate, "failure");
  const b = waiting(gate);
  await ticks(gate);
  assert.equal(gate.gh.reruns.length, 0);
  assert.equal(posted(gate, b.issue).length, 1);

  const other = await watchdogEnv(t, flaky);
  firstRun(other, { path: ".github/workflows/other.yml", conclusion: "failure", jobs: [{ name: "e2e", conclusion: "failure" }] });
  waiting(other);
  await other.watchdog.tick();
  assert.equal(other.gh.reruns.length, 1);
});

// ---------------------------------------------------------------- holds

// Paperclip holds the issue behind a disposition repair the backstop made unnecessary.
function hold(env, { dana, issue }) {
  const runId = uuid();
  const finishedAt = env.at(5);
  const run = { agentId: dana.id, status: "cancelled", errorCode: "issue_disposition_repair_superseded", createdAt: env.at(6), finishedAt };
  env.db.heartbeatRuns.push({
    ...run, id: runId, companyId: ids.company, runtimeMode: "legacy", startedAt: null, processPid: null, processGroupId: null, processStartedAt: null, nativeIssueId: null, nativeSessionId: null,
    sessionIdAfter: null, controllerBootId: null, controllerLeaseExpiresAt: null, executionStage: null, usageJson: null, resultJson: {}, contextSnapshot: { issueId: issue.id },
  });
  env.db.runEvents[runId] = [];
  env.db.issueRuns[issue.id].unshift({ ...run, runId });
  issue.status = "blocked";
  issue.executionBlocker = { recoveryActionId: uuid(), runId, agentId: dana.id, cause: "legacy_execution_requires_reconciliation", runStatus: "cancelled", savedMessageCount: 0 };
  issue.updatedAt = env.at(5);
}

test("a hold kept for CI outlasts the backstop's own timeout while the gate is open, and is released with the gate's report", async (t) => {
  const env = await watchdogEnv(t, { WATCHDOG_KEEP_HOLDS_FOR_CI: "true" });
  env.db.simulateWakes = true;
  firstRun(env);
  const second = secondRun(env, { status: "queued" });
  publish(env, "pending", { at: 50 });
  const w = waiting(env);
  await env.watchdog.tick();
  hold(env, w);
  for (let h = 0; h < 30; h += 1) {
    env.later(HOUR);
    await env.watchdog.tick();
  }
  assert.equal((env.db.resolutions ?? []).length, 0, "kept for 30 hours");
  Object.assign(second, { status: "completed", conclusion: "failure", updated_at: env.at(0) });
  publish(env, "failure", { at: 0, description: "a lane failed" });
  env.later(5);
  await ticks(env);
  assert.equal(env.db.resolutions.length, 1);
  assert.equal(posted(env, w.issue).length, 1);
  assert.match(posted(env, w.issue)[0], /\*\*failure\*\*: "a lane failed"/);
});

test("a hold behind a run that did nothing, first seen after the backstop's timeout, is released with a backstop that hasn't expired", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env);
  secondRun(env, { status: "queued" });
  publish(env, "pending", { at: 50 });
  const w = waiting(env);
  await env.watchdog.tick();
  hold(env, w);
  w.dana.status = "paused";
  for (let h = 0; h < 8; h += 1) {
    env.later(HOUR);
    await env.watchdog.tick();
  }
  w.dana.status = "idle";
  w.issue.updatedAt = env.at(5);
  const before = env.db.patches.length;
  await ticks(env, 2);
  const set = env.db.patches.slice(before).map((p) => p.body.executionPolicy?.monitor).filter(Boolean);
  assert.ok(set.length > 0 && set.every((m) => Date.parse(m.timeoutAt) > env.clock.now), "never the one that timed out");
  assert.equal((env.db.resolutions ?? []).length, 1);
  assert.equal(w.issue.status, "in_progress");
  assert.ok(Date.parse(w.issue.executionPolicy.monitor.timeoutAt) > env.clock.now, "the wait goes on");
  const note = env.logs.find((l) => l.msg === "watchdog: a note for the board" && /released it/.test(l.text));
  assert.match(note.text, /back in progress with the Helper's CI backstop monitor/, "put back by the release, before anything is delivered");
});

// ---------------------------------------------------------------- the restore of an escalated issue

function escalate(env, { dana, issue }) {
  issue.status = "blocked";
  issue.updatedAt = env.at(5);
  env.db.workProducts[issue.id] = [{ type: "pull_request", url: "https://github.com/org/app/pull/57" }];
  env.db.recoveryActions[issue.id] = {
    id: uuid(), kind: "deliberate_wait_without_target", cause: "deliberate_wait_without_target", status: "active", ownerType: "board", returnOwnerAgentId: dana.id, attemptCount: 2,
    wakePolicy: { type: "board_escalation", reason: EXHAUSTED }, evidence: { terminalReason: EXHAUSTED, sourceAttemptCount: 2 },
  };
}
const restoreOf = (env, issue) => env.db.patches.find((p) => p.issueId === issue.id && p.body.status === "in_progress")?.body;

test("the restore of an escalated issue reads the gate: open, red, green, unreadable; the run named or found on the PR's head", async (t) => {
  for (const named of [true, false]) {
    const cases = {
      pending: [/checks run 40500000100 \(.*\), passed, and its second gate, `slow-gate`, is still open\. Leave the issue in progress, name that run/, BACKSTOP_MARK],
      failure: [/passed, but its second gate, `slow-gate`, finished with \*\*failure\*\*: "a lane failed" \(https:\/\/github\.com\/org\/app\/actions\/runs\/40500000150\)\. Look at its failed jobs/, null],
      success: [/finished with \*\*success\*\*, and so did its second gate, `slow-gate`\. Carry on/, null],
      refused: [/passed, but the Helper can't read its second gate, `slow-gate`\. Leave the issue in progress/, BACKSTOP_MARK],
    };
    for (const [state, [text, mark]] of Object.entries(cases)) {
      const env = await watchdogEnv(t);
      firstRun(env);
      // An older run of the same event on the commit, which failed: replaced.
      firstRun(env, { id: FIRST - 60, conclusion: "failure" });
      secondRun(env, state === "pending" ? { status: "queued" } : {});
      publish(env, state === "refused" ? "success" : state, { description: state === "failure" ? "a lane failed" : null });
      if (state === "refused") env.gh.fail["GET statuses"] = 403;
      const w = waiting(env, named ? {} : { body: "Opened PR #57." });
      escalate(env, w);
      await env.watchdog.tick();
      const body = restoreOf(env, w.issue);
      const label = `${state}, ${named ? "named" : "found"}`;
      assert.ok(body, label);
      assert.match(body.comment, text, label);
      if (mark) assert.ok(body.executionPolicy.monitor.notes.startsWith(mark), label);
      else assert.ok(!body.executionPolicy.monitor.notes.startsWith(BACKSTOP_MARK), label);
    }
  }
});

test("a gate's report whose wake ended in recovery is restored with the gate named, not the first run's failed jobs", async (t) => {
  const env = await watchdogEnv(t);
  firstRun(env);
  secondRun(env, { conclusion: "failure" });
  publish(env, "failure", { description: "a lane failed" });
  const { dana, issue } = waiting(env);
  await env.watchdog.tick();
  assert.equal(posted(env, issue).length, 1);
  env.later(20);
  env.db.comments.push({ issueId: issue.id, authorAgentId: dana.id, createdAt: env.at(2), body: "Refused with `disposition_recovery_retry_stale` (409)." });
  issue.status = "blocked";
  issue.updatedAt = env.at(2);
  await env.watchdog.tick();
  const body = restoreOf(env, issue);
  assert.ok(body);
  assert.match(body.comment, /passed, but its second gate, `slow-gate`, didn't \(https:\/\/github\.com\/org\/app\/actions\/runs\/40500000150\)/);
});

// ---------------------------------------------------------------- the merge queue

async function queueEnv(t, extra = {}) {
  const gh = await startFakeGitHub();
  const env = await setup({
    env: { GITHUB_WEBHOOK_SECRET: "s", GITHUB_OWNER_LOGIN: "Owner", GITHUB_REPOS: REPO, RELAY_PORT: "0", GITHUB_TOKEN: gh.token, GITHUB_API: gh.url, CI_SECOND_GATES: GATES, ...extra },
  });
  t.after(async () => {
    await env.close();
    await gh.close();
  });
  const waits = []; // how long it waited before each further look; `onWait` runs meanwhile
  const hooks = { onWait: null };
  const relay = createRelay(env.ctx, env.state, { sleep: async (ms) => {
    waits.push(ms);
    await hooks.onWait?.(waits.length);
  } });
  const issue = {
    id: uuid(), identifier: "ACM-1", companyId: ids.company, status: "in_review", assigneeUserId: ids.user, assigneeAgentId: null,
    executionState: { status: "pending", currentStageType: "approval", currentParticipant: { type: "user", userId: ids.user }, returnAssignee: { type: "agent", agentId: "a-implementer" } },
  };
  env.db.issues.push(issue);
  gh.pulls[REPO] = [pull(8, { node_id: "PR_node8", mergeable_state: "blocked" })];
  gh.runs[REPO] = {};
  gh.statuses[REPO] = {};
  const full = { ...env, gh, relay, issue, at: minutesAgo };
  const run = firstRun(full, { event: "merge_group", head_branch: `gh-readonly-queue/main/pr-8-${SHA}`, pull_requests: [], jobs: [{ id: 1, name: "build", conclusion: "success" }] });
  return { ...full, run, waits, hooks };
}
async function drop(env, reason = "CI_FAILURE") {
  const answer = await env.relay.handle("pull_request", {
    action: "dequeued", number: 8, reason, pull_request: pull(8), repository: { full_name: "Org/App" }, sender: { login: "github-merge-queue[bot]" },
  });
  await env.relay.idle();
  return answer;
}
// GitHub's own spelling of the repository, as the webhook gives it.
const asOrgApp = (env) => {
  for (const k of ["pulls", "runs", "statuses"]) env.gh[k]["Org/App"] = env.gh[k][REPO];
};

test("a merge-queue drop where only the second gate is red goes back to its agent, with the gate's link and failed jobs", async (t) => {
  const env = await queueEnv(t, { RELAY_REQUEUE_ON_INFRA_DROP: "true" });
  asOrgApp(env);
  secondRun(env, { conclusion: "failure", jobs: [{ id: 71, name: "slow (2)", conclusion: "failure" }] });
  env.gh.annotations[71] = [{ annotation_level: "failure", message: "expected 3, got 4" }];
  publish(env, "failure", { description: "1 of 2 slow lanes failed" });
  const answer = await drop(env);
  assert.equal(answer.drop, "failed");
  assert.equal(answer.action, "changes");
  const { comment, status } = env.db.patches[0].body;
  assert.equal(status, "in_progress");
  assert.match(comment, /its second gate, `slow-gate`, failed: "1 of 2 slow lanes failed"/);
  assert.ok(comment.includes(urlOf(FIRST + 50)));
  assert.match(comment, /Failed: `slow \(2\)`\.[\s\S]*> expected 3, got 4/);
  assert.ok(env.gh.comments[0].body.includes(urlOf(FIRST + 50)), "the note on the PR has the same link");
  assert.equal(env.gh.graphql.length + env.gh.reruns.length, 0);
});

test("a drop whose gate is open, or can't be read, stays unexplained; without the setting, as before", async (t) => {
  const open = await queueEnv(t);
  asOrgApp(open);
  secondRun(open, { status: "in_progress" });
  publish(open, "pending");
  assert.equal((await drop(open)).drop, "unexplained");
  assert.equal(open.db.patches.length, 0);

  const refused = await queueEnv(t);
  asOrgApp(refused);
  refused.gh.fail["GET statuses"] = 403;
  assert.equal((await drop(refused)).drop, "unexplained");
  assert.match(refused.db.comments.at(-1).body, /second gate couldn't be read: the GitHub token needs "Commit statuses: Read"/);
  assert.equal(refused.logs.filter((l) => l.level === "warn" && /Commit statuses: Read/.test(l.msg)).length, 1);

  const off = await queueEnv(t, { CI_SECOND_GATES: "" });
  asOrgApp(off);
  secondRun(off, { conclusion: "failure" });
  publish(off, "failure");
  assert.equal((await drop(off)).drop, "unexplained");
  assert.ok(!off.gh.requests.some((r) => /statuses/.test(r.path)));
});

// The first run still going when its second gate turned red, which made GitHub drop the PR at once.
const lane = (name, conclusion, at = null) => ({ id: name.length * 100 + name.charCodeAt(0), name, status: conclusion ? "completed" : "in_progress", conclusion, completed_at: at });
function stillGoing(env, jobs = [lane("build", "success", minutesAgo(5)), lane("slow e2e", null)]) {
  asOrgApp(env);
  Object.assign(env.run, { status: "in_progress", conclusion: null, jobs });
}
// GitHub then cancels what is left of the group, and the run's summary job fails for it.
const cancelRest = (env, at = new Date().toISOString()) =>
  Object.assign(env.run, { status: "completed", conclusion: "failure", updated_at: at, jobs: [lane("build", "success", minutesAgo(5)), lane("slow e2e", "cancelled", at), lane("all-checks", "failure", at)] });
function redGate(env, at = 2) {
  secondRun(env, { conclusion: "failure", finished: at, jobs: [{ id: 71, name: "slow (2)", conclusion: "failure" }] });
  publish(env, "failure", { at, description: "1 of 2 slow lanes failed" });
}

test("a drop whose second gate is red while the first run is still going, or was cancelled since, goes back with the second run's link and failed job", async (t) => {
  for (const when of ["still going", "cancelled since"]) {
    const env = await queueEnv(t);
    stillGoing(env);
    redGate(env);
    if (when === "cancelled since") cancelRest(env);
    const answer = await drop(env);
    assert.deepEqual([answer.drop, answer.action], ["failed", "changes"], when);
    assert.deepEqual(env.waits, [], "explained at once");
    const { comment } = env.db.patches[0].body;
    assert.ok(comment.includes(urlOf(FIRST + 50)), when);
    assert.match(comment, /Failed: `slow \(2\)`\./, when);
    assert.match(comment, /The second gate of checks run 40500000100, `slow-gate`, failed while that run was still going: "1 of 2 slow lanes failed"\./, when);
    assert.doesNotMatch(comment, /Every job of|all-checks/, when);
  }
});

test("a job of the first run that failed before the gate did is what dropped the PR", async (t) => {
  const env = await queueEnv(t);
  stillGoing(env, [lane("unit", "failure", minutesAgo(4)), lane("slow e2e", null)]);
  redGate(env);
  await drop(env);
  assert.match(env.db.patches[0].body.comment, /Failed: `unit`\./);
});

test("nothing explains the drop while a run of the group is open: looked at again shortly, and sent back once the gate is red or a job failed", async (t) => {
  for (const what of ["gate", "job"]) {
    const env = await queueEnv(t);
    stillGoing(env);
    if (what === "gate") {
      secondRun(env, { status: "in_progress" });
      publish(env, "pending", { at: 50 });
    }
    env.hooks.onWait = (n) => {
      if (n !== 2) return;
      if (what === "gate") redGate(env, 0);
      else env.run.jobs = [lane("build", "success", minutesAgo(5)), lane("slow e2e", "failure", minutesAgo(0))];
    };
    const answer = await drop(env);
    assert.equal(answer.drop, "failed", what);
    assert.equal(env.waits.length, 2);
    assert.ok(env.waits.every((ms) => ms <= 60_000));
    assert.match(env.db.patches[0].body.comment, what === "gate" ? /Failed: `slow \(2\)`/ : /Failed: `slow e2e`/);
    assert.equal(env.db.comments.filter((c) => /but no failed or cancelled/.test(c.body)).length, 0, "nobody told it was unexplained");
  }
});

test("what GitHub cancels after the drop, and what fails for it, explains nothing: unexplained, never a cancelled run to queue again", async (t) => {
  const env = await queueEnv(t, { RELAY_REQUEUE_ON_INFRA_DROP: "true" });
  stillGoing(env);
  await env.relay.handle("pull_request", { action: "enqueued", number: 8, pull_request: pull(8), repository: { full_name: "Org/App" }, sender: { login: "Owner" } });
  env.hooks.onWait = () => cancelRest(env);
  const answer = await drop(env);
  assert.equal(answer.drop, "unexplained");
  assert.equal(env.waits.length, 1, "nothing of the group is open any more");
  assert.equal(env.gh.graphql.length, 0);
  assert.equal(env.db.patches.length, 0);
  assert.match(env.db.comments.at(-1).body, /no failed or cancelled merge-group job was found/);
});

test("nothing failed: unexplained at once when the group's runs are finished, and after a few looks when one stays open", async (t) => {
  const done = await queueEnv(t);
  asOrgApp(done);
  secondRun(done);
  publish(done, "success");
  assert.equal((await drop(done)).drop, "unexplained");
  assert.deepEqual(done.waits, []);

  const open = await queueEnv(t);
  stillGoing(open);
  assert.equal((await drop(open)).drop, "unexplained");
  assert.ok(open.waits.length > 1 && open.waits.reduce((a, b) => a + b) <= 3 * 60_000);
  assert.equal(open.db.comments.filter((c) => c.issueId === open.issue.id).length, 1);
});

test("a PR merged, closed or queued again while the drop is looked at again is left alone", async (t) => {
  for (const what of ["closed", "queued again"]) {
    const env = await queueEnv(t);
    stillGoing(env);
    env.hooks.onWait = async () => {
      if (what === "closed") env.gh.pulls[REPO][0].state = "closed";
      else await env.relay.handle("pull_request", { action: "enqueued", number: 8, pull_request: pull(8), repository: { full_name: "Org/App" }, sender: { login: "Owner" } });
    };
    const answer = await drop(env);
    assert.match(answer.ignored, what === "closed" ? /is closed/ : /queued again/);
    assert.equal(env.db.comments.length + env.db.patches.length, 0);
  }
});

test("stopping the Helper doesn't wait for a further look: the board is told what is known", async (t) => {
  const env = await queueEnv(t);
  stillGoing(env);
  const relay = createRelay(env.ctx, env.state, {});
  const answer = relay.handle("pull_request", {
    action: "dequeued", number: 8, reason: "CI_FAILURE", pull_request: pull(8), repository: { full_name: "Org/App" }, sender: { login: "github-merge-queue[bot]" },
  });
  while (!env.logs.some((l) => /looking again/.test(l.msg))) await new Promise((r) => setTimeout(r, 5));
  const started = Date.now();
  await relay.stop();
  assert.equal((await answer).drop, "unexplained");
  assert.ok(Date.now() - started < 5_000);
});

// ---------------------------------------------------------------- what the commands say

test("pch why doesn't call a run with a second gate finished on its own", () => {
  const run = { runId: "r1", agentId: "a", status: "succeeded", createdAt: minutesAgo(30), finishedAt: minutesAgo(30) };
  const facts = {
    identifier: "ACM-1", issue: { status: "in_progress", assigneeAgentId: "a" }, me: "u", assignee: { name: "Dana", status: "idle" }, nameOf: () => "Dana",
    blockers: { readiness: { allBlockersDone: true }, blockers: [] }, wakes: [], runs: [run], ciRun: `${REPO}#${FIRST}`,
  };
  const gated = advise({ ...facts, config: loadConfig({ GITHUB_REPOS: REPO, GITHUB_TOKEN: "x", CI_SECOND_GATES: GATES }).config });
  assert.match(gated.steps[0], /second gate, `slow-gate`/);
  assert.match(gated.autoNote, /Commit statuses: Read/);
  const plain = advise({ ...facts, config: loadConfig({ GITHUB_REPOS: REPO, GITHUB_TOKEN: "x" }).config });
  assert.equal(plain.steps[0], "Wait for the run to finish.");
});

test("pch check says whether the token reads the statuses, and with a run, how the Helper reads it", async (t) => {
  const env = await watchdogEnv(t);
  env.gh.repos[REPO] = { default_branch: "main" };
  const lines = async (arg) => (await captureOutput(() => cmd.check(env.ctx, arg))).join("\n");
  assert.match(await lines(), /GitHub: GITHUB_TOKEN reads org\/app's commit statuses \(second gate `slow-gate` of checks\.yml\)/);
  env.gh.fail["GET statuses"] = 403;
  assert.match(await lines(), /GitHub: .*Commit statuses: read/);
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;
  delete env.gh.fail["GET statuses"];

  firstRun(env);
  const second = secondRun(env, { status: "in_progress" });
  publish(env, "pending");
  assert.match(await lines(urlOf(FIRST)), /org\/app run 40500000100 \(checks, pull_request, attempt 1\): not finished: it passed, and its second gate, `slow-gate`, is still open/);
  Object.assign(second, { status: "completed", conclusion: "failure" });
  publish(env, "failure", { at: 1, description: "a lane failed" });
  assert.match(await lines(String(FIRST)), /: finished, red: .*`slow-gate`.*"a lane failed" https:\/\/github\.com\/org\/app\/actions\/runs\/40500000150/);
  firstRun(env, { id: FIRST + 200, conclusion: "failure" });
  assert.match(await lines(urlOf(FIRST)), /replaced by run 40500000300 on the same commit: finished, red: failure/);
});
