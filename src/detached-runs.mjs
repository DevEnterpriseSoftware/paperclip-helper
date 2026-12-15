// Watchdog 24: runs left running with a process Paperclip lost track of.
//
// When Paperclip restarts (the host or WSL restarted, Paperclip crashed or was
// upgraded), every run it was executing loses its in-memory process handle. Its
// recovery then checks the run's recorded child process: one it can prove is gone is
// recovered, but one whose pid it can't prove stopped (after a host restart the pid
// can belong to an unrelated process, and Paperclip compares start times only when the
// run recorded one) is left `running` with errorCode `process_detached` and the error
// "Lost in-memory process handle, and cannot prove child pid … stopped …; stop the run
// to release it" (services/heartbeat/recovery.ts). Nothing settles it after that: it
// stays running for good, holds its issue, and every queued run of the same agent waits
// behind it for a free slot. Only a person's Cancel on the run's page ends it.
//
// Paperclip also marks a run detached while its child is still alive ("…, but child pid N
// is still alive"): that one settles once the process exits, so it is told only after
// ALIVE_SETTLE_MS, worded as such.
//
// With WATCHDOG_DETACHED_RUNS on, once such a run has been detached for
// DETACHED_SETTLE_MS, from the later of Paperclip's restart (GET /api/health serverInfo
// .processStartedAt) and the run's updatedAt (when Paperclip marked it), the
// board is told once per run, in one note per company and tick: each run's page, its
// agent and issue, Paperclip's message, and the queued runs of the same agent waiting
// behind it. Once the board has cancelled one, the hold Paperclip puts on its issue is
// released by 22 (unstarted-holds.mjs, a run the board cancelled) and the agent woken.
//
// With WATCHDOG_CANCEL_DETACHED_RUNS on, the watchdog cancels such a run itself, but only
// one whose processes provably ended with a restart of this host (hostRestartProof), and
// only once it is due as above. Everything else is still the board's. The proof:
//   - the helper saw the kernel's boot id change (host-boot.mjs), and last saw the old boot
//     at `previous.lastSeenAt`;
//   - Paperclip started after that moment: a kernel restart restarts Paperclip, so one that
//     didn't restart doesn't share this kernel (a helper on another machine, or a Docker VM
//     restarted alone), and then nothing is cancelled;
//   - Paperclip can't prove the run's process stopped because the process space changed
//     ("cannot prove child pid N stopped (different_process_space)": hostname, kernel boot or
//     pid namespace, services/owner-proof.ts), not for any other reason;
//   - the run's controlling process (controllerProcess.processStartedAt, the Paperclip process
//     that started it) and its child, when the run records the child's start, started no later
//     than the helper's last look at the old boot. So they ran under the old boot, and every
//     process of that boot is gone.
// The cancel is Paperclip's own board cancel (POST /api/heartbeat-runs/:id/cancel), stamped
// "Cancelled by a board operator", so 22 then releases the issue's hold as it would after
// yours. Once per run; a refused cancel is told to the board and not tried again.

import { ts } from "./util.mjs";

export const DETACHED_CODE = "process_detached";
export const DETACHED_SETTLE_MS = 10 * 60_000;
// Paperclip also marks a run detached when its child is still alive ("…, but child pid N is
// still alive", or its process group): that run settles by itself once the process exits,
// unless the pid now belongs to something else. It is told only after an hour.
export const ALIVE_SETTLE_MS = 60 * 60_000;
const CANNOT_PROVE = /cannot prove/i;
// Paperclip's reason when the run's process space (hostname, kernel boot, pid namespace) changed.
const PROCESS_SPACE_CHANGED = /cannot prove child pid \d+ stopped \(different_process_space\)/;
const MAX_CANCELS_KEPT = 10;
const day = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
const DAY_MS = 24 * 60 * 60_000;
// Paperclip's run list, newest first: a detached run started before the restart, so it is
// among the latest few hundred while it matters (the list is shared with 16's read).
const RUN_WINDOW = 200;
const MAX_QUEUED_NAMED = 5;
const short = (id) => String(id ?? "?").slice(0, 8);
const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);
const minutes = (ms) => {
  const m = Math.max(1, Math.round(ms / 60_000));
  return `${m} minute${m === 1 ? "" : "s"}`;
};
const issueIdOf = (run) => run?.contextSnapshot?.issueId ?? run?.issueId ?? null;

export const detachedRun = (run) => run?.status === "running" && run.errorCode === DETACHED_CODE;

// Whether this run's processes provably ended with a restart of this host (see the top).
// `run`: GET /api/heartbeat-runs/:id; `boot`: host-boot.mjs's record; `paperclipStartedAt`:
// GET /api/health serverInfo.processStartedAt (ms). { proven, why, sameKernel, ...evidence }.
export function hostRestartProof({ run, boot, paperclipStartedAt }) {
  const no = (why, extra = {}) => ({ proven: false, why, ...extra });
  if (!boot?.bootId) return no("this host's kernel boot id can't be read here");
  if (!boot.previous?.bootId || !ts(boot.previous.lastSeenAt)) return no("the watchdog never saw this host's previous boot (it wasn't running before the restart)");
  if (!detachedRun(run)) return no(`the run isn't running with ${DETACHED_CODE}`);
  if (!PROCESS_SPACE_CHANGED.test(String(run.error ?? ""))) return no("Paperclip doesn't say the run's process space changed (different_process_space)");
  const lastSeen = ts(boot.previous.lastSeenAt);
  if (!paperclipStartedAt) return no("Paperclip doesn't say when it started");
  if (paperclipStartedAt <= lastSeen) return no("Paperclip didn't restart when this host did, so they don't share a kernel", { sameKernel: false });
  const controllerAt = ts(run.controllerProcess?.processStartedAt);
  if (!controllerAt) return no("the run records no start time for the Paperclip process that controlled it");
  if (controllerAt > lastSeen) return no("the Paperclip process that controlled the run started after the watchdog last saw the previous boot");
  const childAt = ts(run.processStartedAt);
  if (childAt && childAt > lastSeen) return no("the run's process started after the watchdog last saw the previous boot");
  return {
    proven: true, why: null, sameKernel: true,
    oldBootId: boot.previous.bootId, newBootId: boot.bootId, oldBootLastSeenAt: new Date(lastSeen).toISOString(),
    controllerStartedAt: new Date(controllerAt).toISOString(), paperclipStartedAt: new Date(paperclipStartedAt).toISOString(),
    controllerBootId: run.controllerBootId ?? run.controllerProcess?.bootId ?? null,
  };
}

export function createDetachedRunCheck({ ctx, records, state, stats, dryRunSeen, record, agentFor, noteToBoard, hostBoot = () => null }) {
  const { api, config, log } = ctx;
  const now = () => ctx.now();

  // When Paperclip's process started, or null when it doesn't say (an older Paperclip,
  // or a key it doesn't tell). Logged once when it changes.
  async function serverStart() {
    const health = await api.request("GET", "/api/health").catch(() => null);
    const at = ts(health?.serverInfo?.processStartedAt);
    if (!at) return null;
    const key = record.paperclipStart();
    const seen = records.get(key);
    if (seen?.startedAt !== at) {
      if (seen?.startedAt) log("watchdog: Paperclip restarted", { startedAt: new Date(at).toISOString(), before: new Date(seen.startedAt).toISOString() });
      records.set(key, { count: 0, at: now(), startedAt: at });
      state.touch();
    }
    return at;
  }

  async function companyPrefix(companyId, issues) {
    const fromIssue = [...issues.values()].map((i) => String(i?.identifier ?? "").split("-")[0]).find(Boolean);
    if (fromIssue) return fromIssue;
    const company = await api.request("GET", `/api/companies/${companyId}`).catch(() => null);
    return company?.issuePrefix ?? null;
  }

  async function check(companyId, agents) {
    const runs = await api.request("GET", `/api/companies/${companyId}/heartbeat-runs?limit=${RUN_WINDOW}`).catch(() => null);
    if (!Array.isArray(runs)) return;
    // Told already, and still detached: the record is kept fresh, so it isn't told again a
    // week later when the state file forgets old records.
    for (const r of runs) {
      const rec = detachedRun(r) ? records.get(record.detachedRun(r.id)) : null;
      if (rec && now() - rec.at > DAY_MS) {
        records.set(record.detachedRun(r.id), { ...rec, at: now() });
        state.touch();
      }
    }
    const lost = runs.filter((r) => detachedRun(r) && !records.has(record.detachedRun(r.id)) && !dryRunSeen.has(record.detachedRun(r.id)));
    if (!lost.length) return;
    const startedAt = await serverStart();
    // From the later of Paperclip's restart and when Paperclip marked the run (a handle can
    // be lost without the process restarting: a managed dev server's code reload).
    const since = (r) => Math.max(startedAt ?? 0, ts(r.updatedAt) ?? 0) || ts(r.startedAt);
    const settle = (r) => (CANNOT_PROVE.test(String(r.error ?? "")) ? DETACHED_SETTLE_MS : ALIVE_SETTLE_MS);
    let due = lost.filter((r) => since(r) && now() - since(r) >= settle(r));
    if (!due.length) return;
    if (config.watchdogCancelDetachedRuns) {
      const cancelled = await cancelProven(companyId, agents, due, startedAt);
      due = due.filter((r) => !cancelled.has(r.id));
      if (!due.length) return;
    }

    const issues = new Map();
    const issueOf = async (id) => {
      if (!id) return null;
      if (!issues.has(id)) issues.set(id, await api.request("GET", `/api/issues/${id}`).catch(() => null));
      return issues.get(id);
    };
    const lines = [];
    const logged = [];
    for (const r of due) {
      const owner = agents.get(r.agentId) ?? (await agentFor(r.agentId, agents).catch(() => null));
      const on = await issueOf(issueIdOf(r));
      const behind = runs.filter((q) => q.status === "queued" && q.agentId === r.agentId);
      const behindIssues = [];
      for (const q of behind.slice(0, MAX_QUEUED_NAMED)) {
        const i = await issueOf(issueIdOf(q));
        if (i?.identifier) behindIssues.push(i.identifier);
      }
      lines.push({ r, owner, on, behind, behindIssues });
      logged.push({ run: r.id, agent: owner?.name ?? r.agentId, issue: on?.identifier ?? issueIdOf(r), queuedBehind: behind.length });
    }
    const prefix = await companyPrefix(companyId, issues);
    const base = config.publicUrl || config.paperclipApi;
    const page = (r) => (prefix ? `${base}/${prefix}/agents/${r.agentId}/runs/${r.id}` : `${base}/agents/${r.agentId}/runs/${r.id}`);

    const count = due.length === 1 ? "1 run is" : `${due.length} runs are`;
    const head =
      (startedAt ? `Paperclip restarted at ${hhmm(startedAt)} UTC. ` : "") +
      `${count} still shown running with a process Paperclip lost track of (\`${DETACHED_CODE}\`), ` +
      `${minutes(now() - Math.max(...due.map(since)))} on. Each holds its issue and a run slot of its agent's.`;
    const body = lines.map(({ r, owner, on, behind, behindIssues }) => {
      const why = CANNOT_PROVE.test(String(r.error ?? ""))
        ? " Paperclip can't prove its process stopped, so it never settles it."
        : " Its recorded process is still alive: it may still be working, or the pid now belongs to something else. Paperclip settles it only once that process exits.";
      const queuedText = behind.length
        ? ` ${behind.length} run${behind.length === 1 ? "" : "s"} of ${owner?.name ?? "its agent"}'s ${behind.length === 1 ? "is" : "are"} queued` +
          (behindIssues.length ? ` (${behindIssues.join(", ")}${behind.length > behindIssues.length ? ", …" : ""}).` : ".")
        : "";
      return `- [${owner?.name ?? "An agent"}'s run ${short(r.id)}](${page(r)}) on ${on?.identifier ?? "an issue"}.${why}${queuedText}` +
        (r.error ? ` Paperclip says: "${String(r.error).slice(0, 300)}"` : "");
    });
    const release = config.watchdogReleaseHolds && config.watchdogBoardCancelledHolds
      ? " Once you have cancelled one, the watchdog releases the hold Paperclip puts on its issue after your cancel, and wakes its agent."
      : "";
    const text =
      `${head}\n\n` +
      `${body.join("\n")}\n\n` +
      (config.watchdogCancelDetachedRuns
        ? "Cancel each run on its page once you're sure it isn't working any more: the watchdog cancels a run itself only after a restart of this host it can prove, and couldn't prove one for these (the log says why)."
        : "Cancel each run on its page once you're sure it isn't working any more: the watchdog never cancels a run.") + release;
    const extra = { runs: logged, ...(startedAt ? { paperclipStartedAt: new Date(startedAt).toISOString() } : {}) };
    if (config.dryRun) {
      for (const r of due) dryRunSeen.add(record.detachedRun(r.id));
      log("watchdog: would tell the board about runs still running with a lost process (dry run)", extra);
      return;
    }
    for (const r of due) records.set(record.detachedRun(r.id), { count: 1, at: now(), companyId });
    state.touch();
    stats.detachedRuns = (stats.detachedRuns ?? 0) + due.length;
    log.warn("watchdog: runs still running with a lost process after Paperclip restarted", extra);
    await noteToBoard(companyId, text, { runs: due.map((r) => r.id) });
  }

  // The runs among `due` whose processes provably ended with a restart of this host, cancelled.
  // Returns the ids of the runs it dealt with (cancelled, or told to the board that it couldn't).
  async function cancelProven(companyId, agents, due, startedAt) {
    const done = new Set();
    const boot = hostBoot();
    const proven = [];
    for (const r of due) {
      const run = (await api.request("GET", `/api/heartbeat-runs/${r.id}`).catch(() => null)) ?? r;
      const proof = hostRestartProof({ run, boot, paperclipStartedAt: startedAt });
      if (proof.proven) {
        proven.push({ r: { ...r, ...run }, proof });
        continue;
      }
      if (proof.sameKernel === false && boot?.bootId) {
        const key = record.hostBootMismatch(boot.bootId);
        if (!records.has(key)) {
          records.set(key, { count: 1, at: now(), companyId });
          state.touch();
          log.warn("watchdog: Paperclip didn't restart when this host did, so runs left running aren't cancelled: the helper doesn't share Paperclip's kernel", {
            hostBootId: boot.bootId, previousBootId: boot.previous?.bootId ?? null, previousLastSeenAt: boot.previous?.lastSeenAt ?? null,
            paperclipStartedAt: startedAt ? new Date(startedAt).toISOString() : null,
            hint: "Run the helper on the machine Paperclip runs on, or set WATCHDOG_CANCEL_DETACHED_RUNS=false.",
          });
        }
      }
      log("watchdog: a run left running with a lost process is not cancelled: no proof the host restarted under it", { run: r.id, why: proof.why });
    }
    if (!proven.length) return done;

    const issues = new Map();
    const issueOf = async (id) => {
      if (!id) return null;
      if (!issues.has(id)) issues.set(id, await api.request("GET", `/api/issues/${id}`).catch(() => null));
      return issues.get(id);
    };
    const ok = [];
    for (const { r, proof } of proven) {
      const owner = agents.get(r.agentId) ?? (await agentFor(r.agentId, agents).catch(() => null));
      const on = await issueOf(issueIdOf(r));
      const evidence = { run: r.id, agent: owner?.name ?? r.agentId, issue: on?.identifier ?? issueIdOf(r), ...evidenceOf(proof) };
      const key = record.detachedCancel(r.id);
      if (config.dryRun) {
        dryRunSeen.add(record.detachedRun(r.id));
        log("watchdog: would cancel a run left running from before this host restarted (dry run)", evidence);
        done.add(r.id);
        continue;
      }
      // Recorded before the request: never twice, whatever the answer.
      records.set(key, { count: 1, at: now(), companyId });
      records.set(record.detachedRun(r.id), { count: 1, at: now(), companyId });
      state.touch();
      done.add(r.id);
      try {
        await api.request("POST", `/api/heartbeat-runs/${r.id}/cancel`, {});
      } catch (err) {
        records.set(key, { count: 1, at: now(), companyId, failed: err.message });
        log.warn("watchdog: couldn't cancel a run left running from before this host restarted", { ...evidence, error: err.message });
        await noteToBoard(
          companyId,
          `${evidence.issue ?? "An issue"}: the watchdog couldn't cancel ${owner?.name ?? "an agent"}'s run ${short(r.id)}, left running from before this host restarted ` +
            `(kernel boot ${short(proof.oldBootId)} → ${short(proof.newBootId)}): ${err.message}. Cancel it on its page: ${pageOf(r, await companyPrefix(companyId, issues))}`,
          { run: r.id, issue: evidence.issue },
        );
        continue;
      }
      const entry = { ...evidence, cancelledAt: new Date(now()).toISOString() };
      log("watchdog: cancelled a run left running from before this host restarted", entry);
      stats.detachedCancels = (stats.detachedCancels ?? 0) + 1;
      stats.detachedCancelled = [...(stats.detachedCancelled ?? []), entry].slice(-MAX_CANCELS_KEPT);
      ok.push({ r, owner, on, proof });
    }
    if (!ok.length) return done;
    const prefix = await companyPrefix(companyId, issues);
    const { proof } = ok[0];
    const release = config.watchdogReleaseHolds && config.watchdogBoardCancelledHolds
      ? "The watchdog releases the hold Paperclip puts on each issue after a cancel, and wakes its agent to check the branch."
      : "Paperclip holds each issue after a cancel: release it with `pch release ISSUE --apply` once you've looked.";
    const text =
      `This host restarted (kernel boot ${short(proof.oldBootId)} → ${short(proof.newBootId)}), and Paperclip with it at ${hhmm(ts(proof.paperclipStartedAt))} UTC. ` +
      `The watchdog cancelled ${ok.length === 1 ? "1 run" : `${ok.length} runs`} left running from before the restart: ` +
      `${ok.length === 1 ? "its processes" : "their processes"} ended with the old boot.\n\n` +
      ok.map(({ r, owner, on, proof: p }) =>
        `- [${owner?.name ?? "An agent"}'s run ${short(r.id)}](${pageOf(r, prefix)}) on ${on?.identifier ?? "an issue"}: ` +
          `its controlling Paperclip process started ${day(ts(p.controllerStartedAt))} UTC, and the old boot was last seen ${day(ts(p.oldBootLastSeenAt))} UTC.`).join("\n") +
      `\n\n${release} To keep an agent stopped, pause it.`;
    await noteToBoard(companyId, text, { runs: ok.map(({ r }) => r.id), cancelled: true });
    return done;
  }

  const evidenceOf = (p) => ({
    oldBootId: p.oldBootId, newBootId: p.newBootId, oldBootLastSeenAt: p.oldBootLastSeenAt, controllerStartedAt: p.controllerStartedAt,
    paperclipStartedAt: p.paperclipStartedAt, controllerBootId: p.controllerBootId,
  });
  const pageOf = (r, prefix = null) => {
    const base = config.publicUrl || config.paperclipApi;
    return prefix ? `${base}/${prefix}/agents/${r.agentId}/runs/${r.id}` : `${base}/agents/${r.agentId}/runs/${r.id}`;
  };

  return { check };
}
