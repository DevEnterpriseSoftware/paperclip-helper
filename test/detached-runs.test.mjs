// Watchdog 24 (detached-runs.mjs): runs Paperclip still shows running after it restarted,
// with a process it lost its handle on (errorCode process_detached), are told to the board
// once, with each run's page, its agent and issue, and the queued runs waiting behind it.
// The watchdog never cancels a run.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { ids, uuid } from "./fake-paperclip.mjs";
import { createWatchdog } from "../src/watchdog.mjs";

const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const LOST = (pid) => `Lost in-memory process handle, and cannot prove child pid ${pid} stopped (process_start_time_unavailable); stop the run to release it`;

async function detachedEnv(t, extra = {}) {
  const clock = { now: Date.now() };
  const env = await setup({ env: { WATCHDOG_STALL_SEC: "180", WATCHDOG_NOTIFY_ISSUE: "ACM-1", PAPERCLIP_PUBLIC_URL: "https://paperclip.example.com", ...extra }, now: () => clock.now });
  t.after(env.close);
  env.db.issues.push({ id: uuid(), identifier: "ACM-1", companyId: ids.company, status: "todo", updatedAt: iso(clock.now - 60 * MIN) });
  return { ...env, clock, watchdog: createWatchdog(env.ctx, env.state), later: (min) => (clock.now += min * MIN) };
}

let n = 100;
const agent = (env, name) => {
  const a = { id: uuid(), companyId: ids.company, name, adapterType: "claude_local", status: "running" };
  env.db.agents.push(a);
  return a;
};
const issue = (env, owner) => {
  n += 1;
  const i = { id: uuid(), identifier: `ACM-${n}`, companyId: ids.company, status: "in_progress", assigneeAgentId: owner.id, updatedAt: iso(env.clock.now - 90 * MIN) };
  env.db.issues.push(i);
  return i;
};
// A run Paperclip marked detached at `marked` (its updatedAt), started before the restart.
const detached = (env, owner, on, { marked = env.clock.now, pid = 4242 } = {}) => {
  const r = {
    id: uuid(), companyId: ids.company, agentId: owner.id, status: "running", errorCode: "process_detached", error: LOST(pid), processPid: pid,
    contextSnapshot: { issueId: on.id }, createdAt: iso(env.clock.now - 80 * MIN), startedAt: iso(env.clock.now - 79 * MIN), updatedAt: iso(marked),
  };
  env.db.heartbeatRuns.push(r);
  return r;
};
const queued = (env, owner, on) => {
  const r = { id: uuid(), companyId: ids.company, agentId: owner.id, status: "queued", contextSnapshot: { issueId: on.id }, createdAt: iso(env.clock.now - 5 * MIN) };
  env.db.heartbeatRuns.push(r);
  return r;
};
const notes = (env) => env.logs.filter((l) => l.msg === "watchdog: a note for the board");
const writes = (env) => env.fake.requests.filter((r) => r.method !== "GET" && !(r.method === "POST" && /\/comments$/.test(r.path)));

test("runs left running with a lost process after Paperclip restarted are told to the board once, with their pages and what waits behind them", async (t) => {
  const env = await detachedEnv(t);
  const carla = agent(env, "Carla");
  const gilfoyle = agent(env, "Gilfoyle");
  const a = issue(env, carla);
  const b = issue(env, gilfoyle);
  const c = issue(env, carla);
  const restart = env.clock.now;
  env.db.serverInfo = { processStartedAt: iso(restart), git: { available: false } };
  const r1 = detached(env, carla, a, { marked: restart + MIN });
  const r2 = detached(env, gilfoyle, b, { marked: restart + MIN, pid: 5150 });
  const q1 = queued(env, carla, c);
  queued(env, carla, a);
  // A run that is simply running is left alone.
  env.db.heartbeatRuns.push({ id: uuid(), companyId: ids.company, agentId: gilfoyle.id, status: "running", contextSnapshot: { issueId: b.id }, createdAt: iso(env.clock.now), updatedAt: iso(env.clock.now) });

  env.later(5);
  await env.watchdog.tick();
  assert.equal(notes(env).length, 0, "Paperclip gets ten minutes after its restart to settle them itself");

  env.later(6);
  await env.watchdog.tick();
  const [note, ...more] = notes(env);
  assert.equal(more.length, 0, "one note for them all");
  assert.match(note.text, /^Paperclip restarted at \d\d:\d\d UTC\. 2 runs are still shown running with a process Paperclip lost track of \(`process_detached`\), 10 minutes on\. Each holds its issue and a run slot of its agent's\./);
  assert.ok(note.text.includes(`- [Carla's run ${r1.id.slice(0, 8)}](https://paperclip.example.com/ACM/agents/${carla.id}/runs/${r1.id}) on ${a.identifier}.`), note.text);
  assert.ok(note.text.includes(`- [Gilfoyle's run ${r2.id.slice(0, 8)}](https://paperclip.example.com/ACM/agents/${gilfoyle.id}/runs/${r2.id}) on ${b.identifier}. Paperclip can't prove its process stopped, so it never settles it. Paperclip says:`), note.text);
  assert.ok(note.text.includes(`2 runs of Carla's are queued (${c.identifier}, ${a.identifier})`), note.text);
  assert.match(note.text, /"Lost in-memory process handle, and cannot prove child pid 4242 stopped/);
  assert.match(note.text, /Cancel each run on its page once you're sure it isn't working any more: the watchdog never cancels a run\./);
  assert.match(note.text, /releases the hold Paperclip puts on its issue after your cancel, and wakes its agent/);
  assert.equal(env.watchdog.stats.detachedRuns, 2);
  assert.ok(env.logs.some((l) => l.msg === "watchdog: runs still running with a lost process after Paperclip restarted" && l.runs.length === 2));
  assert.equal(writes(env).length, 0, "nothing cancelled or changed");
  assert.equal(q1.status, "queued");

  for (let i = 0; i < 3; i += 1) {
    env.later(5);
    await env.watchdog.tick();
  }
  assert.equal(notes(env).length, 1, "once per run");

  // Another run detached later (a second restart) gets its own note.
  env.db.serverInfo = { processStartedAt: iso(env.clock.now), git: { available: false } };
  const d = issue(env, gilfoyle);
  const r3 = detached(env, gilfoyle, d, { marked: env.clock.now });
  env.later(12);
  await env.watchdog.tick();
  assert.equal(notes(env).length, 2);
  assert.ok(notes(env)[1].text.includes(r3.id), "the new run only");
  assert.ok(!notes(env)[1].text.includes(r1.id));
});

test("without Paperclip's start time, a run counts from when Paperclip marked it detached; off and dry runs tell nothing", async (t) => {
  const env = await detachedEnv(t, { PAPERCLIP_PUBLIC_URL: "" });
  const carla = agent(env, "Carla");
  const a = issue(env, carla);
  const r = detached(env, carla, a, { marked: env.clock.now - 4 * MIN });
  await env.watchdog.tick();
  assert.equal(notes(env).length, 0);
  env.later(7);
  await env.watchdog.tick();
  const [note] = notes(env);
  assert.match(note.text, /^1 run is still shown running with a process Paperclip lost track of \(`process_detached`\), 11 minutes on\./);
  // No public address: the page is on the address the helper reaches Paperclip at.
  assert.ok(note.text.includes(`](${env.fake.url}/ACM/agents/${carla.id}/runs/${r.id})`), note.text);
  assert.doesNotMatch(note.text, /queued/);

  const off = await detachedEnv(t, { WATCHDOG_DETACHED_RUNS: "false" });
  const o = agent(off, "Carla");
  detached(off, o, issue(off, o), { marked: off.clock.now - 30 * MIN });
  await off.watchdog.tick();
  assert.equal(notes(off).length, 0);

  const dry = await detachedEnv(t, { DRY_RUN: "true" });
  const y = agent(dry, "Carla");
  detached(dry, y, issue(dry, y), { marked: dry.clock.now - 30 * MIN });
  await dry.watchdog.tick();
  await dry.watchdog.tick();
  assert.equal(notes(dry).length, 0);
  assert.equal(dry.logs.filter((l) => l.msg === "watchdog: would tell the board about runs still running with a lost process (dry run)").length, 1);
});

test("a detached run whose process is still alive is told only after an hour, worded as possibly still working", async (t) => {
  const env = await detachedEnv(t);
  const carla = agent(env, "Carla");
  const a = issue(env, carla);
  env.db.serverInfo = { processStartedAt: iso(env.clock.now), git: { available: false } };
  const r = detached(env, carla, a, { marked: env.clock.now });
  r.error = "Lost in-memory process handle, but child pid 4242 is still alive";
  env.later(30);
  await env.watchdog.tick();
  assert.equal(notes(env).length, 0, "it may settle by itself when the process exits");
  env.later(31);
  await env.watchdog.tick();
  const [note] = notes(env);
  assert.match(note.text, /Its recorded process is still alive: it may still be working, or the pid now belongs to something else\./);
});

test("a run marked detached after Paperclip's start counts from when it was marked", async (t) => {
  const env = await detachedEnv(t);
  const carla = agent(env, "Carla");
  env.db.serverInfo = { processStartedAt: iso(env.clock.now - 3 * 24 * 60 * MIN), git: { available: false } };
  detached(env, carla, issue(env, carla), { marked: env.clock.now });
  await env.watchdog.tick();
  assert.equal(notes(env).length, 0, "not at once: ten minutes from when it was marked");
  env.later(11);
  await env.watchdog.tick();
  assert.equal(notes(env).length, 1);
});
