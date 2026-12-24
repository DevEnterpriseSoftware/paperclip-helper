// Relay: pull requests the merge queue drops for something other than a conflict
// with their base branch.
//
// GitHub's merge queue tests each queued PR on a temporary branch
// (`gh-readonly-queue/<base>/pr-<n>-<sha>`, workflow runs with event
// `merge_group`) and removes the PR when that goes wrong: `pull_request.dequeued`,
// sent by github-merge-queue[bot], with a `reason` such as CI_FAILURE, CI_TIMEOUT
// or MERGE_CONFLICT. This decides:
//
//   * CI_FAILURE with a failed merge-group job: the PR is at fault, so it is sent
//     back like a conflict, with the run, the failed jobs and the first failure
//     annotation;
//   * CI_FAILURE where every job passed and only the run's second gate is red
//     (CI_SECOND_GATES, second-gate.mjs: a second workflow's commit status): the PR is at
//     fault too, sent back with the status's description and link, and the second run's
//     failed jobs. The same when the gate turned red while the first run was still going:
//     GitHub drops the PR at once, and cancels the rest of that run after it;
//   * CI_FAILURE whose failed jobs all failed setting up their runner, before
//     checkout ("Set up runner": a self-hosted runner's job-started hook, say): none
//     of the PR's code ran, so the board is told and the PR isn't sent back or
//     queued again (it would fail the same way on that runner);
//   * CI_FAILURE with only a cancelled job (a runner restarted), or CI_TIMEOUT (the
//     queue's status-check timeout ran out while the runs waited for a runner): the
//     PR isn't at fault. The board is told, without waking the implementer, and with
//     RELAY_REQUEUE_ON_INFRA_DROP the relay queues it again, once per head commit,
//     only if a person queued it;
//   * MERGE_CONFLICT: a conflict with the base branch is the conflict sweep's
//     (conflicts.mjs); a conflict only with a PR ahead in the queue is told to the
//     board;
//   * any other reason (removed by hand, branch protections, the queue cleared): left
//     alone. Without a reason (an older GitHub Enterprise Server), the runs decide.
//
// CI_FAILURE that nothing explains while a run of the group is still open is looked at again
// a few times over the next two minutes (GitHub's API can be behind its queue) before the
// board is told it is unexplained. What GitHub cancelled since the drop, and what failed for
// that, explains nothing.
//
// Once per merge-group commit. Needs a GitHub token with "Actions: Read" (and
// "Checks: Read" for the annotation, "Commit statuses: Read" for a second gate).

import { CLOSED_STATUSES, prLabel, RELAYED_SIGNATURE, signed, ts } from "./util.mjs";
import { findIdentifiers } from "./identifiers.mjs";
import { noteToBoard } from "./board-note.mjs";
import { blockedNote } from "./decisions.mjs";
import { failedJobs, setupFailureRunner } from "./ci-runs.mjs";
import { createSecondGate, gateReason, STATUS_PERMISSION } from "./second-gate.mjs";

export const QUEUE_BOT = "github-merge-queue[bot]";
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
const CANCELLED = new Set(["cancelled"]);
const RUN_PAGE = 100;
// The further looks at a drop nothing explains yet, each this long after the one before.
const LOOK_AGAIN_MS = [15_000, 30_000, 60_000];

// The merge group's branch for one PR into one base.
const queueBranchPrefix = (base, number) => `gh-readonly-queue/${base}/pr-${number}-`;

// The runs of the PR's latest merge group: every workflow run on the newest
// merge-group commit for that PR. [] when there are none.
export function latestGroupRuns(runs, base, number) {
  const prefix = queueBranchPrefix(base, number);
  const mine = (Array.isArray(runs) ? runs : []).filter((r) => String(r.head_branch ?? "").startsWith(prefix));
  if (!mine.length) return [];
  const newest = mine.reduce((a, b) => (Date.parse(b.created_at) > Date.parse(a.created_at) ? b : a));
  return mine.filter((r) => r.head_sha === newest.head_sha);
}

// What dropped the PR, from its latest merge group's runs and their jobs:
// { kind: "failed", run, jobs, gate? } | { kind: "runner", run, jobs, runner } | { kind: "cancelled", run, jobs } | { kind: "timeout", runs }.
// A run whose second gate was read has it as `gate`, with the second run's failed jobs. A red
// one that was published explains the drop when no job of the group failed before it, and
// before a cancelled run does; one that is red only because nothing was published, after.
export function classifyDrop(groupRuns) {
  const redGate = (missing) => {
    const run = groupRuns.find((r) => r.gate?.state === "failure" && Boolean(r.gate.missing) === missing);
    return run ? { kind: "failed", run, jobs: run.gate.jobs ?? [], gate: run.gate } : null;
  };
  const failedIn = (run) => (run.jobs ?? []).filter((j) => FAILED.has(j.conclusion));
  const failedWhole = (run) => FAILED.has(run.conclusion) && !(run.jobs ?? []).length; // its jobs couldn't be read
  const published = redGate(false);
  if (published && !groupRuns.some((run) => failedWhole(run) || failedIn(run).some((j) => ts(j.completed_at) <= published.gate.at))) return published;
  for (const run of groupRuns) {
    const failed = failedIn(run);
    const runner = failed.length ? setupFailureRunner(run.jobs) : null;
    if (runner) return { kind: "runner", run, jobs: failed, runner };
    if (failed.length || failedWhole(run)) return { kind: "failed", run, jobs: failed };
  }
  for (const run of groupRuns) {
    const cancelled = (run.jobs ?? []).filter((j) => CANCELLED.has(j.conclusion));
    if (cancelled.length || CANCELLED.has(run.conclusion)) return { kind: "cancelled", run, jobs: cancelled };
  }
  return redGate(true) ?? { kind: "timeout", runs: groupRuns };
}

// A run read again after the drop, without what the drop did to it: GitHub cancels what is
// left of the group, and a job that sums the others up then fails. No job was cancelled when
// it was first looked at (that would have explained the drop), so any that is now was
// cancelled since.
export function beforeCancel(run) {
  const cancelled = (run.jobs ?? []).filter((j) => CANCELLED.has(j.conclusion));
  if (!cancelled.length && !CANCELLED.has(run.conclusion)) return run;
  const at = Math.min(...cancelled.map((j) => ts(j.completed_at)));
  return { ...run, conclusion: null, jobs: (run.jobs ?? []).filter((j) => !CANCELLED.has(j.conclusion) && !(FAILED.has(j.conclusion) && ts(j.completed_at) >= at)) };
}

// Is anything of the run still to come: the run itself, or its second gate?
const stillOpen = (run) => run.status !== "completed" || run.gate?.state === "pending";

// Where to look at what dropped the PR: the second run for a red gate, else the run.
const linkOf = (drop, pr) => drop.gate?.url ?? drop.run?.html_url ?? pr.html_url;

function failureBrief(pr, { run, jobs, gate }, annotation) {
  const base = pr.base?.ref ?? "the base branch";
  const lines = [
    `Changes requested on ${prLabel(pr)}: a merge-queue check failed`,
    "",
    `The merge queue tested ${prLabel(pr)} combined with \`${base}\` and the PRs ahead of it, and removed it because a check failed: ${gate?.url ?? run.html_url ?? `run ${run.id}`}`,
  ];
  if (gate) {
    const first = `${run.name ?? "the first"} run ${run.id}`;
    const said = gateReason(gate) ? `: ${gateReason(gate)}` : "";
    lines.push(
      "",
      run.conclusion === "success"
        ? `Every job of ${first} passed, but its second gate, \`${gate.context}\`, failed${said}.`
        : `The second gate of ${first}, \`${gate.context}\`, failed while that run was still going${said}. GitHub removed the PR then, so that run has no verdict of its own.`,
    );
  }
  if (jobs.length) lines.push("", `Failed: ${jobs.map((j) => `\`${j.name}\``).join(", ")}.`);
  if (annotation) lines.push("", "First failure:", "", ...String(annotation).split("\n").slice(0, 20).map((l) => `> ${l}`));
  lines.push(
    "",
    `The PR's own CI may have passed: the queue runs on the combined change. Reproduce it against the latest \`origin/${base}\`, fix it on the same branch and push. Don't open a new pull request. Once it's fixed, the PR goes back to the queue.`,
  );
  return signed(lines.join("\n"));
}

function infraNote(pr, drop, requeued = false) {
  if (drop.kind === "runner") {
    return (
      `${prLabel(pr)} was dropped from the merge queue because its merge-group jobs failed setting up runner \`${drop.runner}\` ("Set up runner"), ` +
      `before checkout: none of the PR's code ran. Fix the runner, then queue it again.${drop.run.html_url ? `\n\n${drop.run.html_url}` : ""}\n\n${pr.html_url}`
    );
  }
  const cause =
    drop.kind === "cancelled"
      ? `a cancelled run${drop.jobs.length ? ` (${drop.jobs.map((j) => `\`${j.name}\``).join(", ")} cancelled)` : ""}, which is usually a runner restarting`
      : "the queue's status-check timeout: its merge-group checks didn't all report in time (a busy or single runner)";
  const link = drop.kind === "cancelled" ? drop.run.html_url : drop.runs[0]?.html_url;
  return (
    `${prLabel(pr)} was dropped from the merge queue by ${cause}, not by the PR. ${requeued ? "The relay has queued it again." : "Queue it again."}` +
    `${link ? `\n\n${link}` : ""}\n\n${pr.html_url}`
  );
}

const CLOSED = CLOSED_STATUSES;
// Merge-group runs are listed from this far back: a queue's timeout is an hour by default.
const RUN_LOOKBACK_MS = 12 * 60 * 60_000;
const RUN_PAGES = 5;

// What GitHub's reason says: "failure", "timeout", "conflict", "other", or null with no reason.
export function dropReason(reason) {
  if (!reason) return null;
  if (/fail/i.test(reason)) return "failure";
  if (/time[_\s-]*out/i.test(reason)) return "timeout";
  if (/conflict/i.test(reason)) return "conflict";
  return "other";
}

export function createMergeQueueHandler({ ctx, state, github, decisions, sweepConflicts, sleep }) {
  const { config, log, api } = ctx;
  const records = state.queue;
  const secondGate = createSecondGate({ gates: config.secondGates, github, log, now: () => ctx.now(), source: "relay" });
  const stats = { dropped: 0, sentBack: 0, noted: 0, requeued: 0, lastError: null };

  // The wait before a further look, cut short when the Helper stops.
  let stopping = false;
  const wakers = new Set();
  const wait = sleep ?? ((ms) => new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      wakers.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    wakers.add(done);
  }));
  function stop() {
    stopping = true;
    for (const done of [...wakers]) done();
  }

  // Who queued the PR last, from pull_request.enqueued (kept in the state file).
  function enqueued(repo, payload) {
    records.set(`enqueued:${repo}#${payload.pull_request?.number}`, { login: payload.sender?.login ?? null, at: ctx.now() });
    state.touch();
  }

  // The PR's latest merge group's runs, with their jobs, from the runs of the last
  // few hours (several pages: the list holds every PR's merge-group runs).
  async function groupRuns(repo, base, number) {
    const since = new Date(ctx.now() - RUN_LOOKBACK_MS).toISOString().replace(/\.\d+Z$/, "Z");
    const all = [];
    for (let page = 1; page <= RUN_PAGES; page += 1) {
      const q = new URLSearchParams({ event: "merge_group", created: `>=${since}`, per_page: String(RUN_PAGE), page: String(page) });
      const data = await github.request("GET", `/repos/${repo}/actions/runs?${q}`);
      const rows = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
      all.push(...rows);
      if (rows.length < RUN_PAGE) break;
    }
    const runs = latestGroupRuns(all, base, number);
    for (const run of runs) await readJobsAndGate(repo, run, runs);
    return runs;
  }

  // The run's jobs, and its second gate, whatever the run itself is doing: a red gate makes
  // GitHub drop the PR at once. (Only a green run's gate can be red for want of a status.)
  async function readJobsAndGate(repo, run, group) {
    run.jobs = await github.workflowJobs(repo, run.id).catch(() => []);
    if (!secondGate.has(repo, run)) return;
    // A run a newer one replaced says nothing: the newer one is in the group too.
    if (group.some((r) => r.event === run.event && Number(r.id) > Number(run.id) && secondGate.has(repo, r))) return;
    const { gate, replaced } = secondGate.due(repo, run) ? await secondGate.resolve(repo, run) : { gate: await secondGate.published(repo, run) };
    if (replaced != null || !gate) return;
    run.gate = gate;
    if (gate.state === "failure" && gate.runId) gate.jobs = failedJobs(await github.workflowJobs(repo, gate.runId).catch(() => []));
  }

  // The same runs read again, without what the drop did to them (beforeCancel). By id: a PR
  // queued again meanwhile has a newer merge group. A run GitHub doesn't answer for stays as it was.
  async function readAgain(repo, runs) {
    const out = [];
    for (const before of runs) {
      const run = await github.workflowRun(repo, before.id).catch(() => null);
      if (run) await readJobsAndGate(repo, run, runs);
      out.push(run ? beforeCancel(run) : before);
    }
    return out;
  }

  // The first failure annotation of a failed job, if GitHub shows it ("Checks: Read").
  async function firstAnnotation(repo, jobs) {
    for (const job of jobs) {
      const notes = await github.request("GET", `/repos/${repo}/check-runs/${job.id}/annotations?per_page=50`).catch(() => null);
      const failure = (Array.isArray(notes) ? notes : []).find((a) => a.annotation_level === "failure");
      if (failure?.message) return failure.message;
    }
    return null;
  }

  // Queues the PR again (GraphQL enqueuePullRequest): only if a person queued it,
  // once per head commit.
  async function requeue(repo, pr) {
    const who = records.get(`enqueued:${repo}#${pr.number}`)?.login;
    if (!who || /\[bot\]$/i.test(who)) return { requeued: false, reason: who ? "queued by a bot" : "not seen being queued by a person" };
    const key = `requeue:${repo}#${pr.number}:${pr.head?.sha}`;
    if (records.has(key)) return { requeued: false, reason: "already queued again once for this commit" };
    records.set(key, { at: ctx.now() });
    state.touch();
    try {
      await github.graphql("mutation($id: ID!) { enqueuePullRequest(input: { pullRequestId: $id }) { mergeQueueEntry { id } } }", { id: pr.node_id });
    } catch (err) {
      log.warn("relay: couldn't queue the PR again (the token must be allowed to merge)", { repo, pr: pr.number, error: err.message });
      return { requeued: false, reason: err.message };
    }
    stats.requeued += 1;
    return { requeued: true };
  }

  // A note for the board that wakes nobody: on the issue only while no agent is
  // assigned (it waits on a person), else on the PR and in the board notes
  // (board-note.mjs), since a board comment wakes the issue's agent.
  async function tellBoard(repo, pr, issue, text) {
    if (!issue.assigneeAgentId) return decisions.addComment(issue.identifier ?? issue.id, text);
    if (config.dryRun) return { identifier: issue.identifier, action: "note (dry run)" };
    await github
      .helperComment(repo, pr.number, text)
      .catch((err) => log.warn("relay: could not comment on the PR", { repo, pr: pr.number, error: err.message }));
    await noteToBoard({ api, config, log }, issue.companyId, `${issue.identifier}: ${text}`, { source: "relay", signature: RELAYED_SIGNATURE });
    return { identifier: issue.identifier, action: "note on the PR" };
  }

  // A failed check on a PR no single issue owns: sent back to no issue, and the board is told.
  async function unowned(key, out, pr, drop, companyId, reason) {
    const result = { ...out, action: config.dryRun ? "board note (dry run)" : "board note", reason: `no single issue owns it: ${reason}` };
    if (config.dryRun) return result;
    records.set(key, { at: ctx.now(), kind: drop.kind, issue: null });
    state.touch();
    const text = `${prLabel(pr)} was dropped from the merge queue for a failed check, but it wasn't sent back: no single Paperclip issue owns it (${reason}). Send it back to the right issue yourself (\`pch changes <issue> "…"\`).\n\n${linkOf(drop, pr)}`;
    if (companyId) await noteToBoard({ api, config, log }, companyId, text, { source: "relay", signature: RELAYED_SIGNATURE, pr: pr.number });
    else log.warn("relay: a note for the board", { text, pr: pr.number });
    return result;
  }

  // A failed check on a PR whose issue has an open blocker: Paperclip won't move the issue
  // to in progress, so nothing goes to it, and the board is told once.
  async function heldByBlockers(key, out, pr, drop, issue, result) {
    const held = { ...out, identifier: result.identifier, action: config.dryRun ? "board note (dry run)" : "board note", reason: `blocked by ${result.blockers?.join(", ") || "an unresolved blocker"}` };
    if (config.dryRun) return held;
    records.set(key, { at: ctx.now(), kind: drop.kind, issue: result.identifier });
    state.touch();
    const text = `${prLabel(pr)} was dropped from the merge queue for a failed check, but ${result.identifier} can't be sent back to its agent: ${blockedNote(result)} Send it back once nothing blocks it (\`pch changes ${result.identifier} "…"\`).\n\n${linkOf(drop, pr)}`;
    await noteToBoard({ api, config, log }, issue.companyId, text, { source: "relay", signature: RELAYED_SIGNATURE, pr: pr.number });
    return held;
  }

  async function handle(repo, payload) {
    const number = payload.pull_request?.number;
    const why = dropReason(payload.reason);
    if (why === "other") return { ignored: `removed from the merge queue: ${payload.reason}` };
    const pr = await github.pull(repo, number);
    if (pr?.merged || pr?.state !== "open") return { ignored: `${prLabel(payload.pull_request)} is ${pr?.merged ? "merged" : pr?.state}` };
    const conflictsWithBase = pr.mergeable === false || pr.mergeable_state === "dirty";
    if (conflictsWithBase) {
      // The conflict sweep sends it back, as for any conflicting PR.
      sweepConflicts?.(repo, pr.base?.ref);
      return { pr: number, drop: "conflict" };
    }
    const identifiers = findIdentifiers(pr, ctx.prefixes());
    if (!identifiers.length) return { ignored: `${prLabel(pr)} names no Paperclip issue` };

    const droppedAt = ctx.now();
    let runs = why === "conflict" ? [] : await groupRuns(repo, pr.base?.ref, number);
    let drop = why === "conflict" ? { kind: "queue-conflict" } : why === "timeout" ? { kind: "timeout", runs } : classifyDrop(runs);
    // Nothing explains it yet, and a run of the group is still open: looked at again shortly.
    for (const ms of LOOK_AGAIN_MS) {
      if (why !== "failure" || drop.kind !== "timeout" || stopping || !runs.some(stillOpen)) break;
      log("relay: nothing explains a merge-queue drop yet and a run of its merge group is still open; looking again shortly", { repo, pr: number, inSec: ms / 1000 });
      await wait(ms);
      const fresh = await github.pull(repo, number).catch(() => null);
      if (fresh && (fresh.merged || fresh.state !== "open")) return { ignored: `${prLabel(pr)} is ${fresh.merged ? "merged" : fresh.state}` };
      if ((records.get(`enqueued:${repo}#${number}`)?.at ?? 0) > droppedAt) return { ignored: `${prLabel(pr)} was queued again` };
      runs = await readAgain(repo, runs);
      drop = classifyDrop(runs);
    }
    // Asked to say what failed, but no failed or cancelled job to show for it: say so rather than guess.
    if (why === "failure" && drop.kind === "timeout") drop.kind = "unexplained";
    if (why === null && !runs.length) return { ignored: `no reason given and no merge-group run found for ${prLabel(pr)}` };
    const key = `drop:${repo}#${number}:${runs[0]?.head_sha ?? pr.head?.sha}:${drop.kind}`;
    if (records.has(key)) return { pr: number, drop: drop.kind, action: "skip", reason: "already handled for this merge group" };
    const out = { pr: number, drop: drop.kind, reason: payload.reason ?? null };

    // A failed check sends the PR back, so only to the issue that owns it (decisions.resolveOwner).
    const target = drop.kind === "failed" ? await decisions.resolveOwner(pr, identifiers) : await decisions.resolveTarget(pr, identifiers, { own: true });
    if (!target) return { ...out, action: "skip", reason: `no Paperclip issue found for ${identifiers.join(", ")}` };
    if (!target.issue) return unowned(key, out, pr, drop, target.companyId, target.reason);
    const issue = target.issue;
    if (!target.waiting && CLOSED.has(issue.status)) return { ...out, action: "skip", reason: `${issue.identifier} is ${issue.status}` };
    stats.dropped += 1;
    const record = (result) => {
      if (config.dryRun) return;
      records.set(key, { at: ctx.now(), kind: drop.kind, issue: result.identifier });
      state.touch();
    };

    if (drop.kind === "failed") {
      const annotation = await firstAnnotation(repo, drop.jobs);
      const result = await decisions.decide({ pr, identifiers, kind: "changes", comment: failureBrief(pr, drop, annotation), target, automatic: true });
      if (result.code === "not-owner") return unowned(key, out, pr, drop, target.companyId, result.reason);
      if (result.code === "blocked") return heldByBlockers(key, out, pr, drop, issue, result);
      record(result);
      if (config.dryRun) return { ...out, ...result };
      stats.sentBack += 1;
      if (config.conflictPrComment) {
        const how = result.action === "changes" ? `${result.identifier} was returned to its agent with changes requested` : `a comment on ${result.identifier} asked its agent to fix it`;
        await github
          .helperComment(repo, number, `**Sent back: a merge-queue check failed.** ${how}. ${drop.gate?.url ?? drop.run.html_url ?? ""}`.trim())
          .catch((err) => log.warn("relay: could not comment on the PR", { repo, pr: number, error: err.message }));
      }
      return { ...out, identifier: result.identifier, action: result.action };
    }

    // Not the PR's fault, or nothing to show: tell the board, and optionally queue it again.
    // A runner that fails every job's set-up would fail the queued PR again: not queued again.
    const infra = drop.kind === "cancelled" || drop.kind === "timeout";
    const again = infra && config.relayRequeueOnInfraDrop && !config.dryRun ? await requeue(repo, pr) : null;
    const note =
      drop.kind === "queue-conflict"
        ? `${prLabel(pr)} was dropped from the merge queue for a conflict with a PR ahead of it, not with \`${pr.base?.ref}\`. Queue it again once that PR has merged${sweepConflicts ? "; if it then conflicts, it is sent back to its agent" : ""}.\n\n${pr.html_url}`
        : drop.kind === "unexplained"
          ? `${prLabel(pr)} was dropped from the merge queue for a failed check (${payload.reason}), but no failed or cancelled merge-group job was found for it.${runs.some((r) => r.gate?.state === "unread") ? ` Its second gate couldn't be read: the GitHub token needs "${STATUS_PERMISSION}".` : ""} Look at the PR's checks, then queue it again or send it back.\n\n${pr.html_url}`
          : infraNote(pr, drop, again?.requeued);
    const result = await tellBoard(repo, pr, issue, note);
    record(result);
    if (!config.dryRun) stats.noted += 1;
    return { ...out, identifier: result.identifier, action: result.action, ...(again ? { requeued: again.requeued } : {}) };
  }

  return { handle, enqueued, stats, stop };
}
