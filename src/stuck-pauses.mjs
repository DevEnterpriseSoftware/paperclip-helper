// Watchdog 15, a pause that doesn't finish: an agent Paperclip still shows `pausing`.
//
// Paperclip accepts a pause at once, but finishes it only once it can prove that every
// run the agent has ever had has stopped and every workspace lease is cleaned up
// (agentExecutionsHaveStopped). Until then the agent stays `paused` with lifecycle
// state `pausing`, its lifecycle worker tries again about once a minute, reading all of
// the agent's runs each time, and a resume only takes effect once the pause has
// finished: Paperclip logs "agent.resumed" and lifts the holds, and the agent stays
// paused. Resuming again, the lifecycle retry and a restart of Paperclip change nothing
// while what holds it is still there. Seen holding one: old runs whose recorded process
// id or group belonged to another process after the host restarted, and started,
// cancelled legacy runs with no process id and no acknowledged cancellation.
//
// The usage-limit check (16) tells the board about pauses it made itself. This tells it
// about every other pause: once per pause, when the agent has been `pausing` for 15
// minutes with no run of its going (a run still stopping is a pause doing its job), and
// says whether a resume is waiting on it. It logs when Paperclip finishes the pause, and
// tells the board then too if the agent is running again. It never writes anything to
// Paperclip: proving a run stopped is Paperclip's to do, and a fix to its database the
// board's (troubleshooting.md, "A pause that never finishes").

import { ACTIVE_RUN, ts } from "./util.mjs";
import { limitPaused, PAUSE_HOLDERS } from "./limits.mjs";

// The same wait as the usage-limit check's (limits.mjs PAUSE_STUCK_MS).
export const PAUSE_STUCK_MS = 15 * 60_000;

const holdsOf = (agent) => (Array.isArray(agent?.lifecycleHolds) ? agent.lifecycleHolds : agent?.pauseReason ? [agent.pauseReason] : null);

// How long, for a person: "25 minutes", "4 hours 20 minutes", "2 days".
export function duration(ms) {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.floor(hours / 24)} days`;
  const rest = minutes % 60;
  return `${hours} hour${hours === 1 ? "" : "s"}${rest ? ` ${rest} minute${rest === 1 ? "" : "s"}` : ""}`;
}

// The note for the board about one agent.
export function stuckPauseNote({ name, pausedAt, now, resumeWaits, attempts = null }) {
  const at = new Date(pausedAt).toISOString().slice(11, 16);
  return (
    `${name} was paused ${duration(now - pausedAt)} ago (${at} UTC), and Paperclip still hasn't finished the pause (lifecycle state \`pausing\`` +
    (Number.isFinite(attempts) ? `, ${attempts} attempts so far` : "") +
    `)${resumeWaits ? `. ${name} has been resumed since, but a resume takes effect only once the pause finishes, so it stays paused` : ""}. ` +
    `No run of ${name}'s is going: one of its old runs or workspace leases is what Paperclip can't prove has stopped. ` +
    "Paperclip retries about once a minute and reads every run the agent has ever had each time, so a pause that can't finish also costs memory. " +
    PAUSE_HOLDERS
  );
}

// `record.stuckPause(agentId)`: { count, at, companyId, name, pausedAt, noted }, one per
// agent, for its current pause.
export function createStuckPauseCheck({ ctx, records, state, stats, dryRunSeen, record, noteToBoard }) {
  const { api, config, log } = ctx;
  const now = () => ctx.now();

  async function check(companyId, agents) {
    // Pauses noted before: finished now, or another pause since.
    for (const [key, r] of [...records.entries()]) {
      if (!key.startsWith("stuck-pause:") || r?.companyId !== companyId) continue;
      const agentId = key.slice("stuck-pause:".length);
      const agent = agents.get(agentId);
      if (agent && agent.lifecycleState === "pausing" && ts(agent.pausedAt) === r.pausedAt) continue; // still stuck: told once
      records.delete(key);
      state.touch();
      if (!agent) continue; // gone, or not listed this tick: nothing more to say
      const running = agent.status !== "paused" && agent.status !== "terminated";
      log("watchdog: Paperclip finished a pause it had been stuck on", { agent: r.name, status: agent.status, lifecycleState: agent.lifecycleState ?? null });
      if (r.noted && running) {
        await noteToBoard(companyId, `${r.name} is running again: Paperclip finished the pause it had been stuck on, and the resume that waited on it.`, { level: "info", agent: r.name });
      }
    }

    for (const agent of agents.values()) {
      if (agent.status !== "paused" || agent.lifecycleState !== "pausing") continue;
      const pausedAt = ts(agent.pausedAt);
      if (!pausedAt || now() - pausedAt < PAUSE_STUCK_MS) continue;
      const key = record.stuckPause(agent.id);
      if (records.get(key)?.pausedAt === pausedAt || dryRunSeen.has(`${key}:${pausedAt}`)) continue;
      if (limitPaused(records, companyId, agent)) continue; // the usage-limit check's own (16)
      // A run of its still going (or about to): the pause waits for it to stop, as it should.
      const runs = await api.request("GET", `/api/companies/${companyId}/heartbeat-runs?agentId=${agent.id}&limit=20`).catch(() => null);
      if (!Array.isArray(runs)) continue; // can't tell: next tick
      if (runs.some((r) => r.agentId === agent.id && ACTIVE_RUN.has(r.status))) continue;
      const holds = holdsOf(agent);
      const resumeWaits = Array.isArray(holds) && holds.length === 0;
      const attempts = Number(agent.lifecycleOperation?.attempts);
      const extra = { agent: agent.name, pausedAt: agent.pausedAt, resumeWaits, ...(Number.isFinite(attempts) ? { attempts } : {}) };
      if (config.dryRun) {
        dryRunSeen.add(`${key}:${pausedAt}`);
        log("watchdog: would tell the board that Paperclip hasn't finished pausing an agent (dry run)", extra);
        continue;
      }
      records.set(key, { count: 1, at: now(), companyId, name: agent.name, pausedAt, noted: true });
      state.touch();
      stats.stuckPauses = (stats.stuckPauses ?? 0) + 1;
      log.warn("watchdog: Paperclip hasn't finished pausing an agent", extra);
      await noteToBoard(companyId, stuckPauseNote({ name: agent.name, pausedAt, now: now(), resumeWaits, attempts: Number.isFinite(attempts) ? attempts : null }), { agent: agent.name });
    }
  }

  return { check };
}
