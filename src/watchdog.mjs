// Watchdog: wake agents whose work Paperclip left stalled.
//
// 1. Dropped hand-offs (paperclipai/paperclip#13769, #13880). When an issue
//    changes hands (engineer → reviewer, reviewer → engineer, …) Paperclip
//    cancels the finishing run, which still holds the environment lease for a
//    minute or two. The new owner's wake is refused ("has not released its
//    environment lease") and never retried. The watchdog finds issues whose
//    owner never started after a hand-off and comments on them, which wakes
//    the assignee, as you would by hand.
//
// 2. Blocked issues whose blockers are all done. Paperclip should wake the
//    assignee with issue_blockers_resolved, but that wake can be dropped the
//    same way. They get the same kind of comment once quiet for the stall window.
//    Not an issue Paperclip holds for recovery, nor one whose agent waits on CI
//    under the backstop (11): its done blockers aren't why it is blocked, and the
//    comment would reopen it and wake the agent for nothing. Nor one whose wake
//    got through: the run Paperclip's issue.blockers_resolved_wake_emitted activity
//    names started, or the assignee has run or commented since the last blocker was
//    done. Agents often leave a done blocker in "Blocked by" when they go on to wait
//    for something else. Nor one waiting on a card a person must answer: the answer
//    wakes the assignee. That card check also holds back 1, 9 and 14.
//
// 3. Done blockers whose workspace clean-up failed. A blocker is done, but the
//    clean-up of its workspace (workspace_finalize) failed, typically because
//    the run was cancelled at a hand-off while syncing back. Paperclip then
//    treats the blocker as unresolved forever and skips every wake for the
//    dependent. With WATCHDOG_HEAL_FAILED_FINALIZE on, the watchdog removes such
//    blockers from the dependent's "Blocked by", moves it to todo if nothing
//    else blocks it, and explains why in a comment that also wakes the assignee.
//
// 4. Wakes deferred behind a run that still holds execution. A comment can't
//    help: its wake is deferred too. The watchdog logs it once and, with
//    WATCHDOG_RETRY_DEFERRED on, presses Paperclip's own "send queued messages
//    now" (queued-comments/interrupt). For a stopped run that grants one extra
//    clean-up attempt on the run's environment lease, then re-sends the saved
//    comments. It never interrupts a running run.
//
// 5. Recovery holds left by a hand-off. Paperclip's recovery can give up on a
//    run that was cancelled when the issue changed hands ("Automatic recovery
//    blocked", board decision required) and mark the issue blocked, with the
//    saved messages waiting. With WATCHDOG_RETRY_DEFERRED on, the watchdog
//    delivers them to the current owner, as the board's Interrupt button does.
//    A hold with any other cause is only reported: that decision stays yours.
//
// 6. Issues Paperclip's recovery parked because it couldn't run the assignee.
//    Its sweep finds an assigned issue whose agent is paused (or whose run was
//    cut off by a hand-off), records a recovery action for the board
//    (stranded_assigned_issue: "Automatic recovery blocked") and marks the issue
//    blocked. Nothing un-parks it when the agent comes back. A board comment is
//    the decision Paperclip is waiting for, so once the agent is available the
//    watchdog comments, or delivers the saved messages if there are any. An issue
//    Paperclip blocked because its disposition repair ran out of attempts
//    (unchanged_source_state_exhausted) is restored once by 11's restoreEscalation,
//    with its PR's CI state; one it leaves (a card or blocker still waiting, another
//    reason) is told to the board once with `pch recover ISSUE --apply`, since Paperclip's
//    Decisions page offers no action for it. Any other kind of recovery action is only reported.
//
// 7. Holds Paperclip can never release by itself. A run that stopped without a
//    process id or stop record Paperclip can check (cut off at a hand-off, or an
//    adapter that failed to start) leaves the issue held for reconciliation
//    (legacy_execution_requires_reconciliation), and every message, Interrupt
//    and comment is saved behind it ("no verified stop record"). Waiting changes
//    nothing. With WATCHDOG_RELEASE_HOLDS on, once the run has been over for the
//    stall window, the watchdog records the board's reconciliation (the run has
//    stopped; what it did is unverified) and delivers the saved messages, as
//    `pch release --apply` does. Once per held run; a hold whose run may still be
//    running, holds a lease or has a live process is only reported, and so is one
//    on an issue whose review stage is pending (the release moves the issue to
//    todo, which Paperclip refuses or does by ending the review), whose held run
//    is another agent's than the assignee's, or that other issues block. A run that never started is 22's, so is
//    a disposition repair Paperclip suppressed itself (release.mjs suppressedRepair), and so is one that recorded usage (tokens or a cost): it did work, which only a
//    person can judge, so 22 reports it. Like 22, it keeps a hold whose agent waits
//    on a CI run still going under 11's backstop, and releases it with the run's
//    report once it has finished.
//
// 8. Issues linked to a closed workspace. An issue an agent creates from another
//    issue's work is linked to that issue's execution workspace (reuse_existing).
//    Paperclip closes the workspace when its issue finishes but leaves the links,
//    and every run on a linked issue then fails at setup ("requested inherited
//    execution workspace reuse … could not be restored"); retries fail the same
//    way. With WATCHDOG_CLEAR_DEAD_LINKS on, the watchdog clears the link on every
//    open issue linked to an archived or missing workspace, as `pch workspace
//    --apply` does: the next run gets a new isolated workspace, with the issue's
//    other workspace settings kept. Once per issue and workspace; an issue with a
//    run in progress or a workspace change already scheduled waits. When the
//    assignee's last run failed on the link and the issue is todo or in
//    progress, it also comments to restart the assignee. A link to a live
//    workspace, or to the issue's own closed one, is never touched.
//
// 9. Issues waiting for a workspace their agent scheduled. An agent that finds
//    its issue on another issue's branch schedules a workspace of its own for
//    its next run (PUT /api/issues/:id/workspace; Paperclip applies it at the
//    next admission) and leaves the issue in todo. Nothing starts that next run.
//    Once the issue has been quiet for the stall window with a pending workspace
//    selection and no run, the watchdog comments, which wakes the assignee. Part
//    of WATCHDOG_CLEAR_DEAD_LINKS.
//
// 10. Question cards addressed to a teammate who never sees them. An agent asks
//    a teammate (addresseeAgentId) with a card on its own issue. Paperclip wakes
//    the addressee, then cancels that run before it starts ("issue_assignee_changed"),
//    because the addressee isn't the issue's assignee. The card waits for good,
//    and so does everything blocked behind the asker. With WATCHDOG_ROUTE_QUESTIONS
//    on, once such a card has waited for the stall window and the addressee has
//    had no run on the issue since, the watchdog creates an issue assigned to the
//    addressee that says which card to answer and how (see questions.mjs). It
//    closes that issue once the card is answered or withdrawn. Once per card.
//    Paperclip refuses a card addressed to a paused agent, so an agent asks the board
//    instead ("Who can rule while Gilfoyle is paused?"). With
//    WATCHDOG_PAUSED_ADDRESSEE_CARDS on, once that teammate has been resumed since the
//    card was saved, isn't paused now and its resume has settled, the watchdog answers
//    the card for the board: ask them directly. Once per card.
//
// 11. CI runs an agent waits on (ci-runs.mjs). An agent names a GitHub Actions
//    run it waits on in its latest comment (or the latest that names one, or its
//    Paperclip monitor's notes), then stops, or its monitor gives up before the
//    run finishes. A monitor that has fired, timed out or used up its attempts
//    won't fire again, and a wake that hasn't started within the stall window may
//    never start, so neither holds the report back; nor does a monitor whose notes
//    name the run, which is cleared once the report has woken the agent. With
//    WATCHDOG_CI_RUNS on and a GitHub token, once that run has finished and the
//    agent hasn't run on the issue since, the watchdog comments with the result,
//    which wakes it. With WATCHDOG_CI_RERUN_JOBS set, a run whose failed jobs all
//    match that pattern (known flaky jobs) is re-run first, up to
//    WATCHDOG_CI_RERUN_MAX times, while it is still the PR's head. Runs dispatched
//    with workflow_dispatch on the repository's default branch (read from GitHub)
//    are never re-run or silenced when the branch moves; every conclusion,
//    including cancelled, is reported. A failed run whose jobs all failed setting
//    up their runner, before checkout, when another PR's run failed the same way
//    on that runner, is a runner problem: the board is told once (a day) per
//    runner, the agent that it isn't its PR, and nothing is re-run. While the run
//    is still going, an issue in progress (or one its agent left in
//    todo, moved to in progress for it) gets a Paperclip monitor of the
//    watchdog's own, WATCHDOG_CI_BACKSTOP_MIN out (a backstop): Paperclip's
//    disposition guard counts it as a live path, so the agent isn't woken to
//    "repair" its wait nor the issue escalated to the board. It replaces an agent's
//    monitor polling the run, leaves any other monitor alone, and fires only if the
//    report never comes. A monitor that watches the run (the backstop, or the agent's
//    own) is cleared once the agent's run for the report has started (or ended), not
//    with the report, so the report's wake is an ordinary run and not a disposition
//    repair; on a held issue, or one in neither todo nor in progress, it goes with the
//    report as before. A report's wake that ended in Paperclip's recovery anyway (the
//    issue parked for the board after "unchanged_source_state_exhausted" or
//    "disposition_recovery_retry_stale") is restored once: back to the agent with a
//    status change and a comment naming the run, as the board would. In a repository
//    with a second gate (CI_SECOND_GATES, second-gate.mjs), a run that passed is
//    finished only once a second workflow has reported through a commit status: until
//    then the wait goes on, a newer run on the same commit is followed instead, a red
//    gate is reported like a red run, with the status's description and link, and such
//    a run is never re-run. However long the run or its gate takes, the wait goes on:
//    the backstop is moved out before it comes due while GitHub says it is queued or
//    running. A run cancelled with no newer push or run to replace it (GitHub cancels a
//    job after 24 hours in the queue) is reported, as cancelled without a verdict.
//
// 12. Answers that reach nobody (board-held.mjs). An agent asked you with a card
//    and you answered it while the issue waited on your review, so Paperclip
//    woke the assignee: you. With WATCHDOG_DELIVER_ANSWERS on, the watchdog
//    returns the issue to that agent (your decision, "changes requested") with
//    the answer quoted. Once per card.
//
// 13. Reviews escalated by Paperclip's review-round limit (board-held.mjs). With
//    WATCHDOG_RETURN_ESCALATED_REVIEWS on (off by default), the watchdog returns
//    such a review to its implementer with the reviewer's latest request,
//    WATCHDOG_MAX_NUDGES times per issue, then leaves it to you.
//
// 14. Blocked by a cancelled issue. Paperclip never counts a cancelled blocker as
//    resolved, so the dependent stays blocked until someone edits its "Blocked
//    by". With WATCHDOG_CANCELLED_BLOCKERS on, the watchdog tells the dependent's
//    agent, quoting why the blocker was cancelled, so it can remove or replace
//    the blocker itself. Once per blocker.
//
// 15. Issues blocked by recovery while their agent was paused (resume.mjs). Pausing
//    an agent with runs queued or in flight makes Paperclip's recovery give up on
//    each affected issue: it is set to blocked with a system comment whose
//    "Recovery" section says the board must decide ("the original assignee is not
//    invokable"). Resuming the agent restarts none of them. With
//    WATCHDOG_RESUME_SWEEP on, the watchdog remembers each agent's status every
//    tick; when one goes from paused to available, it restores that agent's issues
//    whose newest comment is that recovery notice, posted while the agent was
//    paused, with no unresolved blocker and no status change since. Each goes back
//    to in_review if a review stage is pending, else to the status Paperclip
//    recorded before the block (todo if it didn't), with one comment, which wakes
//    the assignee. At most WATCHDOG_RESUME_SWEEP_LIMIT runs in flight per agent
//    from the sweep (default: the agent's maxConcurrentRuns); the rest follow on
//    later ticks. A block from while the agent was running, an issue a person has
//    acted on since, and an issue blocked for any other reason are never touched.
//    6 leaves alone the issues a sweep under way is still to restore. A review
//    whose pending stage waits on the paused agent is blocked the same way ("the
//    participant is not invokable", cause execution_review_participant_recovery):
//    it goes back to in_review, which re-wakes the participant. An agent already
//    paused when the helper starts counts from its pausedAt, else its latest
//    "agent.paused" activity, else an unknown time; one resumed before the
//    helper's first look (the activity log again) is swept too. A pause that
//    Paperclip doesn't finish (stuck-pauses.mjs): an agent still `pausing` 15
//    minutes on, with no run of its going, is told to the board once per pause,
//    with whether a resume waits on it and what usually holds a pause; nothing is
//    changed. The usage-limit check (16) reports its own pauses.
//
// 16. Usage limits (limits.mjs). When a plan hits its usage limit (a Claude
//    account's 5-hour, weekly or spend limit; a ChatGPT plan's limit for Codex, or
//    an API key's quota), every agent on it fails its next run and Paperclip keeps
//    retrying them. With WATCHDOG_USAGE_LIMIT_PAUSE on (WATCHDOG_LIMIT_PAUSE before
//    1.12), each adapter's recogniser reads its failed runs: a limit pauses every
//    agent on the same account (Claude: the ANTHROPIC_API_KEY or
//    CLAUDE_CODE_OAUTH_TOKEN secret, or the machine's own login; Codex: the
//    OPENAI_API_KEY secret, or the login in CODEX_HOME), each once it has no run
//    queued or going: pausing mid-run cancels the run. Transient capacity ("model is
//    at capacity") is left to Paperclip's retries, and an adapter without a
//    recogniser is left alone. One model's own limit (Claude's separate weekly
//    limit for Fable; Codex's limit for one model) pauses only the agents on that
//    model (Claude: those of the subscription; Codex: the one that hit it); an
//    agent switched to another model meanwhile is resumed. The board is told once (the log, and
//    WATCHDOG_NOTIFY_ISSUE). At the reset the message gives (an hour later when it
//    gives none), plus WATCHDOG_LIMIT_RESUME_GRACE_MIN, it resumes exactly the
//    agents it paused, never one a person paused, and 15 restores their issues.
//
// 17. Wiped review stages (stages.mjs). An agent's update that sends an empty
//    executionPolicy.stages removes the issue's reviews (a Paperclip bug), and the
//    issue closes with its PR open and unreviewed. With WATCHDOG_STAGES_WIPE on, a
//    done issue whose own PR is still open is set back to in_progress with a
//    comment, and an issue in progress or in review whose activity shows its stages
//    were removed is reported; the board is told either way. Stages aren't
//    re-created. (The relay closes an issue on its PR's merge when no stage is
//    left to approve: RELAY_DONE_WITHOUT_STAGES.)
//
// 18. Wakes held by a run an agent's pause cancelled (paused-holds.mjs). The run's
//    execution hold covers the whole issue, so once the board moves the issue on,
//    every wake for the next owner waits behind it, and Paperclip lifts it only on
//    a board user's comment while that run's agent has the issue. The board is told
//    once; with WATCHDOG_RELEASE_HOLDS on, once the agent is resumed (the resume
//    sweep asks for the scan), the issue goes back to it and one comment asks it to
//    continue. 1's nudge waits for it, and gives the two steps when it won't.
//
// 19. PRs ready to queue (ready.mjs). With WATCHDOG_REPORT_READY_TO_MERGE on (off
//    by default), an issue at your approval stage, every earlier stage done, whose
//    PR is open, not a draft and clean on GitHub, gets one note saying so, and
//    whether its reviewers can be paused again. `pch ready` lists them.
//
// 20. Relative worktree links (worktree-links.mjs). With worktree.useRelativePaths set
//    (git 2.48 or newer) for the user Paperclip runs as, git writes a worktree's links as
//    relative paths, Paperclip can't prove the worktree belongs to its project checkout,
//    and it refuses every run at setup (workspace_validation_failed,
//    source_registration_unproven); its recovery parks the issue for the board. With
//    WATCHDOG_WORKTREE_LINKS on, the board is told once per project checkout, naming
//    `pch worktrees --links`, which prints the repair to run on the host. The issues
//    are never commented on: before the repair, a comment only fails the same way.
//    6 leaves these issues to that note.
//
// 21. Agents that wake themselves (self-wakes.mjs). A run that ends without the
//    agent's own comment gets its final message posted as the agent's comment
//    (source run_presentation_resolver), which wakes the same agent within seconds,
//    and so on. With WATCHDOG_SELF_WAKES on, five or more such turns on one issue
//    within an hour tell the board once per issue. The issue is never commented on.
//
// 22. Holds behind runs that never started (unstarted-holds.mjs). Paperclip's
//    dispatch cancels a queued run or a scheduled retry before it starts when the
//    issue moved on a moment earlier (issue_assignee_changed,
//    issue_disposition_repair_superseded, …), and up to 2026.1023.0 still holds the
//    issue for reconciliation behind it ("Recovery needed", only "Inspect run"), for
//    good. 18's scan hands every other reconciliation hold here. With
//    WATCHDOG_RELEASE_HOLDS on, one whose run provably never started (no start,
//    process, session, usage, lease or execution event) is released once its run
//    ended a stall window ago, recording that it performed nothing, and the saved
//    messages are delivered once. A held review whose reviewer is the run's agent is
//    released keeping it when Paperclip has parked it in blocked (a board comment
//    moves it to todo with its stage kept, the release changes no status, review is
//    asked for again), or started again at the same first stage when it is still in
//    review with nothing in it to lose (release.mjs heldReviewRoute). Never while the
//    run is another agent's than the assignee's, other issues block it, or any other
//    review is pending: those are told to the board once, with what lifts them. A hold from a run that executed is
//    reported once, an hour after it ended, unless 7 releases it. While the agent waits
//    on a CI run still going under 11's backstop, the hold is released all the same and
//    the issue put back in progress with the backstop, which reports the run when it
//    finishes (with WATCHDOG_KEEP_HOLDS_FOR_CI, kept until then, as up to 1.21); once the
//    run has finished, its report is posted behind the hold and the release delivers it:
//    one wake, with the result.
//    A disposition repair Paperclip suppressed itself because the issue already had a
//    durable path (wake reason issue_disposition_repair, "disposition repair
//    suppressed", no usage, never started or cut off within 10 s) holds the issue the
//    same way, with Paperclip's own recovery action for it already resolved: nothing
//    clears it and the board's Retry waits for good. Once it has stood 10 minutes, with
//    the run the assignee's, nothing else running and no review pending, it is released
//    as not performed, once per run; anything else is told to the board.
//    A run the board cancelled from its page ("Cancelled by a board operator", stamped
//    cancelledByActorType "user") holds the issue the same way though it did work. With
//    WATCHDOG_BOARD_CANCELLED_HOLDS on, once it ended a stall window ago and it is the
//    assignee's run, the hold is released as mixed (unverified) and the agent woken to
//    check its branch. The run's own record (GET /api/heartbeat-runs/:id) decides: the
//    issue's run list withholds the error and trims the result (release.mjs mergeRun).
//    Any plain release restores, with the hold, an escalated disposition repair active
//    beside it (release.mjs restoreEscalationAfterRelease), as the board would.
//
// 23. Issues back at your approval stage after your merge (merged-approvals.mjs). The
//    relay approves the issue whose approval waits on you when you merge its PR. An
//    issue the merge sent back for the rest of the work (the keep-open marker), or that
//    was elsewhere when the PR merged, and that its agent then hands back to your
//    approval stage, has nothing left to approve it; nor has one that waited on you for
//    the same merge while the relay recorded it on another issue. With
//    WATCHDOG_APPROVE_MERGED on, a GitHub token and GITHUB_OWNER_LOGIN, once per stall
//    window: such an issue whose newest merged PR you merged (the relay's record, or
//    GitHub's merged_by), with no PR of it open and the PR's branch not moved on, is
//    approved as your merge would have been, once per hand-off, when it was handed back
//    after the merge and that hand-off doesn't say there is more to do, or, waiting on
//    you before the merge, its hand-off says the merge completes it. Else logged once.
//    PRs of other issues that its comments only mention don't count. An issue with no
//    open or merged PR of its own, whose hand-off names a PR you merged, is told to the
//    board once.
//
// 24. Runs left running with a lost process after Paperclip restarted (detached-runs.mjs).
//    Paperclip keeps a run whose child it can't prove stopped `running` for good
//    (process_detached), holding its issue and its agent's queued runs. With
//    WATCHDOG_DETACHED_RUNS on, ten minutes after Paperclip's restart (an hour when the
//    process is still alive) the board is told once per run, with its page. With
//    WATCHDOG_CANCEL_DETACHED_RUNS on (off by default), the watchdog cancels such a run
//    itself when this host's restart provably ended its processes: the helper saw the
//    kernel's boot id change (host-boot.mjs, kept in the state file), Paperclip restarted
//    after the helper last saw the old boot, Paperclip's reason is
//    different_process_space, and the run's controlling process started before that last
//    look. Logged with both boot ids and the times, listed in `pch status`, told to the
//    board; 22 then releases the hold the cancel leaves. Once per run; a refused cancel is
//    told and not retried; anything unproven is reported as before.
//
// The loop breaker (wake-guard.mjs). Every nudge, release and re-send of saved messages asks first: once the
// watchdog has woken the same issue twice within 30 minutes and nothing has moved on
// it since (no new CI run named, no new assignee or status, no person's comment or card
// answer, and once tripped no hold behind another run), it wakes it no more, tells the
// board once, and leaves the issue alone until it changes. A release it holds back is
// told to the board once per hold. A CI run's report is never held back, and starts the
// count again.
//
// Nudges and retries are capped per situation (WATCHDOG_MAX_NUDGES) and spaced
// by the stall window. Their counts are kept in the state file across restarts.

import { companyAgents, listIssues } from "./paperclip.mjs";
import { createTickReads } from "./tick-reads.mjs";
import { ACTIVE_RUN, activeOn, agentMention, onIssue, asleep, blockersWakeOf, every, mapLimit, pausedRefusal, ranRun, ts, WATCHDOG_SIGNATURE } from "./util.mjs";
import { holdFacts, neverStarted, pausedHold, ranWork, releaseHold, releaseProblems, RECONCILIATION_CAUSE, suppressedRepair, unprovable } from "./release.mjs";
import { clearLink, deadLinkWorkspaceId, isolatedWorkspacesEnabled, linkedWorkspace } from "./workspace.mjs";
import { addresseeReached, cardText, pausedAddressee, pendingCards, QUESTION_STATUSES, relayIssue, strandedCard, typedAnswers } from "./questions.mjs";
import { createGitHub } from "./github.mjs";
import { createCiRunsCheck, isBackstop, monitorPending } from "./ci-runs.mjs";
import { createMergedApprovalCheck } from "./merged-approvals.mjs";
import { createDecisions } from "./decisions.mjs";
import { createWakeGuard } from "./wake-guard.mjs";
import { createSelfWakeCheck } from "./self-wakes.mjs";
import { createBoardHeldCheck, quote } from "./board-held.mjs";
import { createLimitCheck, localZone, RECOGNISERS } from "./limits.mjs";
import { createStagesCheck } from "./stages.mjs";
import { findIdentifiers } from "./identifiers.mjs";
import { createResumeSweep, PARTICIPANT_RECOVERY_CAUSE, reviewParticipantOf } from "./resume.mjs";
import { createStuckPauseCheck } from "./stuck-pauses.mjs";
import { createDetachedRunCheck } from "./detached-runs.mjs";
import { createHostBoot } from "./host-boot.mjs";
import { createPausedHoldCheck, pausedHoldSteps, pausedHoldWhy } from "./paused-holds.mjs";
import { createUnstartedHoldCheck } from "./unstarted-holds.mjs";
import { noteToBoard } from "./board-note.mjs";
import { createReadyCheck } from "./ready.mjs";
import { createWorktreeLinksCheck, RECOVERY_KIND as WORKSPACE_VALIDATION, RELATIVE_LINKS, validationOf } from "./worktree-links.mjs";

const WATCHED_STATUSES = "todo,in_progress,in_review";
const OPEN_STATUSES = "backlog,todo,in_progress,in_review,blocked";
// Statuses where a comment restarts the assignee without overriding a decision:
// a blocked issue may be blocked for a reason, and one in review waits on a reviewer.
const RESTARTABLE = new Set(["todo", "in_progress"]);
const PENDING_WAKE = new Set(["queued", "claimed", "deferred_issue_execution"]);
const CONCURRENCY = 4;
// A run that failed on the model provider: a usage limit, or the transient family Paperclip files
// some limits under (it took Claude's "You've hit your org's monthly spend limit" for transient).
const PROVIDER_FAILURE = /^(provider_quota|[a-z]+_transient_upstream|transient_upstream)$/;
const PROVIDER_FAILURE_HOLD_MS = 6 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
// How long an issue the hand-off check found settled goes without its runs being read
// again while nothing about it changes (at least five stall windows).
const SETTLED_RECHECK_MS = 15 * 60_000;
const latestRun = (runs) =>
  runs.reduce((a, r) => (!a || ts(r.finishedAt ?? r.createdAt) > ts(a.finishedAt ?? a.createdAt) ? r : a), null);

// What the watchdog has done about each situation, as keys of one map persisted
// in the state file (state.nudges): { count, at } per key. The key formats are
// stored, so changing one would forget its counts on upgrade.
const record = {
  handOff: (issue, run) => `${issue.id}:${issue.assigneeAgentId}:${run.runId ?? run.id}`, // nudges after a dropped hand-off
  blocked: (issue, done) => `blocked:${issue.id}:${done.join(",")}`, // nudges once blockers are done
  retry: (issue) => `retry:${issue.id}`, // "send queued messages now" presses
  retrySkipped: (issue) => `retry-skip:${issue.id}`, // a deferred wake with nothing to re-send, reported once
  stuck: (issue, wake) => `stuck:${issue.id}:${wake.requestedAt}`, // a deferred wake, reported once
  hold: (issue, runId) => `hold:${issue.id}:${runId}`, // presses to release a hand-off's recovery hold
  holdReported: (issue, runId) => `hold-report:${issue.id}:${runId}`, // a hold left to the board, reported once
  parked: (issue) => `parked:${issue.id}:${issue.assigneeAgentId}`, // nudges for an issue Paperclip's recovery parked, whatever the action
  parkedReported: (issue, actionId) => `parked-report:${issue.id}:${actionId}`, // a parked issue left to the board, reported once
  release: (issue, runId) => `release:${issue.id}:${runId}`, // the one automatic release of a hold Paperclip can't release
  releaseReported: (issue, runId) => `release-report:${issue.id}:${runId}`, // such a hold that isn't safe to release, reported once
  releaseNudge: (issue, runId) => `release-nudge:${issue.id}:${runId}`, // the comment after a release with no saved messages
  deadLink: (issue, wsId) => `dead-link:${issue.id}:${wsId}`, // the one clearing of a link to a closed workspace
  deadLinkNudge: (issue, wsId) => `dead-link-nudge:${issue.id}:${wsId}`, // the comment that restarts the assignee after it
  deadLinkFail: (issue, wsId) => `dead-link-fail:${issue.id}:${wsId}`, // failed attempts to clear it, retried a stall window apart
  deadLinkOwn: (issue, wsId) => `dead-link-own:${issue.id}:${wsId}`, // a link to the issue's own closed workspace, reported once
  deadLinkOff: () => "dead-link-off", // isolated workspaces off, so links can't be cleared: reported once a day
  question: (card) => `question:${card.id}`, // the issue that routed a stranded card to its addressee
  pausedAddressee: (card) => `paused-addressee:${card.id}`, // a card for the board because a teammate was paused, answered
  scheduledWorkspace: (issue) => `workspace-scheduled:${issue.id}:${issue.workspaceBindingRevision ?? "?"}`, // nudges to start a run on a scheduled workspace
  // the comment that a run the agent waits on finished; with a second gate, per verdict and attempt of the second run
  ciRun: (issue, run, gate) => `ci:${issue.id}:${run.id}:${run.run_attempt ?? 1}${gate ? `:${gate.state}:${gate.attempt}` : ""}`,
  ciRerun: (repo, run) => `ci-rerun:${repo}#${run.id}`, // re-runs of a run's flaky failed jobs: { count, at }
  ciRerunFail: (repo, run) => `ci-rerun-fail:${repo}#${run.id}`, // GitHub refused a re-run, reported once
  ciBackstop: (issue) => `ci-backstop:${issue.id}`, // the watchdog's backstop monitor on the issue: { count, at, run, agentId, replaced, monitor, wiped, refused, notSet, left } (monitor: as scheduled, for a release to put back; wiped and refused: how often one for this run was replaced or cleared, or refused; notSet: Paperclip didn't take this one; left: left to Paperclip)
  ciClear: (issue) => `ci-clear:${issue.id}`, // a monitor left standing with a CI run's report, cleared once the agent's run for it has started: { count, at, companyId, identifier, agentId, run, notes, backstop, pulled }
  ciRaise: (issue, runKey) => `ci-raise:${issue.id}:${runKey}`, // moves of an issue left in todo to in progress with the backstop, per CI run (one whose backstop then came due isn't counted): { count, at }
  ciGoing: (issue) => `ci-gate:${issue.id}`, // the CI run the issue waits on was seen still going (either half), noted at most hourly: { count, at, run }
  ciRestore: (issueId, runId) => `ci-restore:${issueId}:${runId}`, // the one restore of normal execution after a CI report's wake ended in recovery: { count, at, companyId, left }
  restoreGuard: (issue) => `restore-guard:${issue.id}`, // the monitor a restore of normal execution left, cleared once the agent's run has started: { count, at, companyId, identifier, agentId, notes }
  escalationRestore: (issueId, actionId) => `escalation-restore:${issueId}:${actionId}`, // the one restore of normal execution after Paperclip escalated a disposition repair that ran out: { count, at, companyId, left }
  answer: (card) => `answer:${card.id}`, // the return of an issue whose card you answered on your review
  escalated: (issue) => `escalated:${issue.id}`, // returns of reviews Paperclip escalated to you, per issue
  escalatedSeen: (issue, decisionId) => `escalated-seen:${issue.id}:${decisionId ?? "?"}`, // one return per escalation, or its report
  cancelledBlocker: (issue, ids) => `cancelled-blocker:${issue.id}:${ids.join(",")}`, // nudges about cancelled blockers
  agentPaused: (agentId) => `agent-paused:${agentId}`, // an agent seen paused: { since, companyId }
  agentResumed: (agentId) => `agent-resumed:${agentId}`, // its resume, while its issues are restored: { since, resumedAt, companyId }
  stuckPause: (agentId) => `stuck-pause:${agentId}`, // a pause Paperclip hasn't finished, told to the board once: { count, at, companyId, name, pausedAt, noted }
  agentSwept: (agentId) => `agent-swept:${agentId}`, // the last resume whose sweep ended: { resumedAt }, so a restart doesn't sweep it again
  resumeRestore: (issue, commentId) => `resume-restore:${issue.id}:${commentId ?? "?"}`, // the one restore of an issue after a pause's recovery block
  pausedHold: (issue, runId) => `paused-hold:${issue.id}:${runId}`, // a hold from a run a pause cancelled: reported, resolved or left to you, once
  pausedHoldNudge: (issue, runId) => `paused-hold-nudge:${issue.id}:${runId}`, // the comment that wakes the assignee after resolving it
  unstartedLeft: (issue, runId) => `unstarted-left:${issue.id}:${runId}`, // a hold behind a run that never started, left to the board: { told }
  executedHold: (issue, runId) => `executed-hold:${issue.id}:${runId}`, // a hold behind a run that executed, reported once
  unstartedFollowUp: (issue, runId) => `unstarted-follow-up:${issue.id}:${runId}`, // after such a release with nothing delivered: { at, companyId, issueId, assigneeId }
  unstartedHandOn: (issue, runId) => `unstarted-hand-on:${issue.id}:${runId}`, // after a hand-on release: { at, companyId, issueId, holdAgentId, targetId, kind }
  detachedRun: (runId) => `detached-run:${runId}`, // a run left running with a lost process, told to the board once: { count, at, companyId }
  detachedCancel: (runId) => `detached-cancel:${runId}`, // such a run cancelled after a proven host restart, once: { count, at, companyId, failed? }
  hostBootMismatch: (bootId) => `host-boot-mismatch:${bootId}`, // Paperclip didn't restart with this host's boot: warned once per boot
  paperclipStart: () => "paperclip-start", // when Paperclip's process last started (GET /api/health): { count, at, startedAt }
  readyToQueue: (issue, pr) => `ready:${issue.id}:${pr.repo}#${pr.number}:${pr.sha}`, // the board's note that a PR is ready to queue
};

export function createWatchdog(outerCtx, state, deps = {}) {
  // Every check reads Paperclip through one client that shares a tick's reads between
  // them, and times each check (tick-reads.mjs).
  const reads = createTickReads(outerCtx.api);
  const ctx = { ...outerCtx, api: reads.api };
  const { config, api, log } = ctx;
  const records = state.nudges;
  const stats = {
    ticks: 0, lastTickAt: null, lastTickMs: null, nudges: 0, heals: 0, stuck: 0, retries: 0, releases: 0, deadLinks: 0, questions: 0,
    ciReports: 0, ciReruns: 0, ciBackstops: 0, ciBackstopsPulled: 0, ciBackstopsRaised: 0, selfWakes: 0, returned: 0, resumed: 0, limitPauses: 0, limitResumes: 0, reopened: 0, wipes: 0, pausedHolds: 0,
    runnerProblems: 0, readyNotes: 0, worktreeLinkNotes: 0, unstartedHolds: 0, suppressedRepairs: 0, ciLoopsRestored: 0, stuckPauses: 0, mergedApprovals: 0, pausedAddressees: 0, detachedRuns: 0, detachedCancels: 0, detachedCancelled: [], boardCancelledHolds: 0, lastError: null,
    // The last tick's requests, how many were answered from what the tick had already
    // read, its slowest checks and its slowest kinds of request (for `pch status`).
    lastTick: null,
  };
  const stallMs = config.watchdogStallSec * 1000;
  const liveWorkspaces = new Map(); // workspaceId → when it was last seen live
  const dryRunSeen = new Set(); // dead links and cards a dry run already logged, this process only
  const questionScanAt = new Map(); // companyId → when its cards were last looked at
  const hasGitHubToken = Boolean(config.githubToken || config.githubTokenFile);
  const github = deps.github ?? (hasGitHubToken ? createGitHub({ config, log }) : null);
  if (github?.stats) stats.github = github.stats; // reads, and GitHub's 304s to them
  const stagesCheck = createStagesCheck({ ctx, records, state, stats, dryRunSeen, github, identifiersOf: (pr) => findIdentifiers(pr, ctx.prefixes()) });
  const now = () => ctx.now();
  const limits = createLimitCheck({ api, config, log, records, state, now, stats, dryRunSeen });
  // 15. Issues blocked while their agent was paused (resume.mjs). 6 and 2 leave its issues to it.
  // 20. Relative worktree links: one note per project checkout.
  const worktreeLinks = createWorktreeLinksCheck({ ctx, records, state, stats, dryRunSeen, noteToBoard });
  const resumes = createResumeSweep({ ctx, records, state, stats, dryRunSeen, record, onSettled: (companyId) => pausedHolds.scanSoon(companyId) });
  // 15, a pause that doesn't finish (stuck-pauses.mjs): any pause but the usage-limit check's own.
  const stuckPauses = createStuckPauseCheck({ ctx, records, state, stats, dryRunSeen, record, noteToBoard: (companyId, text, extra) => noteToBoard(ctx, companyId, text, extra) });
  // 24. Runs left running with a lost process after Paperclip restarted (detached-runs.mjs).
  // This host's kernel boot id, each check: 24's proof that a restart of this host ended a run (host-boot.mjs).
  const hostBoot = createHostBoot({ ctx, records, state });
  let boot = null;
  const detachedRuns = createDetachedRunCheck({
    ctx, records, state, stats, dryRunSeen, record, agentFor: (id, agents) => agentFor(id, agents), noteToBoard: (companyId, text, extra) => noteToBoard(ctx, companyId, text, extra),
    hostBoot: () => boot,
  });
  const wakeGuard = createWakeGuard({ ctx, records, state, noteToBoard: (companyId, text, extra) => noteToBoard(ctx, companyId, text, extra) });
  // One log line per issue, rule and decision, for the watchdog's skips (this process).
  const decided = new Set();
  const decision = (issue, rule, what, msg, extra = {}) => {
    const key = `${issue.id}:${what}`;
    if (decided.has(key)) return;
    decided.add(key);
    log(msg, { issue: issue.identifier ?? issue.id, rule, decision: what, ...extra });
  };

  // A nudge held back because nothing was lost: one debug line per issue and reason
  // (in a dry run, an info line saying it would skip).
  const skipped = (issue, rule, what, nudgeName, why, extra = {}) => {
    const key = `${issue.id}:${what}`;
    if (decided.has(key)) return;
    decided.add(key);
    const fields = { issue: issue.identifier ?? issue.id, rule, decision: what, ...extra };
    if (config.dryRun) log(`watchdog: would skip the ${nudgeName} (dry run): ${why}`, fields);
    else log.debug(`watchdog: no ${nudgeName}: ${why}`, fields);
  };

  async function agentFor(id, agents) {
    if (!agents.has(id)) agents.set(id, await api.request("GET", `/api/agents/${id}`));
    return agents.get(id);
  }

  // A wake still waiting in Paperclip's queue (the agent is busy elsewhere, or
  // the issue's previous run still holds execution) means a comment can't help.
  //
  // With { freshWithin }, a queued or claimed wake counts only while it was
  // requested less than that long ago: with nothing running on the issue, one
  // waiting longer isn't starting (a monitor's own wake can sit queued for hours
  // while a new comment starts a run at once). A deferred wake always counts: a
  // comment would be deferred behind the same run, and the handling above is what
  // can move it.
  async function hasPendingWake(issue, runs, agents = new Map(), { freshWithin = null } = {}) {
    const wakes = await api.request("GET", `/api/issues/${issue.id}/diagnostics/wakes`).catch(() => null);
    // Only the assignee's own wakes count. The diagnostics list every agent's
    // wakes for the issue, and after a hand-off the previous owner's (or a
    // mentioned agent's) wake can stay deferred forever while nothing at all
    // is waiting for the assignee. agentId is null only when the key can't read
    // internal ids; then any pending wake counts.
    //
    // A deferred wake is stale once a run was created on the issue after it and
    // has finished: execution moved on without it, and Paperclip never promotes
    // it afterwards. Carried across reassignments, such a wake would otherwise
    // hide a dropped hand-off indefinitely, however many later runs come and go.
    const finished = (Array.isArray(runs) ? runs : []).filter((r) => !ACTIVE_RUN.has(r.status) && onIssue(issue.id)(r));
    const stale = (e) =>
      e.status === "deferred_issue_execution" && ts(e.requestedAt) > 0 && finished.some((r) => ts(r.createdAt) > ts(e.requestedAt));
    const pending = (wakes?.events ?? []).filter(
      (e) =>
        e.kind === "wake_request" &&
        PENDING_WAKE.has(e.status) &&
        (e.agentId == null || e.agentId === issue.assigneeAgentId) &&
        !stale(e),
    );
    // A wake deferred for the stall window may sit behind a hold Paperclip can
    // never release by itself: release that instead of retrying into it.
    if (pending.some((e) => e.status === "deferred_issue_execution" && now() - ts(e.requestedAt) >= stallMs)) {
      if (await releaseUnprovableHold(issue, agents)) return true;
    }
    if (!pending.length) {
      // Nothing waiting any more: a later episode gets its own retries.
      if (records.delete(record.retry(issue)) | records.delete(record.retrySkipped(issue))) state.touch();
      return false;
    }
    // Deferred for much longer than a lease is normally held: say so, once, and
    // optionally ask Paperclip to retry. Events are newest first, so [0] is the
    // latest wake: the one a fresh comment or retry would have produced.
    const stuck = pending.every((e) => e.status === "deferred_issue_execution" && now() - ts(e.requestedAt) > 3 * stallMs);
    if (stuck) {
      reportStuck(issue, pending[0], runs);
      if (config.watchdogRetryDeferred) await retryDeferred(issue);
    }
    if (freshWithin != null) return pending.some((e) => e.status === "deferred_issue_execution" || now() - ts(e.requestedAt) < freshWithin);
    return true;
  }

  // Paperclip's "send queued messages now" for a deferred queue of saved comments.
  // `before`, as for nudge, is asked last, just before the retry: false holds it back.
  async function retryDeferred(issue, key = record.retry(issue), { before = null } = {}) {
    const prior = records.get(key);
    const count = prior?.count ?? 0;
    if (count >= config.watchdogMaxNudges || (prior && now() - prior.at < stallMs)) return;
    const who = issue.identifier ?? issue.id;
    const queue = await api.request("GET", `/api/issues/${issue.id}/queued-comments`).catch(() => null);
    // Only a deferred queue of saved comments, in what Paperclip calls its "legacy"
    // queued-comments protocol, can be re-sent, and never one that targets a
    // running run: the interrupt would cancel that run.
    if (!queue?.queueId || queue.state !== "deferred" || queue.protocol !== "legacy" || !queue.entries?.length || queue.targetRunId) {
      const skipKey = record.retrySkipped(issue);
      if (!records.has(skipKey)) {
        records.set(skipKey, { count: 1, at: now() });
        state.touch();
        log.warn("watchdog: no saved comments to re-send for this deferred wake; it needs a manual look", {
          issue: who,
          queueState: queue?.state ?? null,
          protocol: queue?.protocol ?? null,
          entries: queue?.entries?.length ?? 0,
        });
      }
      return;
    }
    if (config.dryRun) {
      // A dry run records nothing, so it uses up no retries: logged once per key.
      if (!dryRunSeen.has(key)) {
        dryRunSeen.add(key);
        log("watchdog: would retry the deferred wake (dry run)", { issue: who, queueId: queue.queueId });
      }
      return;
    }
    if (!(await wakeGuard.allow(issue, "retry deferred"))) return;
    if (before && !(await before())) return; // not this tick
    records.set(key, { count: count + 1, at: now() });
    state.touch();
    await wakeGuard.woke(issue, "retry deferred");
    try {
      await api.request("POST", `/api/issues/${issue.id}/queued-comments/interrupt`, {
        queueId: queue.queueId,
        revision: queue.revision,
        targetRunId: null,
      });
      stats.retries += 1;
      log("watchdog: asked Paperclip to retry the deferred wake", {
        issue: who,
        queueId: queue.queueId,
        comments: queue.entries.length,
        retry: count + 1,
        executionWait: queue.executionWait?.reason ?? null,
      });
    } catch (err) {
      log.warn("watchdog: Paperclip refused to retry the deferred wake", { issue: who, retry: count + 1, error: err.message });
    }
  }

  // Paperclip's recovery can hold an issue ("Automatic recovery blocked", board
  // decision required), and mark it blocked, when the run it wanted to retry was
  // cancelled at a hand-off and its agent can no longer be invoked. The saved
  // messages then wait forever. For that one cause the cancelled run did nothing
  // that needs reconciling, so deliver the saved messages to the current owner,
  // as the board's Interrupt button does. Any other cause means Paperclip
  // is unsure what the run did: that stays the board's call, and is logged once.
  async function releaseHandOffHold(issue, blocker, runs, agents = new Map()) {
    if (await releaseUnprovableHold(issue, agents)) return;
    const who = issue.identifier ?? issue.id;
    const runId = blocker.runId ?? "unknown";
    const source = (Array.isArray(runs) ? runs : []).find((r) => (r.runId ?? r.id) === blocker.runId);
    const fromHandOff = source?.status === "cancelled" && source.errorCode === "issue_reassigned";
    if (!fromHandOff || !config.watchdogRetryDeferred) {
      const key = record.holdReported(issue, runId);
      if (records.has(key)) return;
      records.set(key, { count: 1, at: now() });
      state.touch();
      log.warn("watchdog: the issue is held for recovery and needs a board decision", {
        issue: who,
        cause: blocker.cause ?? null,
        sourceRun: blocker.runId ?? null,
        sourceRunError: source?.errorCode ?? null,
        nextAction: blocker.nextAction ?? null,
      });
      return;
    }
    await retryDeferred(issue, record.hold(issue, runId));
  }

  // ---------------------------------------------------------------- 7. holds Paperclip can't release

  // True when the issue is held in a way only the board can release (handled
  // here, or deliberately left); false when it isn't, so the other checks go on.
  async function releaseUnprovableHold(issue, agents) {
    if (!config.watchdogReleaseHolds) return false;
    const facts = await holdFacts(api, issue.id).catch(() => null);
    // A run a pause cancelled is 18's: its hold is resolved without moving the issue to todo.
    // One that never started is 22's, on its scan: nothing to reconcile, and said so. So
    // is a disposition repair Paperclip suppressed itself.
    if (facts?.hold && (pausedHold(facts) || neverStarted(facts) || suppressedRepair(facts))) return true;
    if (!facts?.hold || !unprovable(facts)) return false;
    // A run that did model work without a process record (an adapter with no local
    // process): what it did is for a person to judge. 22 reports it.
    if (ranWork(facts.run)) return false;
    const { hold, run } = facts;
    const who = issue.identifier ?? issue.id;
    const key = record.release(issue, hold.runId);
    if (records.has(key)) {
      // Paperclip refused the release: it was reported then, and is left to you.
      if (records.get(key).failed) return true;
      // Released once already and held again for the same run: that's for the board.
      const reported = record.releaseReported(issue, hold.runId);
      if (now() - records.get(key).at >= stallMs && !records.has(reported)) {
        records.set(reported, { count: 1, at: now() });
        state.touch();
        log.warn("watchdog: a hold the watchdog released is back; it needs a board decision", {
          issue: who,
          sourceRun: hold.runId,
          hint: `See \`pch why ${who}\`.`,
        });
      }
      return true;
    }
    const agent = issue.assigneeAgentId ? await agentFor(issue.assigneeAgentId, agents).catch(() => null) : null;
    // Delivering a message to an agent Paperclip can't invoke only strands it again.
    if (!agent || asleep(agent)) return true;
    const endedAt = ts(run?.finishedAt);
    if (!endedAt || now() - endedAt < stallMs) return true; // give a run that just stopped its stall window
    const problems = releaseProblems(facts);
    if (problems.length) {
      const reported = record.releaseReported(issue, hold.runId);
      if (!records.has(reported)) {
        records.set(reported, { count: 1, at: now() });
        state.touch();
        log.warn("watchdog: a hold Paperclip can't release by itself isn't safe to release yet", {
          issue: who,
          sourceRun: hold.runId,
          problems,
          hint: `See \`pch release ${who}\`.`,
        });
      }
      return true;
    }
    // The agent waits on CI under the backstop: kept while the run goes, and released
    // with its report once it has finished.
    const ci = await ciHold(facts, "7", agents);
    if (ci?.keep) return true;
    const saved = facts.queue?.entries?.length ?? 0;
    if (config.dryRun) {
      // Recorded only in memory: with dry run off, the release still happens.
      if (!dryRunSeen.has(key)) {
        dryRunSeen.add(key);
        log("watchdog: would release a hold Paperclip can't release by itself (dry run)", { issue: who, sourceRun: hold.runId, saved });
      }
      return true;
    }
    // A CI report posted behind the hold is the release's wake: not a loop.
    const holdText =
      `Paperclip holds every wake on this issue behind ${facts.agent?.name ?? "an agent"}'s run ${String(hold.runId).slice(0, 8)}, ` +
      `which stopped with no verified stop record, and never releases that hold by itself (${hold.cause})`;
    if (!ci?.reported && !(await wakeGuard.allow(facts.issue, "release (7)", { hold: holdText }))) return true;
    records.set(key, { count: 1, at: now() });
    state.touch();
    let result;
    try {
      result = await releaseHold(api, facts, {
        note:
          "Released by Paperclip Helper's watchdog: the held run stopped without a record Paperclip could verify, " +
          "so Paperclip could never release this hold by itself.",
        signature: `\n\n${WATCHDOG_SIGNATURE}`,
        // CI has finished: nothing to wait on, so no backstop to put back.
        ...(ci?.finished ? { backstop: null } : {}),
      });
    } catch (err) {
      records.set(key, { count: 1, at: now(), failed: true });
      state.touch();
      log.warn("watchdog: couldn't release a hold Paperclip can't release by itself; left to you", {
        issue: who,
        sourceRun: hold.runId,
        error: err.message,
        hint: `See \`pch release ${who}\`.`,
      });
      return true;
    }
    stats.releases += 1;
    log("watchdog: released a hold Paperclip couldn't release by itself", {
      issue: who,
      sourceRun: hold.runId,
      sourceRunStatus: run ? `${run.status}${run.errorCode ? ` (${run.errorCode})` : ""}` : null,
      delivered: result.delivered,
      ...(result.byPaperclip ? { deliveredByPaperclip: result.byPaperclip } : {}),
      ...(result.backstop ? { ciBackstop: result.backstop } : {}),
      ...(ci?.finished ? { ciRun: ci.wait.run.id, ciReport: ci.reported ? "delivered with the release" : "nothing to report" } : {}),
    });
    if (!ci?.reported) await wakeGuard.woke(facts.issue, "release (7)");
    if (!result.delivered && !result.waiting && !result.byPaperclip && !ci?.reported) {
      await nudge(
        issue,
        record.releaseNudge(issue, hold.runId),
        agent,
        `Paperclip held this issue because an earlier run stopped without a record it could verify, and it ` +
          `couldn't release the hold by itself. The watchdog has released it. That run may have done part of ` +
          `its work: check the workspace and branch before you build on it, then please continue this issue.`,
        { reason: "released hold" },
      );
    }
    return true;
  }

  // 7 and 22: a hold on an issue whose agent waits on CI under 11's backstop
  // (ci-runs.mjs heldWait). 7 keeps it while the run goes (its run may have done
  // something, and a release wakes the agent only to say it is still waiting); so does
  // 22 with WATCHDOG_KEEP_HOLDS_FOR_CI. 22's runs did nothing, and a hold left for the
  // hours a CI run can take saves every message behind it and shows the issue as needing
  // recovery: 22 releases it now, with the issue back in progress under the backstop,
  // which wakes the agent with the run's report. Once the run has finished, its report is
  // posted behind the hold (reportHeld), for the release to deliver as the agent's one wake.
  //   null                                 no such wait: release as before
  //   { keep: true, wait }                 the run is still going (or GitHub didn't say): keep
  //   { running: true, wait }              still going, 22: release now, the backstop put back
  //   { finished: true, wait, reported }   release now; `reported`: the report waits behind it
  // `opts.keepIf()`: 22 keeps the hold all the same when it says so (no backstop to put back).
  async function ciHold(facts, rule, agents, opts = {}) {
    if (!config.watchdogCiRuns || !github) return null;
    const { issue, hold } = facts;
    // Unreadable: released as before (the loop breaker still stands), never held for good.
    const wait = await ciRunsCheck.heldWait(issue).catch((err) => {
      log.warn("watchdog: couldn't tell whether a held issue waits on CI", { issue: issue.identifier ?? issue.id, error: err.message });
      return null;
    });
    if (!wait) return null;
    const ciRun = wait.run?.id ?? null;
    if (wait.state !== "finished") {
      // Only a run GitHub says is going: one it didn't answer for is kept, as before.
      if (rule === "22" && !config.watchdogKeepHoldsForCi && wait.state === "running" && !opts.keepIf?.()) return { running: true, wait };
      decision(issue, rule, `kept:${hold.runId}`, "watchdog: a hold on an issue waiting on CI is kept until the run finishes", {
        sourceRun: hold.runId, repo: wait.repo ?? null, ciRun, ciState: wait.state,
      });
      return { keep: true, wait };
    }
    if (config.dryRun) return { finished: true, wait, reported: false };
    const reported = (await ciRunsCheck.reportHeld(issue, wait, issue.companyId, agents)) === "posted";
    return { finished: true, wait, reported };
  }

  // An issue blocked by an active recovery action that waits on the board.
  async function releaseParkedIssue(issue, action, agents, companyId) {
    const who = issue.identifier ?? issue.id;
    const agent = await agentFor(issue.assigneeAgentId, agents).catch(() => null);
    // Waking an agent Paperclip can't invoke is what parked the issue in the first place.
    if (!agent || asleep(agent)) return;
    // Parked because its review stage's participant couldn't be invoked, and that is
    // another agent: while it is paused, or just resumed and being swept, the resume
    // sweep (15) puts the issue back in review; a nudge to the assignee would only
    // make a newer comment than the notice the sweep looks for.
    if (action.cause === PARTICIPANT_RECOVERY_CAUSE) {
      const full = await api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
      if (!full) return;
      const participantId = reviewParticipantOf(full);
      if (participantId && participantId !== issue.assigneeAgentId) {
        const participant = await agentFor(participantId, agents).catch(() => null);
        if (!participant || asleep(participant) || resumes.underway(participantId)) return;
      }
    }
    const runs = await api.request("GET", `/api/issues/${issue.id}/runs`).catch(() => []);
    const list = Array.isArray(runs) ? runs : [];
    if (list.some(activeOn(issue.id))) return;
    // The last run hit a provider limit (or what Paperclip took for a transient error) and
    // Paperclip's own retries are spent. A nudge only starts the same failing run again, and its
    // recovery then parks the issue under a new action, run after run. Leave it to the board.
    // Only while the failure is recent: once the limit has reset (the agent is resumed the next
    // day, say), the issue gets its nudge as before.
    const last = latestRun(list);
    if (last && last.status === "failed" && PROVIDER_FAILURE.test(String(last.errorCode ?? "")) &&
        now() - ts(last.finishedAt ?? last.createdAt) < PROVIDER_FAILURE_HOLD_MS) {
      const key = record.parkedReported(issue, `provider:${last.runId ?? last.id}`);
      if (records.has(key)) return;
      records.set(key, { count: 1, at: now() });
      state.touch();
      log.warn("watchdog: a parked issue's last run failed on the model provider; not nudging", {
        issue: who,
        agent: agent.name,
        errorCode: last.errorCode,
        hint: "A usage limit or provider outage. Resume or retry the issue once the provider works again.",
      });
      return;
    }
    // Paperclip's disposition repair ran out of attempts and it blocked the issue for the
    // board: restored once, with the PR's CI state (11, ci-runs.mjs).
    if (await ciRunsCheck.restoreEscalation(issue, action, agents, companyId)) return;
    if (action.kind !== "stranded_assigned_issue" || action.ownerType !== "board") {
      // Relative worktree links: 20 tells the board once per checkout instead.
      const validation = action.kind === WORKSPACE_VALIDATION ? validationOf(action) : null;
      if (validation?.reasonCode === RELATIVE_LINKS && config.watchdogWorktreeLinks) return;
      // Paperclip is asking for a judgement (a stalled review, an uncertain action): not ours to make.
      const key = record.parkedReported(issue, action.id);
      if (records.has(key)) return;
      records.set(key, { count: 1, at: now() });
      state.touch();
      // A disposition repair escalated to the board: its Decisions entry offers only "Open task"
      // and the issue has no Retry, so the board is told how to restore it (`pch recover`).
      if (action.kind === "deliberate_wait_without_target" && action.ownerType === "board") {
        const reason = action.wakePolicy?.reason ?? action.evidence?.terminalReason ?? "disposition repair escalated";
        await noteToBoard(
          ctx,
          companyId,
          `Paperclip blocked ${who} for you after its disposition repair ran out (\`${reason}\`), and its Decisions page offers no action for it. ` +
            "The watchdog leaves it to you: something still waits on someone (a question card, a blocker, its owner or budget), and `pch why " + who + "` says what. " +
            `Once that is settled, \`pch recover ${who} --apply\` restores it as the board, and Paperclip starts the agent's run.`,
          { issue: who, kind: action.kind, reason },
        );
      }
      log.warn("watchdog: Paperclip's recovery parked the issue and it needs a board decision", {
        issue: who,
        kind: action.kind ?? action.cause ?? null,
        owner: action.ownerType ?? null,
        ...(validation ? { reason: validation.reason, reasonCode: validation.reasonCode } : {}),
        nextAction: action.nextAction ?? null,
        hint: `See \`pch why ${who}\` for what to do.`,
      });
      return;
    }
    // Saved messages go first: they are what the agent was meant to act on.
    const queue = config.watchdogRetryDeferred
      ? await api.request("GET", `/api/issues/${issue.id}/queued-comments`).catch(() => null)
      : null;
    if (queue?.queueId && queue.state === "deferred" && queue.protocol === "legacy" && queue.entries?.length && !queue.targetRunId) {
      await retryDeferred(issue, record.hold(issue, action.id), { before: () => resumes.takeSlot(agent, companyId) });
      return;
    }
    // One nudge budget per issue and assignee, not per recovery action: each failed retry chain
    // makes a new action, and a budget keyed on it never runs out. It starts again after a day.
    const key = record.parked(issue);
    const prior = records.get(key);
    if (prior && now() - prior.at > DAY_MS) records.delete(key);
    await nudge(
      issue,
      key,
      agent,
      `Paperclip's recovery parked this issue for a board decision: it couldn't run you when it looked ` +
        `(you were paused, or the issue had just changed hands). You are available again and nothing else ` +
        `blocks the issue. Please continue it.`,
      { reason: "parked by recovery", kind: action.kind },
      // Paced like the resume sweep: a resume never starts more runs than the agent can take.
      { before: () => resumes.takeSlot(agent, companyId) },
    );
  }

  function reportStuck(issue, wake, runs) {
    const key = record.stuck(issue, wake);
    if (records.has(key)) return;
    records.set(key, { count: 1, at: now() });
    state.touch();
    stats.stuck += 1;
    const previous = (Array.isArray(runs) ? runs : []).find((r) => r.environmentLease || r.errorCode);
    log.warn("watchdog: a wake has been deferred for too long; a comment can't help", {
      issue: issue.identifier ?? issue.id,
      reason: wake.reason,
      deferredMin: Math.round((now() - ts(wake.requestedAt)) / 60_000),
      previousRun: previous?.runId ?? null,
      previousRunLease: previous?.environmentLease?.status ?? null,
      hint: `Paperclip is waiting for an earlier run to release execution. See \`pch why ${issue.identifier ?? issue.id}\`.`,
    });
  }


  // ---------------------------------------------------------------- 1. hand-offs

  // Cancelled by Paperclip at admission, before any work: see stalledHandOff.
  const refused = (run) => run.status === "cancelled" && run.errorCode === "execution_reconciliation_required";
  // (Not release.mjs's neverStarted(facts), which 7 asks about a held run: this one reads a run row.)
  const cancelledAtHandOff = (run) => run.status === "cancelled" && run.errorCode === "issue_assignee_changed" && !run.startedAt;

  // A question card's wake to a teammate becomes a run Paperclip cancels before
  // it starts (questions.mjs). It was never the teammate's turn on the issue:
  // counted, it would look like a hand-off and get the asker nudged as the
  // "new owner" while it waits on its card. Only runs of an agent a card on the
  // issue was addressed to are left out; any other never-started run still counts.
  async function cardWakesLeftOut(issue, runs) {
    if (!Array.isArray(runs) || !runs.some(cancelledAtHandOff)) return runs;
    const cards = await api.request("GET", `/api/issues/${issue.id}/interactions`).catch(() => []);
    const asked = new Map(); // addressee → when it was first asked
    for (const c of Array.isArray(cards) ? cards : []) {
      if (c?.addresseeAgentId && (!asked.has(c.addresseeAgentId) || ts(c.createdAt) < asked.get(c.addresseeAgentId))) {
        asked.set(c.addresseeAgentId, ts(c.createdAt));
      }
    }
    if (!asked.size) return runs;
    return runs.filter((r) => !(cancelledAtHandOff(r) && asked.has(r.agentId) && ts(r.createdAt) >= asked.get(r.agentId)));
  }

  // Issues the hand-off check found settled: never worked on, or the owner's own run
  // the latest and successful. Neither changes without the issue changing (a new
  // owner, a comment, a run, each of which moves updatedAt or takes it off the
  // candidate list), so such an issue's runs, the costliest read Paperclip has, aren't
  // read again until it does, or SETTLED_RECHECK_MS has passed. issueId → { companyId, updatedAt, assignee, at }.
  const settledHandOffs = new Map();
  const settledRecheckMs = Math.max(SETTLED_RECHECK_MS, 5 * stallMs);
  const settle = (issue) =>
    settledHandOffs.set(issue.id, { companyId: issue.companyId, updatedAt: issue.updatedAt, assignee: issue.assigneeAgentId, at: now() });
  const stillSettled = (issue) => {
    const s = settledHandOffs.get(issue.id);
    return Boolean(s && s.updatedAt === issue.updatedAt && s.assignee === issue.assigneeAgentId && now() - s.at < settledRecheckMs);
  };

  async function stalledHandOff(issue, agents) {
    const assignee = issue.assigneeAgentId;
    const agent = await agentFor(assignee, agents);
    if (asleep(agent)) return null;
    if (stillSettled(issue)) return null;

    const runs = await cardWakesLeftOut(issue, await api.request("GET", `/api/issues/${issue.id}/runs`));
    if (!Array.isArray(runs) || runs.length === 0) {
      if (Array.isArray(runs)) settle(issue);
      return null; // never worked on: not a hand-off
    }
    if (runs.some((r) => r.agentId === assignee && activeOn(issue.id)(r))) return null;
    const newest = (list) => list.reduce((a, b) => (ts(b.createdAt) > ts(a.createdAt) ? b : a));
    // A run Paperclip cancelled before it started, because the issue was held for
    // reconciliation after a hand-off, did no work. It doesn't count as the owner
    // having run: the hold clears on its own, but the wakes were skipped, so
    // nothing wakes the owner again.
    const worked = runs.filter((r) => !refused(r));
    if (!worked.length) return null;
    const latest = newest(worked);
    if (latest.agentId === assignee) {
      // The owner's own run ended without finishing; Paperclip may hold the issue for it.
      if (latest.status !== "succeeded" && !ACTIVE_RUN.has(latest.status)) await releaseUnprovableHold(issue, agents);
      else if (latest.status === "succeeded") settle(issue);
      return null; // the owner has run since the hand-off
    }
    if (ACTIVE_RUN.has(latest.status)) return null; // the previous owner is still finishing
    const last = newest(runs); // quiet since the last attempt, refused or not
    const endedAt = ts(last.finishedAt) || ts(last.startedAt) || ts(last.createdAt);
    const sinceRunSec = Math.round((now() - endedAt) / 1000);
    if (sinceRunSec < config.watchdogStallSec) return null;
    // A wake waiting in the agent's queue (it's busy elsewhere) is not a stall.
    if (await hasPendingWake(issue, runs, agents)) return null;
    if (worked.length < runs.length) {
      // While the hold is still in place, a comment's run would be refused too.
      const full = await api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
      if (full?.executionBlocker) {
        await releaseHandOffHold(issue, full.executionBlocker, runs, agents);
        return null;
      }
    }
    return { agent, latest, sinceRunSec };
  }

  // ---------------------------------------------------------------- 2. unblocked

  async function unblockedButIdle(issue, diag, agents) {
    const assignee = issue.assigneeAgentId;
    const agent = await agentFor(assignee, agents);
    if (asleep(agent)) return null;
    const blockers = Array.isArray(diag?.blockers) ? diag.blockers : [];
    if (!diag?.readiness?.allBlockersDone || blockers.length === 0) return null;
    const runs = await api.request("GET", `/api/issues/${issue.id}/runs`).catch(() => []);
    if ((Array.isArray(runs) ? runs : []).some((r) => r.agentId === assignee && activeOn(issue.id)(r))) return null;
    if (await hasPendingWake(issue, runs, agents)) return null;
    const done = blockers.map((b) => b.identifier ?? b.id).sort();
    return { agent, done, blockers, runs: Array.isArray(runs) ? runs : [] };
  }

  // When the last of the blockers was done: the latest completedAt (or, without one,
  // updatedAt, which is no earlier). null when any blocker's time can't be read.
  async function blockersDoneAt(blockers) {
    let latest = 0;
    for (const b of blockers) {
      let at = ts(b.completedAt) || ts(b.updatedAt);
      if (!at) {
        const full = await api.request("GET", `/api/issues/${encodeURIComponent(b.id ?? b.identifier)}`).catch(() => null);
        at = ts(full?.completedAt) || ts(full?.updatedAt);
      }
      if (!at) return null;
      latest = Math.max(latest, at);
    }
    return latest || null;
  }

  // Evidence that the blockers-resolved wake reached the assignee, or null:
  //  - the run Paperclip's latest issue.blockers_resolved_wake_emitted activity names
  //    (details.wakeupRunId, logged from the last blocker's done on) is the assignee's
  //    and started (an issue with a run still going is never nudged anyway);
  //  - a run of the assignee started on the issue since the last blocker was done;
  //  - the assignee commented since then.
  // Whether the wake was dropped is read from these alone; the issue still being
  // blocked with done blockers listed proves nothing (agents leave them there).
  async function wakeTakenUp(issue, idle) {
    const assignee = issue.assigneeAgentId;
    const doneAt = await blockersDoneAt(idle.blockers);
    const runs = idle.runs;
    const SLACK_MS = 60_000; // the activity and completedAt are written in the same request
    const activity = await api.request("GET", `/api/issues/${issue.id}/activity`).catch(() => null);
    const wake = blockersWakeOf(activity, doneAt ? doneAt - SLACK_MS : 0);
    // Paperclip logs it on the dependent with the woken agent and, when the wake made
    // a run, details.wakeupRunId (null when it was deferred or skipped: not taken up).
    const wakeRunId = wake && (!wake.agentId || wake.agentId === assignee) ? (wake.details?.wakeupRunId ?? null) : null;
    if (wakeRunId) {
      const run =
        runs.find((r) => (r.runId ?? r.id) === wakeRunId) ??
        (await api.request("GET", `/api/heartbeat-runs/${encodeURIComponent(wakeRunId)}`).catch(() => null));
      if (run && (!run.agentId || run.agentId === assignee) && ranRun(run)) return { by: "wake run", run: wakeRunId, status: run.status };
    }
    if (!doneAt) return null;
    const since = runs.find((r) => r.agentId === assignee && ranRun(r) && ts(r.startedAt ?? r.createdAt) >= doneAt);
    if (since) return { by: "run since", run: since.runId ?? since.id, status: since.status };
    const comments = await api.request("GET", `/api/issues/${issue.id}/comments?order=desc&limit=20`).catch(() => null);
    const said = (Array.isArray(comments) ? comments : []).find((c) => c?.authorAgentId === assignee && ts(c.createdAt) >= doneAt);
    if (said) return { by: "comment since", comment: said.id ?? null };
    return null;
  }

  // A pending card on the issue that a person must answer (addressed to a user, or to
  // no agent): its answer wakes the assignee, so a nudge would only wake it to say it
  // is still waiting. Logged once per card; true also when the cards can't be read (an
  // unread issue must not look like one with nothing pending), so the nudge waits.
  async function waitsOnBoard(issue, rule, what) {
    let cards;
    try {
      cards = await pendingCards(api, issue.id);
    } catch (err) {
      log.debug(`watchdog: no ${what} this time: the issue's cards couldn't be read`, { issue: issue.identifier ?? issue.id, rule, error: err.message });
      return true;
    }
    const card = cards.find((c) => c.addresseeUserId || !c.addresseeAgentId);
    if (!card) return false;
    skipped(issue, rule, `board-card:${card.id}`, what, "waits on a board interaction", { card: card.id, kind: card.kind ?? null });
    return true;
  }

  // ---------------------------------------------------------------- 3. failed finalize

  // The latest operation on the blocker's execution workspace, if it's a failed
  // workspace_finalize that finished more than the stall window ago.
  async function failedFinalizeOf(blockerRef) {
    const blocker = await api.request("GET", `/api/issues/${encodeURIComponent(blockerRef)}`).catch(() => null);
    if (!blocker || blocker.status !== "done" || !blocker.executionWorkspaceId) return null;
    const ops = await api
      .request("GET", `/api/execution-workspaces/${blocker.executionWorkspaceId}/workspace-operations`)
      .catch(() => []);
    const latest = (Array.isArray(ops) ? ops : []).reduce((a, b) => (!a || ts(b.startedAt) > ts(a.startedAt) ? b : a), null);
    if (!latest || latest.phase !== "workspace_finalize" || latest.status !== "failed") return null;
    const ageSec = Math.round((now() - (ts(latest.finishedAt) || ts(latest.startedAt))) / 1000);
    if (ageSec < config.watchdogStallSec) return null;
    return { blocker, op: latest, ageSec };
  }

  async function healFailedFinalize(issue, diag, agents) {
    const nodes = Array.isArray(diag?.blockers) ? diag.blockers : [];
    const pending = nodes.filter((b) => b.isPendingFinalize);
    // Only when every blocker is done and the only thing holding it is finalization.
    if (!pending.length || nodes.some((b) => b.status !== "done")) return false;
    // Moving the issue to todo for an agent Paperclip can't invoke makes its
    // recovery give up on the issue ("Automatic recovery blocked") and block it
    // again, this time for a board decision. Wait until it's back.
    if (issue.assigneeAgentId && asleep(await agentFor(issue.assigneeAgentId, agents).catch(() => null))) return false;
    const stuck = [];
    for (const b of pending) {
      const failed = await failedFinalizeOf(b.id ?? b.identifier);
      if (!failed) return false; // not a failed finalize a stall window old: leave it to Paperclip for now
      stuck.push(failed);
    }
    const full = await api.request("GET", `/api/issues/${issue.id}`);
    const currentIds = (full.blockedBy ?? []).map((r) => r.id).filter(Boolean);
    const drop = new Set(stuck.map((s) => s.blocker.id));
    const keep = currentIds.filter((id) => !drop.has(id));
    const names = stuck.map((s) => s.blocker.identifier ?? s.blocker.id).join(", ");
    const agent = issue.assigneeAgentId ? await agentFor(issue.assigneeAgentId, agents).catch(() => null) : null;
    const mention = agent ? `${agentMention(agent)} ` : "";
    const one = stuck.length === 1;
    const comment =
      `${mention}${names} ${one ? "is" : "are"} done, but ${one ? "its" : "their"} workspace clean-up ` +
      `(workspace_finalize) failed, so Paperclip kept this issue blocked and skipped every wake. The watchdog removed ` +
      `${names} from "Blocked by". The failed clean-up may have left this workspace without ${one ? "its" : "their"} latest ` +
      `changes: pull the branch before you continue.` +
      (keep.length ? "" : " Nothing else blocks this issue, so it is back in todo. Please continue it.") +
      `\n\n${WATCHDOG_SIGNATURE}`;
    const patch = { blockedByIssueIds: keep, comment, ...(keep.length ? {} : { status: "todo" }) };
    const who = issue.identifier ?? issue.id;
    if (config.dryRun) {
      log("watchdog: would detach failed-finalize blockers (dry run)", { issue: who, blockers: names });
      return true;
    }
    try {
      await api.request("PATCH", `/api/issues/${issue.id}`, patch);
    } catch (err) {
      if (!pausedRefusal(err)) throw err;
      log.debug("watchdog: the issue is paused; repair postponed", { issue: who });
      return true;
    }
    stats.heals += 1;
    log("watchdog: detached failed-finalize blockers", { issue: who, blockers: names, remaining: keep.length });
    return true;
  }

  // ---------------------------------------------------------------- nudges

  // Posts the comment unless this situation already had its nudges, or had one
  // within the stall window. With `patch`, the comment travels in a PATCH of the
  // issue with those fields, so both happen in one step, and `patchNote` is added
  // to it; if Paperclip refuses the fields, the comment goes alone, without the note.
  // `before`, when given, is asked last, just before sending: false holds the nudge back.
  // The loop breaker (wake-guard.mjs) is asked before that; `loopExempt` for a CI run's
  // report, which is new information: never held back, and it starts the count again.
  async function nudge(issue, key, agent, message, logExtra, { patch = null, patchNote = "", before = null, loopExempt = false } = {}) {
    const prior = records.get(key);
    const count = prior?.count ?? 0;
    if (count >= config.watchdogMaxNudges || (prior && now() - prior.at < stallMs)) return false;
    const who = issue.identifier ?? issue.id;
    if (config.dryRun) {
      // Nothing is recorded, so turning dry run off leaves every nudge still to send.
      if (dryRunSeen.has(key)) return false;
      dryRunSeen.add(key);
      log("watchdog: would nudge (dry run)", { issue: who, agent: agent.name, ...logExtra });
      return false;
    }
    if (!loopExempt && !(await wakeGuard.allow(issue, logExtra?.reason ?? "nudge"))) return false;
    if (before && !(await before())) return false; // not this tick
    records.set(key, { count: count + 1, at: now() });
    state.touch();
    const bodyOf = (text) => `${agentMention(agent)} ${text}\n\n_Paperclip Helper watchdog, nudge ${count + 1}/${config.watchdogMaxNudges}._`;
    let patched = null;
    try {
      if (patch) {
        patched = true;
        await api.request("PATCH", `/api/issues/${issue.id}`, { ...patch, comment: bodyOf(`${message}${patchNote}`) }).catch((err) => {
          if (pausedRefusal(err)) throw err;
          // The comment matters more than the rest: send it on its own.
          patched = false;
          log.warn("watchdog: Paperclip refused the change sent with a nudge; sending the comment alone", { issue: who, error: err.message });
          return api.request("POST", `/api/issues/${issue.id}/comments`, { body: bodyOf(message) });
        });
      } else await api.request("POST", `/api/issues/${issue.id}/comments`, { body: bodyOf(message) });
    } catch (err) {
      if (!pausedRefusal(err)) throw err;
      // Try again a stall window later, without using up a nudge.
      records.set(key, { count, at: now() });
      log.debug("watchdog: the issue is paused; nudge postponed", { issue: who });
      return false;
    }
    stats.nudges += 1;
    if (loopExempt) wakeGuard.reset(issue);
    else await wakeGuard.woke(issue, logExtra?.reason ?? "nudge");
    log("watchdog: nudged", { issue: who, agent: agent.name, nudge: count + 1, ...logExtra, ...(patch ? { patched } : {}) });
    return true;
  }

  const quiet = (issue) => now() - ts(issue.updatedAt) >= stallMs;

  // The issue's hold from a run a pause cancelled (18), or null.
  async function pausedHoldOf(issue) {
    const full = await api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
    if (full?.executionBlocker?.cause !== RECONCILIATION_CAUSE) return null;
    const facts = await holdFacts(api, issue.id).catch(() => null);
    return facts?.hold && pausedHold(facts) ? facts : null;
  }
  const candidate = (issue) => issue.assigneeAgentId && !issue.executionRunId && !issue.checkoutRunId && quiet(issue);

  async function checkHandOffs(companyId, agents) {
    const issues = (await listIssues(api, companyId, WATCHED_STATUSES)).filter(candidate);
    // An issue off the list (running, moved on, or another company's: those are
    // looked at in their own pass) is looked at afresh when it is back.
    const listed = new Set(issues.map((i) => i.id));
    for (const [id, s] of settledHandOffs) if ((s.companyId ?? companyId) === companyId && !listed.has(id)) settledHandOffs.delete(id);
    await mapLimit(issues, CONCURRENCY, async (issue) => {
      try {
        if (pausedHolds.actedOn(issue.id)) return;
        const stall = await stalledHandOff(issue, agents);
        if (!stall) return;
        if (await waitsOnBoard(issue, "1", "hand-off nudge")) return;
        // Every wake held behind a run a pause cancelled (18): a comment waits behind it
        // too. 18 resolves it and then wakes the owner, saying why; without that, the
        // nudge says why instead of guessing at an environment lease.
        const held = await pausedHoldOf(issue);
        if (held) {
          const r = records.get(record.pausedHold(issue, held.hold.runId));
          if (config.watchdogReleaseHolds && !r?.failed && !r?.left) return;
          await nudge(
            issue,
            record.handOff(issue, stall.latest),
            stall.agent,
            `this issue is yours now (${issue.status}), but no run has started since the hand-off: ${pausedHoldWhy({ ownerName: held.agent?.name, runId: held.hold.runId })}. ` +
              `The board has to lift that hold before any run starts here. ${pausedHoldSteps({ ownerName: held.agent?.name, assigneeName: stall.agent.name, identifier: issue.identifier ?? issue.id })}`,
            { reason: "dropped hand-off", heldBy: held.hold.runId, sinceRunSec: stall.sinceRunSec },
          );
          return;
        }
        await nudge(
          issue,
          record.handOff(issue, stall.latest),
          stall.agent,
          `this issue is yours now (${issue.status}), but no run has started since the hand-off. ` +
            `Paperclip most likely refused the hand-off wake while the previous run released its environment lease, ` +
            `and nothing retried it. Please pick it up.`,
          { reason: "dropped hand-off", sinceRunSec: stall.sinceRunSec },
        );
      } catch (err) {
        log.warn("watchdog: issue check failed", { issue: issue.identifier ?? issue.id, error: err.message });
      }
    });
  }

  async function checkBlocked(companyId, agents) {
    const issues = (await listIssues(api, companyId, "blocked")).filter(
      // An agent just resumed: nothing is touched until the resume has settled, and
      // then its issues blocked during the pause are 15's to restore.
      (issue) => issue.assigneeAgentId && !issue.executionRunId && !issue.checkoutRunId && !resumes.settling(issue.assigneeAgentId) && !resumes.holds(issue),
    );
    await mapLimit(issues, CONCURRENCY, async (issue) => {
      try {
        const diag = await api.request("GET", `/api/issues/${issue.id}/diagnostics/blockers`).catch(() => null);
        if (!diag) return;
        if (config.watchdogHealFailedFinalize && !diag.readiness?.allBlockersDone) {
          if (await healFailedFinalize(issue, diag, agents)) return;
        }
        if (!quiet(issue)) return;
        if (!(Array.isArray(diag.blockers) ? diag.blockers : []).length) {
          // Blocked with no linked blocker: by an agent's own note, or by Paperclip's recovery.
          if (await releaseUnprovableHold(issue, agents)) return;
          const parked = await api.request("GET", `/api/issues/${issue.id}/recovery-actions`).catch(() => null);
          if (parked?.active) {
            await releaseParkedIssue(issue, parked.active, agents, companyId);
            return;
          }
          const full = await api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
          if (!full?.executionBlocker) return;
          // Delivering a message to an agent Paperclip can't invoke only strands it again.
          if (asleep(await agentFor(issue.assigneeAgentId, agents).catch(() => null))) return;
          const runs = await api.request("GET", `/api/issues/${issue.id}/runs`).catch(() => []);
          if ((Array.isArray(runs) ? runs : []).some(activeOn(issue.id))) return;
          await releaseHandOffHold(issue, full.executionBlocker, runs, agents);
          return;
        }
        if (config.watchdogCancelledBlockers && (await cancelledBlockers(issue, diag, agents))) return;
        const idle = await unblockedButIdle(issue, diag, agents);
        if (!idle) return;
        // Blocked by a recovery hold, or waiting on CI under the backstop: its done blockers
        // aren't why. The comment would reopen it (blocked → todo, which also clears a
        // monitor) and wake the agent for nothing. A hold is 7's or 22's to release.
        const full = await api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
        if (!full) return;
        if (full.executionBlocker) {
          decision(issue, "2", `held:${full.executionBlocker.runId ?? "?"}`, "watchdog: no blockers-resolved nudge: the issue is held for recovery, not by its blockers", {
            cause: full.executionBlocker.cause ?? null, sourceRun: full.executionBlocker.runId ?? null, blockersDone: idle.done,
          });
          await releaseUnprovableHold(issue, agents);
          return;
        }
        const monitor = full.executionState?.monitor;
        if (isBackstop(monitor) && monitorPending(monitor, now())) {
          decision(issue, "2", "ci-wait", "watchdog: no blockers-resolved nudge: the agent waits on CI under the Helper's backstop", { blockersDone: idle.done });
          return;
        }
        // The wake got through, and the agent went on to wait for something else (the
        // done blockers left in "Blocked by"), or the issue waits on a person's answer.
        const taken = await wakeTakenUp(issue, idle);
        if (taken) {
          const what = taken.run ? `wake taken up by run ${taken.run}` : "wake taken up (the assignee commented since)";
          skipped(issue, "2", `taken:${taken.run ?? taken.comment ?? "comment"}`, "blockers-resolved nudge", what, { ...taken, blockersDone: idle.done });
          return;
        }
        if (await waitsOnBoard(issue, "2", "blockers-resolved nudge")) return;
        await nudge(
          issue,
          record.blocked(issue, idle.done),
          idle.agent,
          `every blocker on this issue is done (${idle.done.join(", ")}), but nothing picked it back up ` +
            `(the blockers-resolved wake was dropped). Please continue it.`,
          { reason: "blockers done" },
        );
      } catch (err) {
        log.warn("watchdog: blocked check failed", { issue: issue.identifier ?? issue.id, error: err.message });
      }
    });
  }

  // ---------------------------------------------------------------- 8. dead workspace links

  // Open issues linked (reuse_existing) to a workspace that is archived or gone.
  // List rows carry executionWorkspaceId and executionWorkspacePreference. Each
  // linked workspace is judged from an issue that links to it, the way heartbeat
  // sees it (linkedWorkspace); a live one is looked at again a stall window later.
  async function checkDeadLinks(companyId, agents) {
    const rows = (await listIssues(api, companyId, OPEN_STATUSES)).filter(
      (i) => i.executionWorkspaceId && i.executionWorkspacePreference === "reuse_existing",
    );
    const due = rows.filter((i) => {
      const ws = i.executionWorkspaceId;
      if (records.has(record.deadLink(i, ws)) || records.has(record.deadLinkOwn(i, ws)) || dryRunSeen.has(record.deadLink(i, ws))) return false;
      const failed = records.get(record.deadLinkFail(i, ws));
      return !failed || (failed.count < config.watchdogMaxNudges && now() - failed.at >= stallMs);
    });
    if (!due.length) return;
    const byWorkspace = new Map();
    for (const i of due) byWorkspace.set(i.executionWorkspaceId, [...(byWorkspace.get(i.executionWorkspaceId) ?? []), i]);

    const dead = new Map(); // workspaceId → linkedWorkspace() result
    for (const [wsId, linked] of byWorkspace) {
      const seen = liveWorkspaces.get(wsId);
      if (seen && now() - seen < stallMs) continue;
      const full = await api.request("GET", `/api/issues/${linked[0].id}`).catch(() => null);
      if (!full || full.executionWorkspaceId !== wsId) continue;
      const found = await linkedWorkspace(api, full);
      if (found.known && !found.missing && found.workspace?.status !== "archived") {
        liveWorkspaces.set(wsId, now());
        continue;
      }
      dead.set(wsId, found);
    }
    if (!dead.size) return;

    // Paperclip drops workspace changes while isolated workspaces are off. Say
    // so once a day instead of "clearing" links every minute to no effect.
    if ((await isolatedWorkspacesEnabled(api)) === false) {
      const key = record.deadLinkOff();
      const prior = records.get(key);
      if (!prior || now() - prior.at > DAY_MS) {
        records.set(key, { count: 1, at: now() });
        state.touch();
        log.warn(
          'watchdog: issues are linked to a closed workspace, and every run on them fails at setup. Paperclip ignores workspace changes while Instance settings → Experimental → "Enable Isolated Workspaces" is off: turn it on and the watchdog clears the links',
          { issues: [...dead.keys()].flatMap((id) => byWorkspace.get(id).map((i) => i.identifier ?? i.id)) },
        );
      }
      return;
    }

    for (const [wsId, found] of dead) {
      for (const issue of byWorkspace.get(wsId)) {
        try {
          await clearDeadLink(issue, wsId, found, agents);
        } catch (err) {
          log.warn("watchdog: dead workspace link check failed", { issue: issue.identifier ?? issue.id, error: err.message });
        }
      }
    }
  }

  // The assignee's last run, if it failed restoring this workspace.
  async function failedOnLink(list, assignee, wsId) {
    const last = latestRun(list.filter((r) => r.agentId === assignee && r.status !== "cancelled"));
    if (last?.status !== "failed" || last.errorCode !== "setup_failed") return null;
    const detail = await api.request("GET", `/api/heartbeat-runs/${last.runId ?? last.id}`).catch(() => null);
    return deadLinkWorkspaceId(detail?.error) === wsId ? last : null;
  }

  async function clearDeadLink(row, wsId, found, agents) {
    const who = row.identifier ?? row.id;
    // A run in progress is using whatever it has: change nothing under it.
    if (row.executionRunId || row.checkoutRunId) return;
    const runs = await api.request("GET", `/api/issues/${row.id}/runs`).catch(() => []);
    const list = Array.isArray(runs) ? runs : [];
    if (list.some(activeOn(row.id))) return;
    // The row may be a tick old, and has no settings: act on the issue as it is now.
    const full = await api.request("GET", `/api/issues/${row.id}`);
    if (full.executionWorkspaceId !== wsId || full.executionWorkspacePreference !== "reuse_existing") return;
    if (full.status === "done" || full.status === "cancelled") return;
    if (full.executionRunId || full.checkoutRunId) return;
    // A change you scheduled for the next run fixes the link; a new one would cancel it.
    if (full.workspacePendingSelection) return;
    const extra = { issue: who, workspace: wsId, missing: found.missing };

    // Its own workspace, closed (a finished issue reopened): unarchiving it may
    // be the better fix, so that stays your decision.
    if (found.workspace?.sourceIssueId === full.id) {
      records.set(record.deadLinkOwn(row, wsId), { count: 1, at: now() });
      state.touch();
      log.warn("watchdog: an issue is linked to its own closed workspace and every run fails at setup; `pch workspace` gives it a new one", extra);
      return;
    }
    // On a Paperclip whose issues don't carry their workspace, a workspace the
    // key can't read isn't proof it's gone: only a run that failed on it is.
    const assignee = full.assigneeAgentId;
    const failed = assignee ? await failedOnLink(list, assignee, wsId) : null;
    if (!found.known && !failed) return;

    const owner = found.workspace?.sourceIssueId
      ? await api.request("GET", `/api/issues/${found.workspace.sourceIssueId}`).catch(() => null)
      : null;
    const ownerName = owner?.identifier ?? null;
    extra.owner = ownerName;
    if (config.dryRun) {
      dryRunSeen.add(record.deadLink(row, wsId));
      log("watchdog: would clear a link to a closed workspace (dry run)", extra);
      return;
    }
    let result;
    try {
      result = await clearLink(api, full);
    } catch (err) {
      // Tried again a stall window later, up to WATCHDOG_MAX_NUDGES times.
      const key = record.deadLinkFail(row, wsId);
      const count = (records.get(key)?.count ?? 0) + 1;
      records.set(key, { count, at: now() });
      state.touch();
      const giveUp = count >= config.watchdogMaxNudges;
      log.warn(`watchdog: couldn't clear a link to a closed workspace${giveUp ? "; leaving it to you (`pch workspace`)" : ""}`, {
        ...extra,
        attempt: count,
        error: err.message,
      });
      return;
    }
    records.set(record.deadLink(row, wsId), { count: 1, at: now() });
    state.touch();
    if (!result.ok) {
      log.warn("watchdog: Paperclip kept the link to a closed workspace; `pch workspace` says why", extra);
      return;
    }
    stats.deadLinks += 1;
    log("watchdog: cleared a link to a closed workspace; the next run gets a new isolated one", extra);

    // Restart the assignee only when its last run failed on this link: nothing
    // retries a setup failure. Anything else starts as it would have. A blocked
    // issue, or one in review, waits for your decision.
    if (!failed || !RESTARTABLE.has(full.status)) return;
    const agent = await agentFor(assignee, agents).catch(() => null);
    if (!agent || asleep(agent)) return;
    await nudge(
      full,
      record.deadLinkNudge(row, wsId),
      agent,
      `this issue was linked to ${ownerName ? `${ownerName}'s workspace` : "a workspace"}, which is closed, so Paperclip failed ` +
        `every run at setup. The watchdog cleared the link: your next run gets a new isolated workspace. Please continue this issue.`,
      { reason: "closed workspace link", workspace: wsId },
    );
  }

  // ---------------------------------------------------------------- 9. scheduled workspaces

  // List rows don't carry workspacePendingSelection, so only quiet todo issues
  // touched in the last day are read in full: that is where an agent leaves one.
  async function checkScheduledWorkspaces(companyId, agents) {
    const issues = (await listIssues(api, companyId, "todo")).filter(
      (i) => candidate(i) && now() - ts(i.updatedAt) < DAY_MS,
    );
    await mapLimit(issues, CONCURRENCY, async (issue) => {
      try {
        const full = await api.request("GET", `/api/issues/${issue.id}`).catch(() => null);
        if (!full?.workspacePendingSelection || full.status !== "todo" || !full.assigneeAgentId) return;
        const agent = await agentFor(full.assigneeAgentId, agents).catch(() => null);
        if (!agent || asleep(agent)) return;
        const runs = await api.request("GET", `/api/issues/${issue.id}/runs`).catch(() => []);
        if ((Array.isArray(runs) ? runs : []).some(activeOn(issue.id))) return;
        if (await hasPendingWake(full, runs, agents)) return;
        if (await waitsOnBoard(full, "9", "scheduled-workspace nudge")) return;
        await nudge(
          full,
          record.scheduledWorkspace(full),
          agent,
          "the workspace you scheduled for this issue applies from this run: you are on a new branch of your own. Please continue this issue.",
          { reason: "scheduled workspace" },
        );
      } catch (err) {
        log.warn("watchdog: scheduled workspace check failed", { issue: issue.identifier ?? issue.id, error: err.message });
      }
    });
  }

  // ---------------------------------------------------------------- 10. stranded question cards

  // Every open issue's cards, once per stall window per company: a card that
  // waits less than that isn't routed anyway, and each issue costs a request.
  async function checkQuestions(companyId, agents) {
    const last = questionScanAt.get(companyId);
    if (last && now() - last < stallMs) return;
    questionScanAt.set(companyId, now());
    const issues = await listIssues(api, companyId, QUESTION_STATUSES);
    const pending = new Map(); // card id → { card, issue }
    await mapLimit(issues, CONCURRENCY, async (issue) => {
      try {
        for (const card of await pendingCards(api, issue.id)) pending.set(card.id, { card, issue });
      } catch (err) {
        log.debug("watchdog: couldn't read an issue's cards", { issue: issue.identifier ?? issue.id, error: err.message });
      }
    });
    await settleRoutedCards(companyId, pending);
    for (const { card, issue } of pending.values()) {
      const key = record.question(card);
      if (records.has(key) || dryRunSeen.has(key)) continue;
      if (!strandedCard(card, issue) || now() - ts(card.createdAt) < stallMs) continue;
      try {
        await routeCard(companyId, card, issue, agents);
      } catch (err) {
        log.warn("watchdog: routing a question card failed", { issue: issue.identifier ?? issue.id, card: card.id, error: err.message });
      }
    }
    if (config.watchdogPausedAddresseeCards) await answerPausedAddressees(companyId, pending, agents);
  }

  // Cards an agent asked the board because the teammate it needed was paused (Paperclip
  // refuses a card addressed to a paused agent): "Who can rule while Gilfoyle is paused?".
  // Once that teammate is back (resumed since the card was saved, not paused now, its
  // resume settled), the board's answer is always the same, so the watchdog gives it:
  // ask them directly, with a card addressed to them (which 10 routes if Paperclip doesn't
  // deliver it). Answering wakes the issue's assignee with it. Once per card; only a card
  // whose every question takes a typed answer, anything else is logged and left to you.
  async function answerPausedAddressees(companyId, pending, agents) {
    const candidates = [...pending.values()].filter(({ card }) =>
      !card.addresseeAgentId && !card.addresseeUserId && card.createdByAgentId && ts(card.createdAt) && now() - ts(card.createdAt) >= stallMs &&
      !records.has(record.pausedAddressee(card)) && !dryRunSeen.has(record.pausedAddressee(card)));
    if (!candidates.length) return;
    let lifecycle = null; // agentId → { pausedAt, resumedAt } (ms), read once, only when there is a candidate
    for (const { card, issue } of candidates) {
      const who = issue.identifier ?? issue.id;
      const teammate = pausedAddressee(card, agents);
      if (!teammate || asleep(teammate) || resumes.settling(teammate.id)) continue;
      // Paused when the card was saved, and resumed since: the latest pause before it, the
      // latest resume after it.
      lifecycle ??= await pausesAndResumes(companyId);
      const seen = lifecycle?.get(teammate.id);
      if (!seen?.pausedAt || !seen.resumedAt || !(seen.pausedAt <= ts(card.createdAt) && seen.resumedAt > ts(card.createdAt))) continue;
      const key = record.pausedAddressee(card);
      const asker = agents.get(card.createdByAgentId)?.name ?? "the asker";
      const text =
        `${teammate.name} is running again: ${teammate.name} was paused when you asked. Ask ${teammate.name} directly, with a card addressed to ${teammate.name}.` +
        `\n\n${WATCHDOG_SIGNATURE}`;
      const body = typedAnswers(card, text);
      const extra = { issue: who, card: card.id, asker, teammate: teammate.name, question: cardText(card, 120) };
      if (!body) {
        records.set(key, { count: 1, at: now(), left: true });
        state.touch();
        log("watchdog: a card the board got because its teammate was paused takes no typed answer; left to you", extra);
        continue;
      }
      if (config.dryRun) {
        dryRunSeen.add(key);
        log("watchdog: would answer a card the board got because its teammate was paused (dry run)", extra);
        continue;
      }
      records.set(key, { count: 1, at: now() });
      state.touch();
      try {
        await api.request("POST", `/api/issues/${issue.id}/interactions/${card.id}/respond`, body);
      } catch (err) {
        log.warn("watchdog: couldn't answer a card the board got because its teammate was paused; left to you", { ...extra, error: err.message });
        continue;
      }
      stats.pausedAddressees = (stats.pausedAddressees ?? 0) + 1;
      log("watchdog: answered a card the board got because its teammate was paused", extra);
    }
  }

  // Each agent's latest pause and resume in Paperclip's activity log ("agent.paused",
  // "agent.resumed"), in ms: agentId → { pausedAt, resumedAt }; null when Paperclip doesn't
  // answer.
  async function pausesAndResumes(companyId) {
    const rows = await api.request("GET", `/api/companies/${companyId}/activity?entityType=agent&limit=500`).catch(() => null);
    if (!Array.isArray(rows)) return null;
    const out = new Map();
    for (const row of rows) {
      const field = row?.action === "agent.paused" ? "pausedAt" : row?.action === "agent.resumed" ? "resumedAt" : null;
      if (!field || !row.entityId || !ts(row.createdAt)) continue;
      const entry = out.get(row.entityId) ?? {};
      entry[field] = Math.max(entry[field] ?? 0, ts(row.createdAt));
      out.set(row.entityId, entry);
    }
    return out;
  }

  async function routeCard(companyId, card, issue, agents) {
    const who = issue.identifier ?? issue.id;
    const addressee = await agentFor(card.addresseeAgentId, agents).catch(() => null);
    // A paused agent can't answer either way; it's routed once it's back.
    if (!addressee || asleep(addressee)) return;
    const runs = await api.request("GET", `/api/issues/${issue.id}/runs`).catch(() => []);
    if (addresseeReached(card, runs)) return;
    const asker = card.createdByAgentId ? await agentFor(card.createdByAgentId, agents).catch(() => null) : null;
    const key = record.question(card);
    const { title, description } = relayIssue({ card, source: issue, askerName: asker?.name, addresseeName: addressee.name });
    const logExtra = { issue: who, card: card.id, addressee: addressee.name, asked: card.createdAt, question: cardText(card, 120) };
    if (config.dryRun) {
      dryRunSeen.add(key);
      log("watchdog: would route a question card to its addressee (dry run)", logExtra);
      return;
    }
    const body = { title, description, assigneeAgentId: addressee.id, status: "todo" };
    if (issue.projectId) body.projectId = issue.projectId;
    if (issue.priority) body.priority = issue.priority;
    const base = { count: 1, companyId, sourceId: issue.id, source: who, relayId: null, relay: null };
    // Recorded before the request: if Paperclip created the issue but the answer
    // was lost, a second scan must not create another one.
    records.set(key, { ...base, at: now() });
    state.touch();
    let created;
    try {
      created = await api.request("POST", `/api/companies/${companyId}/issues`, body);
    } catch (err) {
      // Certainly not created: try again next scan. Otherwise it may exist, so leave it to you.
      if (err.neverSent || (err.status >= 400 && err.status < 500)) records.delete(key);
      else log.warn("watchdog: creating a question card's issue may have failed; not retried", { ...logExtra, error: err.message });
      state.touch();
      throw err;
    }
    records.set(key, { ...base, at: now(), relayId: created?.id ?? null, relay: created?.identifier ?? null });
    state.touch();
    stats.questions += 1;
    log("watchdog: routed a question card to its addressee", { ...logExtra, relay: created?.identifier ?? created?.id });
  }

  // Is the card still pending? Read from its own issue, so a scan that missed
  // the issue (a failed read, or an issue moved to backlog) can't settle it.
  // null when Paperclip can't tell.
  async function cardStillPending(sourceId, cardId) {
    try {
      return (await pendingCards(api, sourceId)).some((c) => c.id === cardId);
    } catch {
      return null;
    }
  }

  // Close the issues that routed a card once the card is no longer pending.
  // A routed issue closed while its card still waits is left alone: the
  // addressee decided not to answer (or left it to the board), logged once.
  async function settleRoutedCards(companyId, pending) {
    for (const [key, r] of records.entries()) {
      if (!key.startsWith("question:") || r?.companyId !== companyId || !r.relayId || r.settled) continue;
      const cardId = key.slice("question:".length);
      const waiting = pending.has(cardId) || (r.sourceId ? await cardStillPending(r.sourceId, cardId) : true);
      if (waiting === null) continue;
      const relay = await api.request("GET", `/api/issues/${r.relayId}`).catch((err) => (err.status === 404 ? { gone: true } : null));
      if (!relay) continue;
      const closed = relay.gone || relay.status === "done" || relay.status === "cancelled";
      if (waiting) {
        if (closed && !r.leftOpen) {
          records.set(key, { ...r, leftOpen: true, at: now() });
          state.touch();
          log("watchdog: the addressee closed its question issue without answering the card; left to you", {
            issue: r.source,
            relay: r.relay,
            card: cardId,
          });
        }
        continue;
      }
      if (closed) {
        records.set(key, { ...r, settled: true, at: now() });
        state.touch();
        continue;
      }
      // The agent may be finishing up on it: let that run end first.
      if (relay.executionRunId || relay.checkoutRunId) continue;
      if (config.dryRun) {
        log("watchdog: would close a question issue whose card is settled (dry run)", { issue: r.source, relay: r.relay });
        continue;
      }
      try {
        await api.request("PATCH", `/api/issues/${r.relayId}`, {
          status: "done",
          comment: `The card on ${r.source} is no longer waiting (answered, withdrawn or expired), so this issue is closed.\n\n${WATCHDOG_SIGNATURE}`,
        });
      } catch (err) {
        if (!pausedRefusal(err)) throw err;
        continue;
      }
      records.set(key, { ...r, settled: true, at: now() });
      state.touch();
      log("watchdog: closed a question issue whose card is settled", { issue: r.source, relay: r.relay });
    }
  }

  // ---------------------------------------------------------------- 14. cancelled blockers

  // True when the issue is blocked by a cancelled issue (whether or not a nudge
  // went out now), so the blockers-done check doesn't look at it.
  async function cancelledBlockers(issue, diag, agents) {
    const blockers = Array.isArray(diag?.blockers) ? diag.blockers : [];
    const cancelled = blockers.filter((b) => b?.status === "cancelled");
    if (!cancelled.length) return false;
    const names = cancelled.map((b) => b.identifier ?? b.id);
    const key = record.cancelledBlocker(issue, [...names].sort());
    // Once: the agent decides, and an issue it keeps blocked on purpose isn't nagged.
    if ((records.get(key)?.count ?? 0) > 0 || dryRunSeen.has(key)) return true;
    const agent = await agentFor(issue.assigneeAgentId, agents).catch(() => null);
    if (!agent || asleep(agent)) return true;
    const runs = await api.request("GET", `/api/issues/${issue.id}/runs`).catch(() => []);
    if ((Array.isArray(runs) ? runs : []).some(activeOn(issue.id))) return true;
    if (await hasPendingWake(issue, runs, agents)) return true;
    if (await waitsOnBoard(issue, "14", "cancelled-blocker nudge")) return true;
    const why = [];
    for (const b of cancelled.slice(0, 3)) {
      const comments = await api.request("GET", `/api/issues/${b.id}/comments?order=desc&limit=1`).catch(() => []);
      const last = Array.isArray(comments) ? comments[0] : null;
      why.push(last?.body ? `${b.identifier ?? b.id}'s last comment:\n\n${quote(last.body)}` : `${b.identifier ?? b.id} has no comment saying why.`);
    }
    const list = names.join(", ");
    const one = names.length === 1;
    await nudge(
      issue,
      key,
      agent,
      `this issue is blocked by ${list}, which ${one ? "was" : "were"} cancelled. Paperclip never counts a cancelled blocker ` +
        `as resolved, so this issue stays blocked until its "Blocked by" changes, and nothing else will wake you for it.\n\n` +
        `${why.join("\n\n")}\n\n` +
        `Please decide. If that work landed elsewhere or isn't needed any more, remove ${list} from this issue's "Blocked by" ` +
        `(add whatever replaced ${one ? "it" : "them"}, if anything) and continue. If this issue still needs it, say so in a comment ` +
        `and ask for a replacement blocker.`,
      { reason: "cancelled blocker", blockers: list },
    );
    return true;
  }

  // ---------------------------------------------------------------- 11. CI runs agents wait on

  // The issue's runs, without those Paperclip cancelled before they started.
  const startedRuns = (runs) => (Array.isArray(runs) ? runs : []).filter((r) => !refused(r) && !cancelledAtHandOff(r));

  const ciRunsCheck = createCiRunsCheck({
    ctx, records, state, stats, dryRunSeen, record, github, agentFor, nudge, hasPendingWake, startedRuns,
    noteToBoard: (companyId, text, extra) => noteToBoard(ctx, companyId, text, extra),
    heldScanSoon: (companyId) => pausedHolds.scanSoon(companyId),
  });

  // ---------------------------------------------------------------- 21. agents that wake themselves

  const selfWakeCheck = createSelfWakeCheck({
    ctx, records, state, stats, dryRunSeen, agentFor,
    noteToBoard: (companyId, text, extra) => noteToBoard(ctx, companyId, text, extra),
  });

  // ---------------------------------------------------------------- 12, 13. issues waiting on your review

  const boardHeld = createBoardHeldCheck({ ctx, records, state, stats, dryRunSeen, record, agentFor, quiet, startedRuns });

  // ---------------------------------------------------------------- 18. holds from a pause

  // 22. Holds behind runs that never started, and reports of holds behind runs that did:
  // handed over by 18's scan, which reads every held issue once per stall window.
  const unstartedHolds = createUnstartedHoldCheck({ ctx, records, state, stats, dryRunSeen, record, agentFor, nudge, ciHold, wakeGuard });
  const pausedHolds = createPausedHoldCheck({ ctx, records, state, stats, dryRunSeen, record, agentFor, resumes, otherHolds: unstartedHolds });

  // ---------------------------------------------------------------- 23. back at your approval stage after your merge

  // Needs GitHub (the PRs) and your login (whose merge it was).
  const mergedApprovals = config.watchdogApproveMerged && github && config.ownerLogin
    ? createMergedApprovalCheck({ ctx, state, records, stats, dryRunSeen, github, decisions: createDecisions(ctx, { github }) })
    : null;

  // ---------------------------------------------------------------- 19. PRs ready to queue

  const readyCheck = createReadyCheck({ ctx, records, state, stats, dryRunSeen, record, github });

  async function tick() {
    const started = now();
    let failure = null;
    // Paperclip itself unreachable (not running, restarting, the wrong address):
    // every other check would fail the same way, so the rest of the tick is
    // skipped and the log says so once, not once per check and company.
    let unreachable = false;
    // One check failing (a listing Paperclip refused, say) skips only that check for
    // that company: the others still run, and the tick says what failed.
    const run = async (name, companyId, fn) => {
      if (unreachable) return;
      try {
        await reads.within(name, fn);
      } catch (err) {
        failure ??= `${name}: ${err.message}`;
        if (err?.code === "network") {
          unreachable = true;
          log.warn("watchdog: cannot reach Paperclip; skipping the rest of this tick", { check: name, company: companyId, error: err.message });
          return;
        }
        log.warn("watchdog: a check failed this tick", { check: name, company: companyId, error: err.message });
      }
    };
    reads.begin();
    try {
      const { companyIds = [] } = await ctx.identity();
      boot = hostBoot.observe();
      resumes.startTick();
      for (const companyId of companyIds) {
        if (unreachable) break;
        let listed = true;
        const list = await companyAgents(api, companyId).catch(() => {
          listed = false;
          return [];
        });
        const agents = new Map(list.map((a) => [a.id, a]));
        // Without the agents' statuses a pause or resume can't be told: wait for the next tick.
        // Pauses for a usage limit first, then resumes, which the resume sweep then sees.
        if (config.watchdogLimitPause && listed) await run("usage limits", companyId, () => limits.check(companyId, agents));
        if ((config.watchdogResumeSweep || config.watchdogResumeSettleMin) && listed) {
          await run("resume sweep", companyId, () => resumes.check(companyId, agents, started));
        }
        if (listed) await run("stuck pauses", companyId, () => stuckPauses.check(companyId, agents));
        if (config.watchdogDetachedRuns) await run("lost runs", companyId, () => detachedRuns.check(companyId, agents));
        if (config.watchdogClearDeadLinks) {
          await run("dead links", companyId, () => checkDeadLinks(companyId, agents));
          await run("scheduled workspaces", companyId, () => checkScheduledWorkspaces(companyId, agents));
        }
        // Before the checks that comment: a comment waits behind such a hold too.
        await run("paused-run holds", companyId, () => pausedHolds.check(companyId, agents));
        await run("unstarted-hold follow-ups", companyId, () => unstartedHolds.followUp(companyId, agents));
        await run("blocked issues", companyId, () => checkBlocked(companyId, agents));
        await run("restore guards", companyId, () => ciRunsCheck.settleGuards(companyId));
        await run("hand-offs", companyId, () => checkHandOffs(companyId, agents));
        if (config.watchdogRouteQuestions) await run("question cards", companyId, () => checkQuestions(companyId, agents));
        await run("waiting on you", companyId, () => boardHeld.check(companyId, agents));
        if (mergedApprovals) await run("approvals after a merge", companyId, () => mergedApprovals.check(companyId));
        if (config.watchdogCiRuns) await run("CI runs", companyId, () => ciRunsCheck.check(companyId, agents));
        if (config.watchdogStagesWipe) await run("review stages", companyId, () => stagesCheck.check(companyId, agents));
        if (config.watchdogReportReadyToMerge) await run("ready to queue", companyId, () => readyCheck.check(companyId, agents));
        if (config.watchdogWorktreeLinks) await run("worktree links", companyId, () => worktreeLinks.check(companyId));
        if (config.watchdogSelfWakes) await run("self-wakes", companyId, () => selfWakeCheck.check(companyId, agents));
      }
      stats.lastError = failure;
    } catch (err) {
      stats.lastError = err.message;
      throw err;
    } finally {
      resumes.endTick(started);
      stats.ticks += 1;
      stats.lastTickAt = new Date(started).toISOString();
      stats.lastTickMs = now() - started;
      stats.lastTick = reads.end();
      state.save();
    }
  }

  let loop = null;
  return {
    tick,
    stats,
    start() {
      log("watchdog on", {
        everySec: config.watchdogIntervalSec,
        stallSec: config.watchdogStallSec,
        maxNudges: config.watchdogMaxNudges,
        healFailedFinalize: config.watchdogHealFailedFinalize,
        retryDeferred: config.watchdogRetryDeferred,
        releaseHolds: config.watchdogReleaseHolds,
        keepHoldsForCi: config.watchdogKeepHoldsForCi,
        clearDeadLinks: config.watchdogClearDeadLinks,
        routeQuestions: config.watchdogRouteQuestions,
        pausedAddresseeCards: config.watchdogRouteQuestions && config.watchdogPausedAddresseeCards,
        detachedRuns: config.watchdogDetachedRuns,
        cancelDetachedRuns: config.watchdogDetachedRuns && config.watchdogCancelDetachedRuns,
        boardCancelledHolds: config.watchdogReleaseHolds && config.watchdogBoardCancelledHolds,
        stuckPauseFix: Boolean(config.watchdogStuckPauseFix),
        approveMerged: config.watchdogApproveMerged ? (mergedApprovals ? true : "off: needs a GitHub token and GITHUB_OWNER_LOGIN") : false,
        ciRuns: config.watchdogCiRuns ? (github ? true : "off: no GitHub token (GITHUB_TOKEN or GITHUB_TOKEN_FILE)") : false,
        ciRerunJobs: config.watchdogCiRerunJobs || null,
        secondGates: config.secondGates.map((g) => `${g.repo} ${g.workflow}: ${g.context}`),
        ciBackstopMin: config.watchdogCiRuns && github ? config.watchdogCiBackstopMin || "off" : null,
        deliverAnswers: config.watchdogDeliverAnswers,
        returnEscalatedReviews: config.watchdogReturnEscalatedReviews,
        cancelledBlockers: config.watchdogCancelledBlockers,
        limitPause: config.watchdogLimitPause
          ? { adapters: [...RECOGNISERS.keys()], graceMin: config.watchdogLimitResumeGraceMin, codexTimeZone: config.watchdogLimitTimeZone || localZone(), notifyIssue: config.watchdogNotifyIssue || null }
          : false,
        stagesWipe: config.watchdogStagesWipe ? (github ? true : "on, without the open-PR part: no GitHub token") : false,
        reportReadyToMerge: config.watchdogReportReadyToMerge ? (github ? true : "off: no GitHub token (GITHUB_TOKEN or GITHUB_TOKEN_FILE)") : false,
        worktreeLinks: config.watchdogWorktreeLinks,
        selfWakes: config.watchdogSelfWakes,
        resumeSweep: config.watchdogResumeSweep,
        // Runs at once per agent, for the sweep's restores and 6's nudges.
        runsPerAgent: config.watchdogResumeSweepLimit || "the agent's maxConcurrentRuns",
        resumeSettleMin: config.watchdogResumeSettleMin,
      });
      loop = every("watchdog", config.watchdogIntervalSec, 5_000, tick, log);
    },
    async stop() {
      await loop?.stop();
    },
  };
}
