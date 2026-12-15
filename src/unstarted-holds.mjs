// Watchdog 22: execution holds left by runs that never started.
//
// Paperclip's dispatch gates cancel a queued run, or a scheduled retry, before it is
// claimed when the issue has moved on: its assignee changed a second earlier
// (issue_assignee_changed: a wake from an answered card, say), or a scheduled
// disposition repair is no longer needed (issue_disposition_repair_superseded). Up to
// 2026.1023.0 Paperclip holds the issue for reconciliation behind such a run
// (executionBlocker, cause legacy_execution_requires_reconciliation) as if it had
// run: "Recovery needed. Execution was cancelled; its source was not recorded." Its
// automatic recovery settles the hold without replay, the UI offers only "Inspect
// run", and every comment and status change after that is saved behind it ("no
// verified stop record") for good. When the held run is the current assignee's, that
// agent never gets another run on the issue to supersede it. Paperclip's own fix
// (paperclipai/paperclip#18838) covers refused queued runs, not suppressed retries.
//
// The hold scan (paused-holds.mjs, once per stall window) hands every other
// reconciliation hold here. For one whose run never started (release.mjs
// neverStarted: a dispatch gate's code, and no start, process, session, controller,
// stage, usage, lease or execution event), with WATCHDOG_RELEASE_HOLDS on, once the
// run ended a stall window ago and the assignee (the run's own agent) is available,
// the watchdog records the board's reconciliation with the outcome "not performed"
// and delivers the saved messages once, as `pch release --apply` does. If there were
// none, Paperclip starts its own continuation for the hold's owner; if no run of the
// assignee has started 45 seconds later, one comment tells it to continue. The board
// is told what was done. Once per held run.
//
// A run Paperclip claimed and a reassignment cancelled while it was still preparing,
// before it reached its adapter (issue_reassigned), counts as never started.
//
// A held review (the run is its reviewer's, and the reviewer has
// the issue) is released by a route release.mjs heldReviewRoute describes: kept as it
// was when Paperclip has parked it in blocked (or todo); started again at the same
// first stage, with the same reviewer and implementer, when it is still in review and
// nothing in it is lost. An issue that belongs to another agent (given on after the
// run, or the held reviewer's review ended) is handed on (release.mjs handOnRoute): the
// held run's agent gets it a moment if needed and is asked to reassign it, and if it
// hasn't HAND_ON_CHECK_MS later and nothing of its runs there, the watchdog does. It
// never releases a hold on any other pending review (Paperclip's release would refuse
// or end it), while another run on the issue is active, or while other issues block
// it: the board is told once why, and what lifts it.
//
// An agent waiting on CI under watchdog 11's backstop is the common case: the backstop
// arriving a moment after the agent's run ended makes the disposition repair Paperclip
// scheduled unnecessary, and Paperclip holds the issue behind the suppressed repair.
// Such a run did nothing, so the hold is released while the CI run goes (`ciHold`, from
// the watchdog: ci-runs.mjs heldWait), the issue put back in progress with the backstop
// before any wake starts (release.mjs heldBackstop): Paperclip's continuation wakes the
// agent once, and that run ends with the wait in place, so no repair follows it. The
// backstop then reports the run as usual. A hold kept for the hours a CI run can take
// (1.17.0 to 1.21.0) saved every message to the agent behind it and showed the issue as
// needing recovery, and the board released it by hand. WATCHDOG_KEEP_HOLDS_FOR_CI keeps
// it, with one log line saying so, as before. Once the run has finished, its report is
// posted behind the hold and the release delivers it: one wake, with the result.
//
// Every release asks the loop breaker first (wake-guard.mjs, `wakeGuard`): an issue the
// watchdog has woken twice in half an hour with nothing moving on it is left alone.
//
// A disposition repair Paperclip suppressed itself (release.mjs suppressedRepair): the
// issue already had a durable path, so the repair was cancelled before it started, or a
// few seconds after its claim ("Disposition repair suppressed: durable_wait"), with no
// usage. Paperclip settles its own recovery action for the run, so nothing is active, but
// the hold still names that action and nothing clears it; the board's Retry only says it
// is waiting for the run to be verified as stopped. Such a run did nothing either, so the
// watchdog releases it the same way, recording "not performed" with the run's times, the
// suppression and the absence of usage as evidence. Only the plain release: the run must
// be the assignee's, with no other run queued or going and no review pending, and the
// hold must have stood SUPPRESSED_REPAIR_SETTLE_MS. Anything else is told to the board.
// Once per held run, so a new hold behind another run is still seen.
//
// A hold from a run that did execute (it started, or recorded usage) is the board's:
// it is reported once, an hour after the run ended, unless it is one 7 releases by
// itself (no process record and no usage, WATCHDOG_RELEASE_HOLDS on, nothing in the way).

import { asleep, ts, WATCHDOG_SIGNATURE } from "./util.mjs";
import { noteToBoard } from "./board-note.mjs";
import {
  actsAsUser, boardCancelled, escalationText, ranMinutes, claimedOnly, handOnRoute, handOnText, heldBackstop, heldReviewRoute, neverStarted, ranWork, releaseHandedOn, releaseHeldReview, releaseHold, releaseProblems,
  releaseRebuiltReview, reviewPending, unprovable, UPSTREAM_RELEASED_CODES, suppressedRepair, suppressionOf, ranText, SUPPRESSED_REPAIR_SETTLE_MS,
} from "./release.mjs";
import { activeOn } from "./util.mjs";
import { describeWakes, waitingWakes } from "./paused-holds.mjs";

const EXECUTED_REPORT_AFTER_MS = 60 * 60_000;
// Two of Paperclip's delivery sweeps (EXECUTION_RECONCILIATION_INTERVAL_MS, 15 s) and some.
const FOLLOW_UP_AFTER_MS = 45_000;
const DAY_MS = 24 * 60 * 60_000;
const FOLLOW_UP = "unstarted-follow-up:";
const HAND_ON = "unstarted-hand-on:";
// How long the held run's agent has to hand the issue on before the board's watchdog
// does it for them (only once nothing of theirs runs on the issue).
export const HAND_ON_CHECK_MS = 15 * 60_000;
const short = (id) => String(id ?? "?").slice(0, 8);

// "Alice's run 1a2b3c4d, which Paperclip cancelled before it started (issue_assignee_changed)"
// With `suppressed` (a disposition repair Paperclip suppressed): its reason and how long it ran.
export function unstartedHoldWhy({ ownerName, runId, errorCode, claimed = false, suppressed = null, boardCancel = null }) {
  if (boardCancel) {
    return (
      `Paperclip holds every wake on this issue behind ${ownerName ?? "an agent"}'s run ${short(runId)}, which the board cancelled` +
      `${boardCancel.ran ? ` after it ${boardCancel.ran}` : ""}, and never releases that hold by itself (legacy_execution_requires_reconciliation)`
    );
  }
  if (suppressed) {
    return (
      `Paperclip holds every wake on this issue behind ${ownerName ?? "an agent"}'s run ${short(runId)}, a disposition repair it suppressed itself ` +
      `("${suppressed.error}"; it ${suppressed.ran}, with no usage), and never releases that hold by itself (legacy_execution_requires_reconciliation)`
    );
  }
  const cancelled = claimed
    ? `was cancelled while it was still preparing, before it reached its adapter (${errorCode})`
    : `its dispatch cancelled before it started (${errorCode})`;
  return (
    `Paperclip holds every wake on this issue behind ${ownerName ?? "an agent"}'s run ${short(runId)}, which ${cancelled}, ` +
    "and never releases that hold by itself (legacy_execution_requires_reconciliation)"
  );
}

// What lifts it when the watchdog won't: for the board's note and `pch why`.
export function unstartedHoldRemedy({ problems, errorCode, identifier, ownerName = null, returnName = null, claimed = false, suppressed = null }) {
  const review = problems.some((p) => /review stage is pending/.test(p));
  // `suppressed`: a suppressed repair, or a run the board cancelled (only the plain release).
  if (suppressed) {
    // Only the plain release: anything in its way is yours to sort out, or to release by hand.
    if (review) return `The watchdog leaves a held review to you: \`pch release ${identifier}\` shows what a release would do to it.`;
    if (problems.some((p) => /another agent's than the assignee's/.test(p))) {
      return `Paperclip accepts the release only while ${ownerName ?? "the run's agent"} has the issue: give it back to them and the watchdog releases it on its next scan, or see \`pch release ${identifier}\`.`;
    }
    return `Once that is out of the way the watchdog releases it on its next scan; \`pch release ${identifier}\` shows the hold.`;
  }
  const upstream = claimed
    ? "Paperclip's own fix (paperclipai/paperclip#18838) doesn't cover a run cancelled after it was claimed."
    : UPSTREAM_RELEASED_CODES.has(errorCode)
      ? "A Paperclip with paperclipai/paperclip#18838 releases this hold by itself"
      : "Paperclip's own fix (paperclipai/paperclip#18838) doesn't cover a run with this code.";
  if (review) {
    const kept = upstream.endsWith("itself") ? `${upstream} and leaves the review as it is.` : upstream;
    return (
      `${kept} Short of that, the only release Paperclip offers moves the issue to todo and ends its review: if you accept ` +
      `that, move it to todo yourself${ownerName ? `, still assigned to ${ownerName}` : ""}, and on its next scan the watchdog releases the hold` +
      `${ownerName ? ` and asks ${ownerName}` : ""} to give the issue back to ${returnName ?? "its implementer"}, rather than handing ${ownerName ?? "the reviewer"} the saved messages.`
    );
  }
  if (problems.some((p) => /another run on the issue is active/.test(p))) {
    return (
      "Don't reassign the issue while that run is queued or starting: the reassignment cancels it, and Paperclip holds the issue behind that run too. " +
      `Once it has run, the watchdog releases the hold on its next scan; \`pch release ${identifier}\` shows the hold.`
    );
  }
  return `Once that is out of the way the watchdog releases it on its next scan; \`pch release ${identifier}\` shows the hold.`;
}

// From the watchdog: its records, `record` keys, `agentFor` and `nudge`; `ciHold(facts, rule,
// agents)` (null, { keep }, or { finished, wait, reported }) and the loop breaker `wakeGuard`.
const NO_GUARD = { allow: async () => true, woke: async () => {}, reset: () => {} };
export function createUnstartedHoldCheck({ ctx, records, state, stats, dryRunSeen, record, agentFor, nudge, ciHold = async () => null, wakeGuard = NO_GUARD }) {
  const { api, config, log } = ctx;
  const now = () => ctx.now();
  const stallMs = config.watchdogStallSec * 1000;

  // Told once per hold and reason; a dry run only logs, once.
  const tell = async (key, reason, companyId, text, extra) => {
    const prior = records.get(key);
    if (prior?.told === reason || dryRunSeen.has(`${key}:${reason}`)) return;
    if (config.dryRun) dryRunSeen.add(`${key}:${reason}`);
    else {
      records.set(key, { count: 1, at: now(), told: reason });
      state.touch();
    }
    await noteToBoard(ctx, companyId, text, extra);
  };

  // A hold from a run that executed: the board's, told once.
  async function reportExecuted(facts, companyId, agents) {
    const { issue, hold, run } = facts;
    const endedAt = ts(run?.finishedAt);
    if (!endedAt || now() - endedAt < EXECUTED_REPORT_AFTER_MS) return;
    // 7 releases one Paperclip can never check by itself, when nothing is in the way.
    if (config.watchdogReleaseHolds && unprovable(facts) && !ranWork(run) && !releaseProblems(facts).length) return;
    const who = issue.identifier ?? issue.id;
    const owner = facts.agent ?? (hold.agentId ? await agentFor(hold.agentId, agents).catch(() => null) : null);
    const ranMin = ts(run.startedAt) ? Math.max(1, Math.round((endedAt - ts(run.startedAt)) / 60_000)) : null;
    await tell(
      record.executedHold(issue, hold.runId),
      "executed",
      companyId,
      `${who}: Paperclip holds execution on this issue behind ${owner?.name ?? "an agent"}'s run ${short(hold.runId)}, ` +
        `which ${ranMin ? `ran for ${ranMin} min and ` : ""}ended ${run.status}${run.errorCode ? ` (${run.errorCode})` : ""} ` +
        "without a record of what it did. That is for a person to judge, so the watchdog leaves it: inspect the run and the branch, then " +
        `\`pch release ${who} --apply\` (with \`--outcome completed\` or \`--outcome not_performed\` once you know).`,
      { issue: who, sourceRun: hold.runId, sourceRunStatus: run.status, errorCode: run.errorCode ?? null },
    );
  }

  // Called by the hold scan for a reconciliation hold that isn't a pause's (18's).
  async function check(facts, companyId, agents) {
    const { issue, hold, run } = facts;
    if (!hold?.runId || !run) return;
    // A run that never started has its own routes (reviews, hand-ons); a suppressed
    // repair that got a few seconds in is released only the plain way.
    const unstarted = neverStarted(facts);
    const suppressed = !unstarted && suppressedRepair(facts) ? { error: suppressionOf(run), ran: ranText(run) } : null;
    // A run the board cancelled from its page: stopping it was already the board's decision,
    // and the reconciliation Paperclip holds the issue for asks the same person the same
    // question, so the hold is released and the agent woken to check its branch.
    const boardCancel = !unstarted && !suppressed && config.watchdogReleaseHolds && config.watchdogBoardCancelledHolds && boardCancelled(facts)
      ? { ran: ranMinutes(run) }
      : null;
    if (!unstarted && !suppressed && !boardCancel) return reportExecuted(facts, companyId, agents);
    // Only the plain release for these two: no review or hand-on routes.
    const plainOnly = Boolean(suppressed || boardCancel);

    const who = issue.identifier ?? issue.id;
    const key = record.release(issue, hold.runId); // shared with 7: one release per held run
    const prior = records.get(key);
    if (prior && !prior.failed) {
      // Released once and held again for the same run: the board's, told once.
      const back = record.releaseReported(issue, hold.runId);
      if (now() - prior.at >= stallMs && !records.has(back)) {
        records.set(back, { count: 1, at: now() });
        state.touch();
        const what = boardCancel ? "which the board cancelled" : suppressed ? "a disposition repair Paperclip suppressed" : "which never started";
        await noteToBoard(ctx, companyId, `${who}: the watchdog released a hold behind run ${short(hold.runId)}, ${what}, and Paperclip holds the issue behind it again. See \`pch why ${who}\`.`, { issue: who, sourceRun: hold.runId });
      }
      return;
    }
    // A release Paperclip refused before (this check's, or 7's before 1.16, which tried
    // reviews: "Safe recovery hand-back cannot bypass a pending execution review or
    // approval stage"): the board still hears why below, and once the issue has changed
    // since (a person moved it out of review, say; or a refusal from before 1.16, which
    // recorded nothing to compare) and nothing is in the way, it is tried once more.
    const retry = Boolean(prior?.failed);
    if (retry && (prior.retried || (prior.issueUpdatedAt !== undefined && prior.issueUpdatedAt === issue.updatedAt))) return;
    const owner = facts.agent ?? (await agentFor(hold.agentId, agents).catch(() => null));
    const assignee = issue.assigneeAgentId ? await agentFor(issue.assigneeAgentId, agents).catch(() => null) : null;
    const nameOf = (id) => (id && agents.get(id)?.name) ?? (id === owner?.id ? owner?.name : id === assignee?.id ? assignee?.name : null);
    const wakes = await waitingWakes(api, issue.id);
    const claimed = claimedOnly(run);
    const why = unstartedHoldWhy({ ownerName: owner?.name, runId: hold.runId, errorCode: run.errorCode, claimed, suppressed, boardCancel });
    const held = wakes.length ? `: ${describeWakes(wakes, nameOf)} won't start` : "";
    const saved = facts.queue?.entries?.length ?? hold.savedMessageCount ?? 0;
    const logExtra = { issue: who, sourceRun: hold.runId, errorCode: run.errorCode, waiting: wakes.length, saved, ...(suppressed ? { suppressedRepair: true } : {}), ...(boardCancel ? { boardCancelled: true } : {}) };

    // Paperclip's own sweep first; a suppressed repair's hold a while longer.
    if (now() - ts(run.finishedAt) < (suppressed ? Math.max(stallMs, SUPPRESSED_REPAIR_SETTLE_MS) : stallMs)) return;
    // A held review: released keeping it when Paperclip has it in blocked or todo, or
    // its first stage started again when nothing in it is lost (release.mjs heldReviewRoute).
    const route = plainOnly ? null : heldReviewRoute(facts);
    // The issue belongs elsewhere: the held run's agent is asked to hand it on (release.mjs handOnRoute).
    const handOn = route || plainOnly ? null : handOnRoute(facts);
    const target = handOn ? await agentFor(handOn.targetAgentId, agents).catch(() => null) : null;
    let problems = plainOnly ? releaseProblems(facts) : releaseProblems(facts, { heldReview: true, handOn: Boolean(handOn) });
    if (plainOnly && issue.assigneeUserId) problems = [...problems, "the issue is assigned to a person"];
    if (route === "lossless" && issue.status === "blocked" && !actsAsUser(await ctx.identity().catch(() => null))) {
      problems = [...problems, "only a board user's comment moves a blocked review to todo with its stage kept, and the helper's Paperclip key isn't a user's"];
    }
    if (handOn && (!target || target.status === "terminated")) {
      problems = [...problems, `the issue is to go to ${target?.name ?? "an agent"} that ${target ? "is terminated" : "couldn't be read"}`];
    }
    if (problems.length) {
      return tell(
        record.unstartedLeft(issue, hold.runId),
        `problems:${problems.join("|")}`,
        companyId,
        `${who}: ${why}${held}. The watchdog won't release it: ${problems.join("; ")}. ` +
          unstartedHoldRemedy({ problems, errorCode: run.errorCode, identifier: who, ownerName: owner?.name, returnName: nameOf(issue.executionState?.returnAssignee?.agentId), claimed, suppressed: suppressed ?? boardCancel }),
        { ...logExtra, problems, reviewPending: reviewPending(issue) },
      );
    }
    if (!config.watchdogReleaseHolds) {
      return tell(record.unstartedLeft(issue, hold.runId), "off", companyId,
        `${who}: ${why}${held}. \`pch release ${who} --apply\` releases it (WATCHDOG_RELEASE_HOLDS is off).`, logExtra);
    }
    // Delivering a message to an agent Paperclip can't invoke only strands it again. On a
    // hand-on route the run that matters is the held run's agent's.
    const runner = handOn ? owner : assignee;
    if (!runner || asleep(runner)) return;
    // The agent waits on CI under the backstop: released with the backstop put back while
    // the run goes (kept with WATCHDOG_KEEP_HOLDS_FOR_CI); once it has finished, the
    // report waits behind the hold and the release delivers it.
    // Released while the run goes only with a backstop to put back: without one, the
    // agent's wake would end with no wait in place, the next repair and the next hold.
    const keepIf = () => !heldBackstop(facts, { recorded: records.get(record.ciBackstop(issue)), now: now() });
    const ci = route || handOn ? null : await ciHold(facts, "22", agents, { keepIf });
    if (ci?.keep) return;
    if (config.dryRun) {
      if (!dryRunSeen.has(key)) {
        dryRunSeen.add(key);
        log(`watchdog: would release a hold behind a run ${boardCancel ? "the board cancelled" : "that never started"} (dry run)`, logExtra);
      }
      return;
    }
    if (!ci?.reported && !(await wakeGuard.allow(issue, "release (22)", { hold: `${why}${held}` }))) return;
    records.set(key, { count: 1, at: now(), ...(retry ? { retried: true } : {}) });
    state.touch();
    const options = {
      note: boardCancel
        ? `Released by Paperclip Helper's watchdog: the board cancelled run ${hold.runId}, so the decision Paperclip holds the issue for was already made. ` +
          "What the run did before it was cancelled is unverified; its agent checks the branch before continuing."
        : suppressed
        ? `Released by Paperclip Helper's watchdog: run ${hold.runId} was a disposition repair Paperclip suppressed itself ("${suppressed.error}"; it ${suppressed.ran}, with no usage), ` +
          "so there was nothing to reconcile and Paperclip could never release this hold by itself."
        : `Released by Paperclip Helper's watchdog: run ${hold.runId} was cancelled before it started (${run.errorCode}), ` +
          "so there was nothing to reconcile and Paperclip could never release this hold by itself.",
      signature: `\n\n${WATCHDOG_SIGNATURE}`,
      comment:
        `Paperclip held this review behind a run of yours it cancelled before it started (${run.errorCode}), so nothing reached you. ` +
        "The watchdog is releasing it now and keeping the review as it is: please carry on with your review. " +
        "If a message here asks for changes to the work (merge conflicts, say), those are for the implementer: request changes rather than making them yourself." +
        `\n\n${WATCHDOG_SIGNATURE}`,
    };
    if (handOn) options.comment = handOnText({ route: handOn, holdAgent: owner, target, errorCode: run.errorCode, signature: `\n\n${WATCHDOG_SIGNATURE}` });
    const stage = issue.executionState;
    const reviewer = nameOf(stage?.currentParticipant?.agentId) ?? "its reviewer";
    const back = stage?.returnAssignee?.agentId ? `, returning to ${nameOf(stage.returnAssignee.agentId) ?? "its implementer"}` : "";
    const stageText = route === "lossless"
      ? ` without ending the review (${stage.currentStageType ?? "review"} stage ${(stage.currentStageIndex ?? 0) + 1} with ${reviewer}${back}, as it was)`
      : route === "rebuild"
        ? `, starting its review again at the same first stage with ${reviewer}${back} (nothing in it had been completed; the saved messages stay on the issue for ${reviewer}'s review run)`
        : "";
    const handOnStep = handOn
      ? handOn.kind === "owner-moved"
        ? `, giving the issue back to ${owner?.name ?? "the run's agent"} a moment (Paperclip releases it only while it is theirs) and asking them to reassign it to ${target.name}`
        : `, asking ${owner?.name ?? "the run's agent"} to give the issue back to ${target.name}: their review had ended, and the saved messages are ${target.name}'s work`
      : "";
    // The CI backstop on the issue (or the watchdog's record of it): back with the issue.
    // Not once the CI run has finished: there is no wait left to put back.
    const backstop = route || handOn || ci?.finished ? null : heldBackstop(facts, { recorded: records.get(record.ciBackstop(issue)), now: now() });
    let result;
    try {
      result = route === "lossless" ? await releaseHeldReview(api, facts, options)
        : route === "rebuild" ? await releaseRebuiltReview(api, facts, options)
        : handOn ? await releaseHandedOn(api, facts, { ...options, route: handOn })
        : await releaseHold(api, facts, { ...options, backstop });
    } catch (err) {
      if (err.reviewChanged) {
        // Released, but the review isn't as it was: the board's to look at.
        stats.releases += 1;
        stats.unstartedHolds = (stats.unstartedHolds ?? 0) + 1;
        await noteToBoard(ctx, companyId, `${who}: ${why}. The watchdog released it, but ${err.message.replace(/^the hold is released, but /, "")}.`, { ...logExtra, error: err.message });
        return;
      }
      records.set(key, { count: 1, at: now(), failed: true, retried: retry, issueUpdatedAt: issue.updatedAt ?? null });
      state.touch();
      await noteToBoard(ctx, companyId, `${who}: ${why}${held}. The watchdog couldn't release it (${err.message}); see \`pch release ${who}\`.`, { ...logExtra, error: err.message });
      return;
    }
    stats.releases += 1;
    if (boardCancel) stats.boardCancelledHolds = (stats.boardCancelledHolds ?? 0) + 1;
    else if (suppressed) stats.suppressedRepairs = (stats.suppressedRepairs ?? 0) + 1;
    else stats.unstartedHolds = (stats.unstartedHolds ?? 0) + 1;
    const plural = (n) => `${n} saved message${n === 1 ? "" : "s"}`;
    const delivered = result.delivered
      ? `delivered ${plural(result.delivered)} to ${runner.name}`
      : result.byPaperclip
        ? `Paperclip started the ${plural(result.byPaperclip)} itself`
      : result.waiting
        ? `${result.waiting} saved message${result.waiting === 1 ? "" : "s"} start with ${runner.name}'s next run`
        : null;
    // Nothing saved: Paperclip starts its own continuation for the hold's owner
    // (issue_recovery_action_restored, from a sweep every 15 s, when that owner still has
    // the issue). followUp() comments only if no run has started a while later; not when
    // the CI backstop holds the wait again (the agent is waiting on CI, and the report or
    // the backstop wakes it).
    if (handOn) {
      // handOnFollowUp() checks that it reached the target, and moves it on itself once
      // nothing of theirs runs there any more.
      records.set(record.unstartedHandOn(issue, hold.runId), {
        count: 0, at: now(), companyId, issueId: issue.id, holdAgentId: hold.agentId, targetId: target.id, kind: handOn.kind,
      });
      state.touch();
    } else if (!delivered && !result.review && !result.backstop && !ci?.reported && !ci?.running) {
      records.set(record.unstartedFollowUp(issue, hold.runId), {
        count: 0, at: now(), companyId, issueId: issue.id, assigneeId: assignee.id, errorCode: run.errorCode,
        ...(suppressed ? { suppressed: true } : {}), ...(boardCancel ? { boardCancel: true } : {}),
      });
      state.touch();
    }
    await noteToBoard(
      ctx,
      companyId,
      `${who}: ${why}${held}. The watchdog released it${stageText}${handOnStep}, ` +
        `${boardCancel ? "recording what the run did as unverified (the agent checks the branch)" : "recording that the run performed nothing"}` +
        `${delivered ? `, and ${delivered}` : ""}${result.monitorRestored ? ". Its monitor, cleared by Paperclip on the way, is set again" : ""}` +
        `${result.backstop === "restored" ? ". The issue is back in progress with the Helper's CI backstop monitor, which the release cleared, so the agent's next run ends with its wait in place" : ""}` +
        `${result.backstop === "kept" ? ". The Helper's CI backstop monitor still holds the wait" : ""}` +
        `${ci?.reported ? `. It waited for the CI run the agent was waiting on (${ci.wait.run.id}) to finish, and posted its report behind the hold, so the release wakes the agent once, with the result` : ""}` +
        `${ci?.finished && !ci.reported ? `. It waited for the CI run the agent was waiting on (${ci.wait.run.id}) to finish` : ""}` +
        `${ci?.running ? `. The CI run the agent waits on (${ci.wait.run?.id ?? "unknown"}) is still going: the Helper reports it when it finishes` : ""}` +
        `${ci?.running && !result.backstop ? ". The backstop couldn't be put back: if the issue is held again, the loop breaker stops it" : ""}. Status now ${result.status}.` +
        `${result.escalation ? ` ${escalationText(result.escalation, who)}` : ""}`,
      {
        ...logExtra, level: "info", released: true, delivered: result.delivered, status: result.status, review: Boolean(result.review), handOn: handOn?.kind ?? null,
        ...(result.backstop ? { backstop: result.backstop } : {}), ...(ci?.finished ? { ciRun: ci.wait.run.id, ciReport: ci.reported } : {}),
        ...(ci?.running ? { ciRun: ci.wait.run?.id ?? null, ciRunning: true } : {}),
        ...(result.escalation ? { escalation: result.escalation.escalation, escalationAction: result.escalation.actionId } : {}),
      },
    );
    if (!ci?.reported) await wakeGuard.woke(issue, "release (22)");
  }

  // After a hand-on release: the held run's agent was asked to reassign the issue to its
  // target. Once HAND_ON_CHECK_MS has passed: given on, or moved elsewhere, is done; still
  // theirs with a run of theirs queued or running there, wait (a reassignment now would
  // cancel it and hold the issue again); still theirs and nothing running, the watchdog reassigns
  // it itself, which is safe then, and says so on the issue. Every tick.
  async function handOnFollowUp(companyId, agents) {
    for (const [key, r] of [...records.entries()]) {
      if (!key.startsWith(HAND_ON) || r?.companyId !== companyId) continue;
      if (now() - r.at < HAND_ON_CHECK_MS) continue;
      const done = () => {
        records.delete(key);
        state.touch();
      };
      const issue = await api.request("GET", `/api/issues/${r.issueId}`).catch(() => null);
      if (!issue) continue;
      const who = issue.identifier ?? issue.id;
      const target = await agentFor(r.targetId, agents).catch(() => null);
      const holder = await agentFor(r.holdAgentId, agents).catch(() => null);
      if (issue.assigneeAgentId !== r.holdAgentId || ["done", "cancelled"].includes(issue.status)) {
        done();
        continue;
      }
      if (issue.executionBlocker || reviewPending(issue)) {
        // Held again, or in a review now: the scan's, or the board's.
        done();
        continue;
      }
      const runs = await api.request("GET", `/api/issues/${r.issueId}/runs`).catch(() => null);
      if (!Array.isArray(runs)) continue;
      if (runs.some(activeOn(r.issueId))) {
        if (now() - r.at > DAY_MS) {
          done();
          await noteToBoard(ctx, companyId, `${who}: the watchdog asked ${holder?.name ?? "the held run's agent"} to give this issue to ${target?.name ?? "its owner"} a day ago, and a run is still active on it. See \`pch why ${who}\`.`, { issue: who });
        }
        continue;
      }
      if (!target || target.status === "terminated") {
        done();
        await noteToBoard(ctx, companyId, `${who}: ${holder?.name ?? "the held run's agent"} didn't give this issue to ${target?.name ?? "its owner"}, who can't take it now. It is yours to assign.`, { issue: who });
        continue;
      }
      done();
      try {
        await api.request("PATCH", `/api/issues/${r.issueId}`, {
          assigneeAgentId: r.targetId,
          comment:
            `[@${target.name}](agent://${target.id}) this issue is yours again: Paperclip had held it behind a run of ${holder?.name ?? "another agent"}'s that never ran, ` +
            `and the watchdog released that hold. ${holder?.name ?? "That agent"} was asked to hand it back to you and didn't, so the watchdog has. ` +
            `Please continue from the messages above.\n\n${WATCHDOG_SIGNATURE}`,
        });
        await noteToBoard(ctx, companyId, `${who}: ${holder?.name ?? "the held run's agent"} didn't give the issue to ${target.name} after the watchdog's release, so the watchdog did, with nothing of theirs running there any more.`, { issue: who, level: "info" });
      } catch (err) {
        await noteToBoard(ctx, companyId, `${who}: ${holder?.name ?? "the held run's agent"} didn't give the issue to ${target.name}, and the watchdog couldn't either (${err.message}). Assign it to ${target.name} yourself.`, { issue: who, error: err.message });
      }
    }
  }

  // After a release with nothing saved to deliver: once Paperclip has had two of its
  // delivery sweeps, the assignee is told to continue unless a run of its has started
  // since. Every tick, for the company's releases waiting on that.
  async function followUp(companyId, agents) {
    await handOnFollowUp(companyId, agents);
    for (const [key, r] of [...records.entries()]) {
      if (!key.startsWith(FOLLOW_UP) || r?.companyId !== companyId) continue;
      if (now() - r.at < FOLLOW_UP_AFTER_MS) continue;
      const done = () => {
        records.delete(key);
        state.touch();
      };
      if (now() - r.at > DAY_MS) {
        done();
        continue;
      }
      const runs = await api.request("GET", `/api/issues/${r.issueId}/runs`).catch(() => null);
      if (!Array.isArray(runs)) continue; // a later tick
      if (runs.some((x) => x.agentId === r.assigneeId && ts(x.createdAt) >= r.at - 1000)) {
        done();
        continue;
      }
      const issue = await api.request("GET", `/api/issues/${r.issueId}`).catch(() => null);
      if (!issue) continue;
      // Moved on meanwhile (another owner, finished, held again): nothing to say.
      if (issue.assigneeAgentId !== r.assigneeId || ["done", "cancelled"].includes(issue.status) || issue.executionBlocker) {
        done();
        continue;
      }
      const agent = await agentFor(r.assigneeId, agents).catch(() => null);
      if (!agent || asleep(agent)) continue;
      const runId = key.slice(key.lastIndexOf(":") + 1);
      await nudge(
        issue,
        record.releaseNudge(issue, runId),
        agent,
        r.boardCancel
          ? "Paperclip held this issue behind a run of yours the board cancelled, and couldn't release the hold by itself. " +
            "The watchdog has released it. What that run did before it was cancelled is unverified: check the workspace and the branch, then continue this issue."
          : (r.suppressed
            ? "Paperclip held this issue behind a disposition repair run of yours that it suppressed itself, and couldn't release the hold by itself. "
            : `Paperclip held this issue behind a run of yours it had cancelled before it started (${r.errorCode}), and couldn't release the hold by itself. `) +
            "The watchdog has released it. That run did nothing, so there is nothing of it to check: please continue this issue.",
        { reason: "released unstarted hold" },
      );
      done();
    }
  }

  return { check, followUp };
}
