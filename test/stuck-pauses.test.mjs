// Watchdog 15, a pause that doesn't finish (stuck-pauses.mjs): an agent Paperclip still
// shows `pausing`, whoever paused it, is told to the board once per pause.

import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { ids, uuid } from "./fake-paperclip.mjs";
import { createWatchdog } from "../src/watchdog.mjs";
import { duration, PAUSE_STUCK_MS, stuckPauseNote } from "../src/stuck-pauses.mjs";

const MIN = 60_000;

async function watchdogEnv(t, extra = {}) {
  const clock = { now: Date.now() };
  const env = await setup({ env: { WATCHDOG_STALL_SEC: "180", WATCHDOG_NOTIFY_ISSUE: "ACM-1", ...extra }, now: () => clock.now });
  t.after(env.close);
  env.db.issues.push({ id: uuid(), identifier: "ACM-1", companyId: ids.company, status: "todo", updatedAt: new Date(clock.now - 60 * MIN).toISOString() });
  return { ...env, clock, watchdog: createWatchdog(env.ctx, env.state), later: (min) => (clock.now += min * MIN) };
}

// Paused by a person `ago` minutes back and still `pausing`; resumed since when `resumed`
// (Paperclip lifts the holds and leaves it paused).
function stuckAgent(env, { ago = 20, resumed = false, name = "Carla" } = {}) {
  const agent = {
    id: uuid(), companyId: ids.company, name, adapterType: "codex_local", status: "paused", lifecycleState: "pausing",
    lifecycleHolds: resumed ? [] : ["manual"], pausedAt: new Date(env.clock.now - ago * MIN).toISOString(),
  };
  env.db.agents.push(agent);
  return agent;
}

const notes = (env) => env.logs.filter((l) => l.msg === "watchdog: a note for the board");
const boardComments = (env) => env.db.comments.filter((c) => c.identifier === "ACM-1");

test("an agent still pausing 15 minutes on, with no run going, is told to the board once, with the resume that waits on it", async (t) => {
  const env = await watchdogEnv(t);
  const carla = stuckAgent(env, { ago: 260, resumed: true });
  await env.watchdog.tick();
  const [note, ...more] = notes(env);
  assert.equal(more.length, 0);
  assert.match(note.text, /^Carla was paused 4 hours 20 minutes ago \(\d\d:\d\d UTC\), and Paperclip still hasn't finished the pause \(lifecycle state `pausing`\)\. Carla has been resumed since, but a resume takes effect only once the pause finishes, so it stays paused\./);
  assert.match(note.text, /now belongs to another process \(common after the host, or WSL, restarted/);
  assert.match(note.text, /Resuming again, Paperclip's lifecycle retry and restarting Paperclip don't help/);
  assert.match(note.text, /"A pause that never finishes" shows how to find which\.$/);
  assert.equal(boardComments(env).length, 1, "posted on the notify issue");
  assert.equal(env.watchdog.stats.stuckPauses, 1);
  assert.ok(env.logs.some((l) => l.msg === "watchdog: Paperclip hasn't finished pausing an agent" && l.agent === "Carla" && l.resumeWaits === true));

  for (let i = 0; i < 3; i += 1) {
    env.later(5);
    await env.watchdog.tick();
  }
  assert.equal(notes(env).length, 1, "once per pause");
  assert.equal(env.db.patches.length, 0, "nothing changed in Paperclip");
  assert.equal(env.fake.requests.filter((r) => r.method !== "GET" && !r.path.includes("/comments")).length, 0);

  // Paperclip finishes the pause (someone dealt with the old runs) and the waiting resume with it.
  Object.assign(carla, { status: "idle", lifecycleState: "ready", pausedAt: null });
  env.later(1);
  await env.watchdog.tick();
  assert.ok(env.logs.some((l) => l.msg === "watchdog: Paperclip finished a pause it had been stuck on" && l.agent === "Carla"));
  assert.match(notes(env).at(-1).text, /^Carla is running again: Paperclip finished the pause it had been stuck on/);
});

test("left alone: a pause under 15 minutes, a run still stopping, a finished pause, and the usage-limit check's own pause", async (t) => {
  const young = await watchdogEnv(t);
  stuckAgent(young, { ago: 10 });
  await young.watchdog.tick();
  assert.equal(notes(young).length, 0);

  const busy = await watchdogEnv(t);
  const b = stuckAgent(busy, { ago: 30 });
  busy.db.heartbeatRuns.push({ id: uuid(), companyId: ids.company, agentId: b.id, status: "running", createdAt: new Date(busy.clock.now - 31 * MIN).toISOString() });
  await busy.watchdog.tick();
  assert.equal(notes(busy).length, 0, "a run still going: the pause waits for it, as it should");

  const done = await watchdogEnv(t);
  const c = stuckAgent(done, { ago: 60 });
  c.lifecycleState = "paused";
  await done.watchdog.tick();
  assert.equal(notes(done).length, 0);

  // Paused by the usage-limit check: it reports its own (limits.mjs notePausing).
  const limit = await watchdogEnv(t);
  const d = stuckAgent(limit, { ago: 30 });
  limit.state.nudges.set(`limit:${ids.company}:claude:machine`, { count: 1, at: limit.clock.now, companyId: ids.company, account: "claude:machine", paused: { [d.id]: { name: d.name, pausedAt: d.pausedAt, tries: 0 } } });
  await limit.watchdog.tick();
  assert.ok(!notes(limit).some((n) => /still hasn't finished the pause \(lifecycle state/.test(n.text)), "not told twice");
});

test("a new pause of the same agent is told again; a dry run says what it would tell", async (t) => {
  const env = await watchdogEnv(t);
  const a = stuckAgent(env, { ago: 20 });
  await env.watchdog.tick();
  assert.equal(notes(env).length, 1);
  Object.assign(a, { status: "idle", lifecycleState: "ready", pausedAt: null });
  env.later(1);
  await env.watchdog.tick();
  Object.assign(a, { status: "paused", lifecycleState: "pausing", pausedAt: new Date(env.clock.now).toISOString() });
  env.later(16);
  await env.watchdog.tick();
  assert.equal(notes(env).filter((n) => /still hasn't finished the pause/.test(n.text)).length, 2);

  const dry = await watchdogEnv(t, { DRY_RUN: "true" });
  stuckAgent(dry, { ago: 20 });
  await dry.watchdog.tick();
  await dry.watchdog.tick();
  assert.equal(notes(dry).length, 0);
  assert.equal(dry.logs.filter((l) => l.msg === "watchdog: would tell the board that Paperclip hasn't finished pausing an agent (dry run)").length, 1);
});

test("the note and its durations read as a person would say them", () => {
  assert.equal(PAUSE_STUCK_MS, 15 * MIN);
  assert.equal(duration(1 * MIN), "1 minute");
  assert.equal(duration(25 * MIN), "25 minutes");
  assert.equal(duration(60 * MIN), "1 hour");
  assert.equal(duration(61 * MIN), "1 hour 1 minute");
  assert.equal(duration(50 * 60 * MIN), "2 days");
  const text = stuckPauseNote({ name: "Dana", pausedAt: Date.parse("2026-11-20T08:45:00Z"), now: Date.parse("2026-11-20T09:06:00Z"), resumeWaits: false, attempts: 21 });
  assert.match(text, /^Dana was paused 21 minutes ago \(08:45 UTC\), and Paperclip still hasn't finished the pause \(lifecycle state `pausing`, 21 attempts so far\)\. No run of Dana's is going/);
});
