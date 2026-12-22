// Watchdog 24 with WATCHDOG_CANCEL_DETACHED_RUNS (detached-runs.mjs, host-boot.mjs): a run left
// running with a lost process after the host itself restarted is cancelled by the watchdog,
// only when that restart is proven. The proof: the helper saw the kernel's boot id change
// (/proc/sys/kernel/random/boot_id, recorded each check in its state file), Paperclip
// restarted after the helper last saw the old boot (so they share the kernel), Paperclip says
// it can't prove the run's process stopped because the process space changed
// (different_process_space), and the run's controlling process started before the helper last
// saw the old boot. Then the run's processes ended with that boot. After the cancel, watchdog 22
// releases the hold Paperclip puts on the issue and wakes the agent.

import { test } from "node:test";
import assert from "node:assert/strict";
import { captureOutput, setup } from "./helpers.mjs";
import { ids, uuid } from "./fake-paperclip.mjs";
import { createWatchdog } from "../src/watchdog.mjs";
import { createStateStore } from "../src/store.mjs";

const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const BOOT_A = "2ff15b88-0c1d-4c9e-9a51-6f0a3d1e7b42";
const BOOT_B = "9a4e01c7-55d2-4b7f-8e13-c2f6b0a94d10";
const LOST = (pid, reason = "different_process_space") =>
  `Lost in-memory process handle, and cannot prove child pid ${pid} stopped (${reason}); stop the run to release it`;

async function hostEnv(t, extra = {}) {
  const clock = { now: Date.parse("2026-12-15T09:00:00Z") };
  const host = { bootId: BOOT_A };
  const env = await setup({
    env: { WATCHDOG_STALL_SEC: "180", WATCHDOG_NOTIFY_ISSUE: "ACM-1", PAPERCLIP_PUBLIC_URL: "https://paperclip.example.com", WATCHDOG_CANCEL_DETACHED_RUNS: "true", ...extra },
    now: () => clock.now,
    readBootId: () => host.bootId,
  });
  t.after(env.close);
  env.db.now = () => clock.now;
  env.db.issues.push({ id: uuid(), identifier: "ACM-1", companyId: ids.company, status: "todo", updatedAt: iso(clock.now - 60 * MIN) });
  const later = (min) => (clock.now += min * MIN);
  return { ...env, clock, host, later, watchdog: createWatchdog(env.ctx, env.state) };
}

const carlaOn = (env) => {
  const carla = { id: uuid(), companyId: ids.company, name: "Carla", adapterType: "claude_local", status: "running" };
  env.db.agents.push(carla);
  const issue = { id: uuid(), identifier: "ACM-50", companyId: ids.company, status: "in_progress", assigneeAgentId: carla.id, updatedAt: iso(env.clock.now - 90 * MIN) };
  env.db.issues.push(issue);
  return { carla, issue };
};

// Carla's run, under a Paperclip process (its controller) that started `controllerMin` minutes
// ago, as GET /api/heartbeat-runs/:id has it before Paperclip's restart.
function longRun(env, carla, issue, { controllerMin = 20 * 60, controllerStartedAt = iso(env.clock.now - controllerMin * MIN) } = {}) {
  const runId = uuid();
  const run = {
    id: runId, companyId: ids.company, agentId: carla.id, status: "running", errorCode: null, error: null, runtimeMode: "legacy",
    contextSnapshot: { issueId: issue.id, wakeReason: "issue_commented" }, createdAt: iso(env.clock.now - 81 * MIN), startedAt: iso(env.clock.now - 80 * MIN),
    updatedAt: iso(env.clock.now - MIN), processPid: 4242, processGroupId: null, processStartedAt: iso(env.clock.now - 80 * MIN),
    controllerBootId: "5b0c3e7a-1f2d-4c8b-9e6a-7d4f2a1b3c5e",
    controllerProcess: { pid: 811, bootId: "5b0c3e7a-1f2d-4c8b-9e6a-7d4f2a1b3c5e", hostHash: "8f2c1a9d4e6b7c3a5f0d2e1b9c8a7f6e", processStartedAt: controllerStartedAt },
    usageJson: { inputTokens: 90_000, outputTokens: 6_000 },
  };
  env.db.heartbeatRuns.push(run);
  env.db.issueRuns[issue.id] = [{ runId, agentId: carla.id, status: "running", errorCode: null, createdAt: run.createdAt, startedAt: run.startedAt, finishedAt: null, contextIssueId: issue.id }];
  return run;
}

// The host restarts `downMin` minutes after now (the helper's last look at the old boot was
// now), Paperclip starts `upMin` minutes after that, and marks the run detached a minute on.
function hostRestart(env, run, { downMin = 15, upMin = 33, reason = "different_process_space", paperclipRestarts = true } = {}) {
  env.later(downMin);
  env.host.bootId = BOOT_B;
  const paperclipStart = env.clock.now + upMin * MIN;
  env.later(upMin);
  if (paperclipRestarts) env.db.serverInfo = { processStartedAt: iso(paperclipStart), git: { available: false } };
  Object.assign(run, { errorCode: "process_detached", error: LOST(run.processPid, reason), updatedAt: iso(env.clock.now + MIN) });
  env.db.issueRuns[run.contextSnapshot.issueId][0].errorCode = "process_detached";
  return paperclipStart;
}

const notes = (env) => env.logs.filter((l) => l.msg === "watchdog: a note for the board");
const cancels = (env) => env.db.runCancels ?? [];

test("hostRestartProof: every part must hold", async () => {
  const { hostRestartProof } = await import("../src/detached-runs.mjs");
  const boot = { bootId: BOOT_B, previous: { bootId: BOOT_A, lastSeenAt: "2026-12-15T09:00:00.000Z" } };
  const run = {
    status: "running", errorCode: "process_detached", error: LOST(4242),
    controllerProcess: { processStartedAt: "2026-12-14T12:23:16.000Z" }, processStartedAt: "2026-12-15T07:40:00.000Z",
  };
  const paperclipStartedAt = Date.parse("2026-12-15T09:48:00Z");
  const ok = hostRestartProof({ run, boot, paperclipStartedAt });
  assert.equal(ok.proven, true, ok.why);
  assert.equal(ok.oldBootId, BOOT_A);
  assert.equal(ok.newBootId, BOOT_B);
  const no = (over, why, extra = {}) => {
    const p = hostRestartProof({ run: { ...run, ...over }, boot, paperclipStartedAt, ...extra });
    assert.equal(p.proven, false, why);
    assert.ok(p.why, `says why: ${why}`);
  };
  no({ error: LOST(4242, "process_start_time_unavailable") }, "Paperclip couldn't compare start times: not a process-space change");
  no({ error: "Lost in-memory process handle, but child pid 4242 is still alive" }, "still alive");
  no({ status: "cancelled" }, "not running");
  no({ errorCode: null }, "not detached");
  no({ controllerProcess: null }, "no controller start time");
  no({ controllerProcess: { processStartedAt: "2026-12-15T09:00:01.000Z" } }, "its controller started after the helper last saw the old boot");
  no({ processStartedAt: "2026-12-15T09:30:00.000Z" }, "its child started after the helper last saw the old boot");
  no({}, "no boot change seen", { boot: { bootId: BOOT_A, previous: null } });
  no({}, "the boot id couldn't be read", { boot: null });
  no({}, "Paperclip didn't restart after the old boot: not the same kernel", { paperclipStartedAt: Date.parse("2026-12-15T08:00:00Z") });
  no({}, "Paperclip's start unknown", { paperclipStartedAt: null });
});

test("after a proven host restart the run is cancelled once, logged with both boot ids, and 22 then releases its hold and wakes the agent", async (t) => {
  const env = await hostEnv(t);
  env.db.holdOnBoardCancel = true;
  const { carla, issue } = carlaOn(env);
  const run = longRun(env, carla, issue);
  await env.watchdog.tick(); // the helper sees boot A
  const lastSeenOld = env.clock.now;

  // The host restarts. The helper's container comes back with Paperclip: a new process, so a new watchdog.
  const paperclipStart = hostRestart(env, run);
  const watchdog = createWatchdog(env.ctx, createStateStore(env.ctx.config.stateFile, { now: () => env.clock.now }));
  await watchdog.tick();
  assert.ok(env.logs.some((l) => l.msg === "watchdog: this host restarted" && l.before === BOOT_A && l.now === BOOT_B), "the restart is logged");
  assert.equal(cancels(env).length, 0, "within the settle window: nothing yet");

  env.later(11);
  await watchdog.tick();
  assert.equal(cancels(env).length, 1);
  assert.equal(cancels(env)[0].runId, run.id);
  assert.equal(run.status, "cancelled");
  const line = env.logs.find((l) => l.msg === "watchdog: cancelled a run left running from before this host restarted");
  assert.ok(line, "one log line per cancel");
  assert.deepEqual(
    { run: line.run, agent: line.agent, issue: line.issue, oldBootId: line.oldBootId, newBootId: line.newBootId, oldBootLastSeenAt: line.oldBootLastSeenAt, controllerStartedAt: line.controllerStartedAt, paperclipStartedAt: line.paperclipStartedAt, controllerBootId: line.controllerBootId },
    { run: run.id, agent: "Carla", issue: "ACM-50", oldBootId: BOOT_A, newBootId: BOOT_B, oldBootLastSeenAt: iso(lastSeenOld), controllerStartedAt: run.controllerProcess.processStartedAt, paperclipStartedAt: iso(paperclipStart), controllerBootId: run.controllerBootId },
  );
  assert.ok(line.cancelledAt);
  assert.equal(watchdog.stats.detachedCancels, 1);
  assert.equal(watchdog.stats.detachedCancelled.length, 1);
  assert.equal(watchdog.stats.detachedCancelled[0].oldBootId, BOOT_A);

  const [note, ...more] = notes(env);
  assert.equal(more.length, 0, "one note: the cancel, not also the report");
  assert.match(note.text, /^This host restarted \(kernel boot 2ff15b88 → 9a4e01c7\), and Paperclip with it at \d\d:\d\d UTC\. The watchdog cancelled 1 run left running from before the restart: its processes ended with the old boot\./);
  assert.ok(note.text.includes(`- [Carla's run ${run.id.slice(0, 8)}](https://paperclip.example.com/ACM/agents/${carla.id}/runs/${run.id}) on ACM-50`), note.text);
  assert.match(note.text, /The watchdog releases the hold Paperclip puts on each issue after a cancel, and wakes its agent to check the branch\./);

  // Once per run.
  env.later(1);
  await watchdog.tick();
  assert.equal(cancels(env).length, 1);

  // Paperclip held ACM-50 behind the cancelled run: 22 releases it a stall window on, and wakes Carla.
  assert.ok(issue.executionBlocker);
  env.later(3);
  await watchdog.tick();
  assert.equal(issue.executionBlocker, null, "released");
  assert.equal(env.db.resolutions.length, 1);
  assert.equal(env.db.resolutions[0].body.executionReconciliation.actionOutcome, "mixed");
  env.clock.now += 60_000;
  await watchdog.tick();
  assert.equal(env.db.comments.filter((c) => c.issueId === issue.id && /board cancelled/.test(c.body)).length, 1, "Carla is asked to check the branch and continue");

});

test("pch status lists each run cancelled after a host restart, with both boot ids and the times", async (t) => {
  const env = await setup();
  t.after(env.close);
  const { writeJson } = await import("../src/store.mjs");
  const cmd = await import("../src/commands.mjs");
  writeJson(env.ctx.config.statusFile, {
    version: "1.24.0", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), relay: { on: false },
    watchdog: {
      on: true, lastTickAt: new Date().toISOString(), lastTickMs: 40, detachedCancels: 1,
      detachedCancelled: [{
        run: "97770fea-415f-4393-80f3-3d5d771c8c59", agent: "Carla", issue: "ACM-50", oldBootId: BOOT_A, newBootId: BOOT_B,
        oldBootLastSeenAt: "2026-12-15T09:14:00.000Z", controllerStartedAt: "2026-12-14T12:23:16.000Z", paperclipStartedAt: "2026-12-15T09:48:00.000Z", cancelledAt: "2026-12-15T09:59:00.000Z",
      }],
    },
  });
  const lines = (await captureOutput(() => cmd.status(env.ctx))).join("\n");
  assert.match(lines, /1 run left running from before a host restart cancelled/);
  assert.match(lines, /Cancelled after a host restart: Carla's run 97770fea on ACM-50 at 2026-12-15 09:59 UTC \(kernel boot 2ff15b88 → 9a4e01c7; its controller started 2026-12-14 12:23 UTC, the old boot last seen 2026-12-15 09:14 UTC, Paperclip restarted 2026-12-15 09:48 UTC\)\./);
});

test("off by default: the run is reported as before, never cancelled", async (t) => {
  const env = await hostEnv(t, { WATCHDOG_CANCEL_DETACHED_RUNS: "" });
  assert.equal(env.ctx.config.watchdogCancelDetachedRuns, false, "the product default");
  const plain = await setup();
  t.after(plain.close);
  assert.equal(plain.ctx.config.watchdogCancelDetachedRuns, false);
  const { carla, issue } = carlaOn(env);
  const run = longRun(env, carla, issue);
  await env.watchdog.tick();
  hostRestart(env, run);
  env.later(11);
  await env.watchdog.tick();
  assert.equal(cancels(env).length, 0);
  assert.match(notes(env)[0]?.text ?? "", /still shown running with a process Paperclip lost track of/);
  assert.match(notes(env)[0].text, /the watchdog never cancels a run/);
});

test("no proof, no cancel: each missing part leaves the run to the board, reported as before", async (t) => {
  // The helper wasn't running before the restart: it never saw the old boot.
  {
    const env = await hostEnv(t);
    const { carla, issue } = carlaOn(env);
    const run = longRun(env, carla, issue);
    env.host.bootId = BOOT_B;
    hostRestart(env, run);
    env.later(11);
    await env.watchdog.tick();
    assert.equal(cancels(env).length, 0, "no old boot on record");
    assert.match(notes(env)[0]?.text ?? "", /still shown running/);
    assert.ok(env.logs.some((l) => /not cancelled: no proof the host restarted/.test(l.msg) && /never saw/.test(l.why)), "says why, in the log");
  }
  // Paperclip didn't restart after the helper's host did: they don't share the kernel.
  {
    const env = await hostEnv(t);
    const { carla, issue } = carlaOn(env);
    const run = longRun(env, carla, issue);
    env.db.serverInfo = { processStartedAt: iso(env.clock.now - 30 * MIN), git: { available: false } };
    await env.watchdog.tick();
    hostRestart(env, run, { paperclipRestarts: false });
    env.later(11);
    await env.watchdog.tick();
    assert.equal(cancels(env).length, 0);
    const warned = env.logs.filter((l) => l.level === "warn" && /Paperclip didn't restart when this host did/.test(l.msg));
    assert.equal(warned.length, 1, "warned once");
    env.later(5);
    await env.watchdog.tick();
    assert.equal(env.logs.filter((l) => l.level === "warn" && /Paperclip didn't restart when this host did/.test(l.msg)).length, 1);
  }
  // Paperclip's reason isn't a process-space change.
  {
    const env = await hostEnv(t);
    const { carla, issue } = carlaOn(env);
    const run = longRun(env, carla, issue);
    await env.watchdog.tick();
    hostRestart(env, run, { reason: "process_start_time_unavailable" });
    env.later(11);
    await env.watchdog.tick();
    assert.equal(cancels(env).length, 0);
    assert.match(notes(env)[0]?.text ?? "", /still shown running/);
  }
  // Its controller started after the helper's last look at the old boot.
  {
    const env = await hostEnv(t);
    const { carla, issue } = carlaOn(env);
    const run = longRun(env, carla, issue, { controllerStartedAt: iso(Date.parse("2026-12-15T09:05:00Z")) });
    await env.watchdog.tick();
    hostRestart(env, run);
    env.later(11);
    await env.watchdog.tick();
    assert.equal(cancels(env).length, 0);
  }
  // No controller start on the run.
  {
    const env = await hostEnv(t);
    const { carla, issue } = carlaOn(env);
    const run = longRun(env, carla, issue);
    run.controllerProcess = null;
    await env.watchdog.tick();
    hostRestart(env, run);
    env.later(11);
    await env.watchdog.tick();
    assert.equal(cancels(env).length, 0);
  }
});

test("a dry run only logs; a refused cancel is told to the board once and not retried", async (t) => {
  {
    const env = await hostEnv(t, { DRY_RUN: "true" });
    const { carla, issue } = carlaOn(env);
    const run = longRun(env, carla, issue);
    await env.watchdog.tick();
    hostRestart(env, run);
    env.later(11);
    await env.watchdog.tick();
    assert.equal(cancels(env).length, 0);
    assert.ok(env.logs.some((l) => l.msg === "watchdog: would cancel a run left running from before this host restarted (dry run)" && l.oldBootId === BOOT_A));
  }
  {
    const env = await hostEnv(t);
    const { carla, issue } = carlaOn(env);
    const run = longRun(env, carla, issue);
    await env.watchdog.tick();
    hostRestart(env, run);
    env.fake.fail("POST", /\/cancel$/, 500, { times: 5 });
    env.later(11);
    await env.watchdog.tick();
    env.later(2);
    await env.watchdog.tick();
    assert.equal(run.status, "running");
    const told = notes(env).filter((n) => /couldn't cancel/.test(n.text));
    assert.equal(told.length, 1);
    assert.match(told[0].text, /Cancel it on its page/);
    assert.equal(env.fake.requests.filter((r) => r.method === "POST" && /\/cancel$/.test(r.path)).length, 1, "tried once");
  }
});
