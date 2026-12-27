# The `pch` commands

`pch <command>` runs a throwaway container next to the service (`docker compose run --rm helper <command>`). The exception is `pch update`, which runs on the host, because the container can't pull its own image. `pch` on its own prints the list of commands.

| Command | What it does |
|---|---|
| `pch status` | What the service is doing, its last checks and counts (for the watchdog, what its last check cost: requests to Paperclip, its slowest parts and kinds of request; see [how long a check takes](watchdog.md#how-long-a-check-takes)), Paperclip's version and build commit, and when the key expires. Then the all-time figures: what the helper has done since it was first started (agents woken, holds released, decisions relayed, …), roughly how much hand work that saved, how many warnings and errors it has logged, and the latest ten (`--clear-problems` clears those). See [all-time figures](#all-time-figures-in-pch-status) and [colour](#colour-and-spacing-in-pch-status). |
| `pch check [ISSUE \| CI-RUN]` | Who the key belongs to, its companies and prefixes. With an issue, its stage, current participant, and whether a merge would approve it. With `RELAY_FIX_CONFLICTS` on, also whether the GitHub token (`GITHUB_TOKEN`, or the one in `GITHUB_TOKEN_FILE`) can read each repository: it lists the open PRs and reads the oldest on its own, as the conflict sweep does. With `CI_SECOND_GATES` set, also whether it can read each of those repositories' commit statuses. With a GitHub Actions run instead of an issue (its URL, or its id), only how the helper reads that run: not finished, green or red, with its [second gate](watchdog.md#a-second-gate-on-a-run) and the newer run that replaced it. |
| `pch why ISSUE` | Why nobody is working on an issue, and what to do about it: Paperclip's own diagnosis (wakes, blockers, workspace clean-ups, runs and leases, recovery), then a recommendation. `--prompt` prints it all as a prompt for an LLM chat. |
| `pch blocked` | Why each blocked issue is blocked, which issues the chains of blocked issues end at and what those wait on, and every question card that is waiting. See [`blocked`](#blocked-what-the-blocked-issues-wait-on). |
| `pch ready` | The PRs ready to queue, in queue order: issues at your approval stage with every earlier stage done, whose PR is open, not a draft and clean on GitHub (no conflict, required checks green). Then the issues at your approval that aren't ready, and why. Read-only; needs a GitHub token. See [the watchdog](watchdog.md#19-prs-ready-to-queue). |
| `pch approve ISSUE [comment]` | Approves an issue whose approval is waiting on you. An issue Paperclip **blocked** (its agent's disposition repairs ran out, say) whose PR has merged goes back to its approval stage first, with a comment saying why, and is approved there when that stage waits on you; it needs the GitHub token to check the PR, and refuses, changing nothing, while a PR of the issue is open, the issue is held or has an open blocker, or it has no review stages. From 1.26.0 only the issue's own PRs count (a work product, its title or its workspace branch), as for [watchdog 23](watchdog.md#23-issues-back-at-your-approval-stage-after-your-merge): another issue's PR that a comment mentions neither stops the approval nor stands in for the merge, though an open PR that names no other issue still stops it. With no merged PR of its own, it refuses and names the merged ones its comments mention, so that you can check them and approve the issue in Paperclip. It refuses otherwise. |
| `pch changes ISSUE comment` | Requests changes. The comment is required and becomes the brief. |
| `pch comment ISSUE text` | Comments as you, which wakes the assignee. |
| `pch answer ISSUE CARD text` | Answers a question card as you, as the card's form would: `CARD` is its id or the start of it. A card with one question only: an option whose label (or id) is the text, else the text as a typed answer when the question takes one. Without a matching card it lists the pending ones. Quote the text to keep its spacing exactly. |
| `pch release ISSUE [--apply] [--outcome …]` | Releases an execution hold whose run can't prove it stopped, so messages and Interrupt stay saved behind it. It previews unless you pass `--apply`. See [`release`](#release-a-hold-messages-cant-clear). |
| `pch recover ISSUE [--apply]` | Restores a recovery action Paperclip left to you that its UI offers no action for: a disposition repair that ran out of attempts (`unchanged_source_state_exhausted`), shown on the Decisions page with only *Open task*. It previews unless you pass `--apply`. See [`recover`](#recover-a-recovery-action-paperclips-ui-cant-act-on). |
| `pch workspace ISSUE [--apply]` | Gives an issue linked to a closed workspace, or to another issue's live one, a new isolated workspace. It previews unless you pass `--apply`. See [`workspace`](#workspace-an-issue-linked-to-the-wrong-workspace). |
| `pch worktrees [--apply] [--verbose]` | Closes the execution workspaces of finished issues, so Paperclip removes their git worktrees from disk. It previews unless you pass `--apply`, says why it leaves each of the others, with its folder, and `--verbose` also lists the workspaces of open and recently finished issues. See [`worktrees`](#worktrees-finished-issues-worktrees-still-on-disk). |
| `pch worktrees --links [--retry]` | The issues whose every run fails at setup because Paperclip can't follow their worktrees' git links (`workspace_validation_failed`, `source_registration_unproven`), grouped by project checkout, with the commands that repair the links on Paperclip's host. `--retry`, once you've run them, comments on each issue still parked that way and reports its next run. See [`worktrees --links`](#worktrees---links-every-run-fails-at-setup-on-relative-worktree-links). |
| `pch usage [--days N] [--agent NAME]` | Where the tokens go: per agent, its runs, tokens, cost, model and effort, what woke it, and the agents worth a look (one that polls, one that keeps failing, one using most of its provider's tokens). Read-only. See [`usage`](#usage-where-the-tokens-go). |
| `pch costs` | Previews what cost sync would post, by agent and by project, and what it does to budgets. Runs that will land under *Unattributed* because their issue is in no project are named by issue. |
| `pch costs --sessions` | Checks whether resumed sessions report cumulative costs (see [Compatibility](../README.md#compatibility)). |
| `pch costs --audit [--days N]` | Checks the cost figures of the last N days (default 7): tokens, reported cost, what the tokens cost at list price, what cost sync posts, and duplicates. Changes nothing. See [cost sync](cost-sync.md#checking-the-figures). |
| `pch costs --compare-days N` | The last N days against the N days before, each costed as cost sync posts it now and as it did before 1.12: how much of a change is usage, and how much the new costing. Changes nothing; after `--audit`, both. See [cost sync](cost-sync.md#comparing-two-periods). |
| `pch costs --retry-skipped` | Lists the runs cost sync skipped and why, and queues those Paperclip rejected to be posted again on the service's next pass. See [cost sync](cost-sync.md#when-paperclip-rejects-a-cost-event). |
| `pch models` | Every agent's adapter (`runner:claude`, `runner:codex`, … for an agent on the Paperclip Runner), model, effort and status. A paused agent also shows why, as far as Paperclip says: its holds (`manual`, `budget`, …, or `no hold`), a pause or resume Paperclip hasn't finished (`still pausing`), and since when: `paused (no hold, still pausing, since 2026-01-15 09:30 UTC)` is an agent whose resume can't take effect yet ([watchdog 16](watchdog.md#a-resume-that-doesnt-take-effect)). |
| `pch set-model FROM TO [--apply]` | Moves every agent on model `FROM` to `TO`. It previews unless you pass `--apply`. |
| `pch run` | Runs the service in the foreground, as its container does. It refuses to start while another helper is running on the same data directory (see [Troubleshooting](troubleshooting.md)). You don't need it with the installer's setup: the service already runs in its own container. |
| `pch login`, `pch revoke` | Create the helper's key; revoke and delete it. |
| `pch secret` | Prints a random webhook secret. |
| `pch update` | Updates the helper to the latest release of its major version, and restarts it (see [Upgrading](install.md#upgrading)). It doesn't update Paperclip. |
| `pch version`, `pch help` | Version, and this list. `pch <command> --help` prints that command's usage. |

Options work the same for every command. A value can follow its option or be joined to it: `--days 7` and `--days=7`. An option the command doesn't have stops it with its usage line, so a typo never runs a command without what you meant, or posts the option as part of a comment. A comment's text is the rest of the words, or one quoted argument; a `--` within it stays. To start it with `--`, put a bare `--` before it: `pch comment ACM-1 -- --force is fine here` (PowerShell drops a bare `--`, so there write `'--'`). A quoted phrase works too, as long as it has a space: `pch comment ACM-1 "--force is fine here"`.

## Colour and spacing in `pch status`

`pch status` puts a blank line between its sections (the service, relay, watchdog, cost sync, all-time figures, Paperclip) and around the whole. On a terminal it is in colour:

| Colour | For |
|---|---|
| Green | A running service, and each component that is on. |
| Yellow | A component that is off, a dry run, issues stuck behind a deferred wake, unpriced models, a key that expires within 30 days, warnings, and slow timings. |
| Red | A stopped service, `Last error` lines, failed deliveries, errors, an expired key, and very slow timings. |

Timings: the watchdog's last check is green below half of `WATCHDOG_INTERVAL_SEC`, yellow from there, red past the whole interval (it then delays the next check). A part of the check is yellow from a sixth of the interval and red from half. A kind of request is yellow from 250 ms on average and red from 1 s; its longest, from 1 s and 5 s. A last check long overdue (three times the interval, or the last check's own time when longer) is yellow, and red at ten times.

There is no colour when the output goes to a file or a pipe, with `NO_COLOR` set, or with `TERM=dumb`; `FORCE_COLOR=1` turns it on anywhere.

## All-time figures in `pch status`

The service keeps a small file, `data/metrics.json`, beside its state file. Every heartbeat (30 seconds) it adds this run's counts to the totals the file held when it started, so the figures carry over restarts and upgrades (the `data/` folder is the container's mounted volume). It also counts every warning and error it logs and keeps the latest ten, with what each was about (issue, check, error).

```text
All time (since 2026-10-01 09:12 UTC, 12 starts, 1.11.0 → 1.13.0):
  Kept things moving: 219 actions, about 28 h of hand work saved (a rough guess per action).
       142  stalled agents woken (61 of them finished CI runs reported)
        61  merges and approvals recorded as your decision
        12  change requests relayed to an agent
         4  holds released
  Relay: 230 GitHub events handled, 3 failed.
  Watchdog: 18,203 checks run.
  Cost sync: 1,204 run costs posted ($312.40).
  Problems: 23 warnings, 2 errors. The latest 2, newest last:
    2026-10-24 15:02  warn   watchdog: issue check failed (issue ACM-12, error timeout)
    2026-10-24 16:10  ERROR  relay: failed (error Paperclip answered 502)
```

"Hand work saved" multiplies each count by a rough guess at the minutes it would take you to notice the stall, find why and do it by hand (10 for an agent woken, 15 for a hold released, 3 for a decision relayed, …; the list is `COUNTERS` in `src/metrics.mjs`). It's for a sense of scale, not a measurement. A helper killed outright loses at most one heartbeat's counts. Delete `data/metrics.json` to start the figures again.

`pch status --clear-problems` clears the warnings and errors and leaves the counts alone: once you've dealt with what they were about (a Paperclip outage, say), the list shows only what is new. It prints how many it cleared and changes nothing else. It works with the service running: the service drops its own copy at its next heartbeat (within 30 seconds), keeping anything it logged after the clear. From then on the line reads `Problems since they were cleared 2026-11-24 10:40 UTC: 0 warnings, 0 errors.` A watchdog or cost-sync `Last error` above is the last check's own, and goes by itself after a check that succeeds.

## `blocked`: what the blocked issues wait on

A board full of blocked issues is hard to read in Paperclip. Most are blocked by other issues, which are blocked by others in turn, and the issue at the bottom of the chain is in review or in progress, so the list of blocked issues never leads you to it. Paperclip's **Decisions** page shows only reviews waiting on you, and no question card. `pch blocked` reads it all at once:

```text
$ pch blocked
ACM: 96 blocked issues
  95 wait on other open issues. Those chains end at 13 issues:
    ACM-479    in_review    Carla          holds 31  ← a question card to Gilfoyle, 30 h old, never delivered (routed to ACM-530)
    ACM-517    in_review                   holds 12  ← its approval is waiting on you (Decisions)
    ACM-284    in_review    Monica         holds 9   ← review by Monica
    …
  1 blocked by their agent with no blocking issue linked. These wait on someone, often you:
    ACM-490    Carla          "Which signing certificate should the installer use?"
    `pch why ISSUE` for each, then answer in a comment.

  8 question cards addressed to an agent that isn't the issue's assignee. Paperclip never wakes that agent for them:
    ACM-413    Carla → Gilfoyle         2 days   routed to ACM-529
      ACM-413 is implemented at 0123abc (PR #130), but verification is red. Please route…
    …
```

- **Waiting on other open issues:** each chain is followed to the issues that aren't blocked themselves. `holds` counts the blocked issues waiting on each one, directly or not, and the arrow says what that issue waits on: a question card and who it's for, your approval, a reviewer, or a run.
- **Every blocker done, a failed workspace clean-up, parked by recovery, held for reconciliation:** the watchdog's cases, listed with what happens next.
- **Blocked by the agent with no blocking issue linked:** the agent's own note, usually a question. These are the ones most likely waiting on you.
- **Question cards addressed to an agent that isn't the assignee:** Paperclip cancels the wake such a card sends, so nobody sees it ([the watchdog, 10](watchdog.md#10-question-cards-addressed-to-a-teammate)). Each line says whether the watchdog has routed it, and to which issue.
- **Other question cards:** for you, a board user, a person, or anyone.

It reads only, and looks at every open issue's cards, so on a large company it takes a few seconds.

## `usage`: where the tokens go

When a subscription runs out sooner than it should, the question is which agent spent it, and on what. `pch usage` reads each agent's runs over the last 7 days (`--days N`), or one agent's (`--agent NAME`), and changes nothing:

```text
Usage over the last 7 days

Agent  Runs  Failed  Input  Cached  Output      Cost  Model              Effort
Carla   100       0  10.0M  100.0M    500k  $1234.56  claude-opus-4-7    high
Cody     10       6   406k    4.0M     20k         -  gpt-5.4            medium
Rex      10       0   200k    2.0M     20k         -  claude-sonnet-4-6  -

What woke them:
  Carla: issue_commented 50 (50%), issue_monitor_due 40 (40%), issue_blockers_resolved 10 (10%)
  Cody: issue_commented 6 (60%), issue_assigned 4 (40%)
  Rex: execution_review_requested 10 (100%)

Worth a look:
  - Carla polls: 40% of its runs (40 of 100) were its own monitor's wakes. Tell it to name the run it waits on and end its run; the watchdog wakes it when the run finishes.
  - Cody: 60% of its runs failed (6 of 10). Its runs' errors say why; `pch why` helps on one of its issues.
```

- **Runs and tokens** come from each agent's finished runs (`GET /api/companies/:id/heartbeat-runs?agentId=…`, its latest 1000; the report says when that cut the window short). Input is fresh input, cached input its own column, as Paperclip records them; for Codex, whose input included its cache hits on Paperclip releases before late October 2026, the cached part is taken out of the input.
- **Cost** is what Paperclip records per agent for the period (`/costs/by-agent`): $0 for subscription runs unless [cost sync](cost-sync.md) posts their API-equivalent cost. If Paperclip won't give the costs, the report says so.
- **What woke them** is each run's wake reason: `issue_monitor_due` (its own Paperclip monitor), `issue_commented`, `issue_blockers_resolved`, `interaction_pending`, an assignment, a timer, and so on.
- **Worth a look:** more than 25% of an agent's runs are monitor wakes (it polls: rely on the [watchdog's CI report](watchdog.md#11-ci-runs-an-agent-waits-on) instead); more than 20% of its runs failed (at least 5); or it used far more than an even share of its provider's tokens (Anthropic for Claude agents, OpenAI for Codex): more than 30%, and more than twice an even share (so with two or three agents on a provider, one being busier isn't flagged).

## `set-model`: every model and effort level

`set-model` changes only `adapterConfig.model`, because Paperclip merges the change into the existing config, so effort, engine and env are kept. It re-reads each agent afterwards and flags anything that went missing.

```text
$ pch set-model claude-opus-5 claude-opus-5.5
would change Architect: claude-opus-5 → claude-opus-5.5 (effort xhigh kept)
would change Reviewer: claude-opus-5 → claude-opus-5.5 (effort high kept)

2 agent(s). Run again with --apply to change them.
```

Before it moves any Codex agent, it checks that cost sync has a price for the new model (the built-in table, or your `prices.json`). Codex reports only tokens, so without a price those agents' runs would wait unsynced until one is added. It says so first, then carries on:

```text
$ pch set-model gpt-6.1-sol gpt-9-sol
Cost sync has no price for gpt-9-sol: the Codex agents' runs on it won't be synced until it has one. Update the helper to a release that prices it (pch update), or add it to /data/prices.json (docs/cost-sync.md).
```

Update the helper first, then move the agents, and no run goes unpriced.

## `why`: what is holding an issue, and what to do

`pch why ISSUE` prints Paperclip's own diagnostics for the issue, the latest comment, and then a recommendation:

```text
$ pch why ACM-109
ACM-109: blocked — User detection on Linux and macOS
Blocker diagnosis: ACM-109 is blocked but has no first-class blocker relations.
Blockers: none linked; dependency ready: yes
Assignee: Gilfoyle
Latest runs:
  2026-10-01T12:47:48.260Z  Gilfoyle  succeeded
Recovery: stranded_assigned_issue, waiting on board since 2026-10-03T13:24:38.581Z
  Next action: Board operator: inspect the evidence, repair the runtime if appropriate, then explicitly retry the original owner, reassign, or intentionally resolve the task.
Last comment: you: ACM-111 is done, but its workspace clean-up (workspace_finalize) failed, so …

Recommendation: Paperclip's recovery parked this issue for a board decision: it couldn't run Gilfoyle when it looked (the agent was paused, or the issue had just changed hands). Gilfoyle is available now.
  1. pch comment ACM-109 "Gilfoyle, please continue this issue."
  2. A plain comment is the decision Paperclip is waiting for: it moves the issue out of blocked and wakes the agent.
  The watchdog does this by itself once the issue has been quiet for 180s. Do it by hand only if you don't want to wait.
```

The recommendation names what is going on, gives the steps as commands you can paste, and says whether [the watchdog](watchdog.md) does it by itself or leaves it to you. It covers, in this order:

- an assignee the watchdog paused at a usage limit (until when), or one that is paused, terminated or awaiting approval (and whether the resume sweep restores its issues);
- a run that is working, about to start, or has sat queued for more than ten minutes;
- a link to a closed workspace, which fails every run at setup;
- a review Paperclip escalated to you after its review-round limit, or a review or approval waiting on you;
- builds an agent reports failing with "Unsupported repository extension 'relativeworktrees'" (in its comment or its last run's error): the check and the guarded removal of `extensions.relativeWorktrees`, which git leaves behind after a relative-link repair;
- runs Paperclip refuses at setup because it can't verify the workspace (`workspace_validation_failed`): the reason and reason code it recorded, what it couldn't prove, and Paperclip's own next action; for relative worktree links (`source_registration_unproven`), the check, the repair for the issue's project checkout and the retry (see [`worktrees --links`](#worktrees---links-every-run-fails-at-setup-on-relative-worktree-links));
- an execution hold: one left by a run an agent's pause cancelled ("Queued wakes held by an unreconciled run from a pause: …", with the wakes it holds and the two steps that lift it), or any other;
- a last run that hit its plan's usage limit (Claude or Codex, with the reset time);
- a review blocked because its participant couldn't be woken, and any other issue Paperclip's recovery parked;
- saved messages waiting behind an earlier run;
- a question card the asker waits on: one Paperclip never delivered to the teammate it's addressed to (with the issue the watchdog routed it to), or one for you;
- a blocked issue: waiting on open blockers, on a workspace clean-up, on a cancelled blocker (which Paperclip never counts as resolved), with every blocker done (and whether the agent took up the blockers-resolved wake and now waits on something else, or the wake was dropped), blocked by an agent over another issue's workspace or with a note of its own, or an agent re-running every few minutes while it waits on you;
- an issue in review with no review stage pending (and who removed its stages, when an agent's update did);
- a dropped hand-off, runs Paperclip refused before they started, a run that failed (or only met a busy model, which Paperclip retries), a run that finished waiting on a CI run, and a run that finished without moving the issue on.

It is a set of rules over what Paperclip reports, not a judgement: it quotes the agent's last note where the answer is in there, and it can be wrong about a case nobody has met yet.

## `release`: a hold messages can't clear

Paperclip holds an issue (`legacy_execution_requires_reconciliation`) when a run stopped without proof of what it did. Before it starts anything new it wants proof that the run's process is gone: a recorded process id it can check, or a stop record. A run cut off at a hand-off can have neither. Then every message, Interrupt and comment is saved with "The previous run has no verified stop record", and nothing releases it.

`pch release ISSUE` shows the hold, the held run (status, process, lease) and the saved messages, and changes nothing. `--apply` records the board's reconciliation (`POST /api/issues/:id/recovery-actions/resolve`): the run has stopped, and what it did is unverified (`--outcome=mixed`, the default; or `completed`, `not_performed`). Paperclip moves the issue to `todo`, and the command then delivers the saved messages, as Interrupt does. When the held issue carries the Helper's [CI backstop](watchdog.md#11-ci-runs-an-agent-waits-on) monitor (an agent waiting on CI, held behind the repair the backstop made unnecessary), the move to `todo` clears it, so before delivering anything the command moves the issue back to `in_progress` and sets the backstop again: the agent's next run ends with its wait in place instead of making the next hold. The preview says so. (The watchdog doesn't release such a hold while the CI run is still going: it waits for the run to finish and releases it with the run's report; see [holds on an agent waiting on CI](watchdog.md#holds-on-an-agent-waiting-on-ci). `pch release` is for when you want it released now.)

**A run Paperclip cancelled before it started** (its dispatch refused it a moment after it was queued: `issue_assignee_changed`, `issue_disposition_repair_superseded`, …) is held the same way, though it did nothing. The command says so ("Paperclip cancelled this run before it started … no start, process, session, usage, lease or execution event") and records `not_performed` by default, with that as the evidence; there is nothing of it for the agent to check. `--outcome` still overrides. A run that Paperclip claimed and a reassignment then cancelled while it was still preparing, before it reached its adapter (`issue_reassigned`), counts the same, and the command says that instead.

**A disposition repair Paperclip suppressed itself** (the issue already had a durable path, so the repair was cancelled before it started or a few seconds in: "Disposition repair suppressed: durable_wait", "Scheduled disposition repair suppressed …"), with no usage and Paperclip's own recovery action for it already resolved, is held the same way. The command says so, with Paperclip's message and how long the run ran, and records `not_performed` by default, with the run's times, the suppression and the absence of usage as evidence. The action the hold names is already resolved; Paperclip still accepts it, and that is what clears the hold (the board's Retry doesn't). The watchdog does this by itself ([22](watchdog.md#holds-behind-a-suppressed-disposition-repair)).

It refuses while the run is still active, its environment lease is unreleased, or its process is alive on the helper's host. It also refuses on any other pending review, whatever its status: Paperclip's release moves the issue to `todo`, which it refuses while a review is pending, or does by ending the review. Likewise while other issues still block the issue. **When the issue belongs to another agent** (someone gave it on after the run, or the held run was its reviewer's and that review has since ended), the release needs the issue with the held run's agent, and reassigning it back while that agent's run is queued or starting would hold it again. So `--apply` gives it back to that agent a moment if needed (only while nothing runs on the issue), comments, as you, asking it to reassign the issue to the agent it belongs to and change nothing else, releases the hold and delivers the saved messages, so that agent's run hands it on. Check a few minutes later that it arrived; the watchdog checks its own. **A held review** (the run is its reviewer's, and the reviewer has the issue) is released without ending it: on one Paperclip has parked in `blocked` (or `todo`), `--apply` comments, as you, for the reviewer (which moves it to `todo` with the review kept), releases every recovery action for the run, and asks for review again, which brings back the same stage, reviewer and return assignee; each step is checked. On one still `in_review` at its first stage with nothing in it completed, `--apply` ends the review, releases the hold and starts the same first stage again with the same reviewer and implementer, the review request passed back; saved messages stay on the issue for the review run. The watchdog does either by itself ([22](watchdog.md#22-holds-behind-runs-that-never-started)). Since nobody verified what an executed run did, have the agent check the branch before it builds on it.

The [watchdog](watchdog.md#7-holds-paperclip-can-never-release-by-itself) does this by itself for a hold whose run recorded no process at all, and for one whose run [never started](watchdog.md#22-holds-behind-runs-that-never-started) (`WATCHDOG_RELEASE_HOLDS`). Use the command for a hold it leaves to you, or to release one without waiting.

**A hold left by a run an agent's pause cancelled** (`agent_paused`) keeps every agent's wakes on the issue from starting, a reviewer's after a hand-off too, and Paperclip lifts it only on a board user's comment while the issue is assigned to that run's agent and the agent isn't paused. For it, `--apply` takes those two steps: if someone else has the issue, it assigns it back to that agent (a `PATCH` of the assignee alone), then comments, as you, asking the agent to continue from where the pause cut it off and hand the issue on as usual. It refuses while the agent is still paused, and for an agent that isn't on a conversation adapter. The [watchdog](watchdog.md#18-wakes-held-by-a-run-an-agents-pause-cancelled) does this by itself once the agent is resumed.

## `recover`: a recovery action Paperclip's UI can't act on

When Paperclip's disposition repair runs out of attempts (the agent's runs kept ending without a next step it counts: *"Paperclip exhausted the bounded original-owner disposition repair … `unchanged_source_state_exhausted` … Recovery owner: board"*), it blocks the issue and hands the board an active recovery action (`deliberate_wait_without_target`). On 2026.1207.0 its entry on the Decisions page offers only *Open task*, and the issue has no Retry. The way out is the API, and that is what this command does.

`pch recover ISSUE` shows the issue, its active recovery action (kind, whose it is, Paperclip's reason and attempts, its next action) and what `--apply` would do, and changes nothing. `--apply` resolves the action as the board can (`POST /api/issues/:id/recovery-actions/resolve`, outcome `restored`, the issue to `todo`); Paperclip then starts the assignee's run. Do it once whatever the issue waits on is settled: a question card answered, a blocker done. It refuses an issue with no active recovery action, a reconciliation hold (that is [`pch release`](#release-a-hold-messages-cant-clear), which restores such an escalation with the hold), and an action that isn't the board's yet (Paperclip's own repair still running).

The watchdog [restores](watchdog.md#a-disposition-repair-that-ran-out-on-any-issue) such an escalation once by itself when nothing is in its way, and tells you, with this command, when something is.

## `workspace`: an issue linked to the wrong workspace

When an agent creates an issue from another issue's work (a follow-up, a sub-issue, an issue its run creates), Paperclip links the new issue to that issue's execution workspace (`reuse_existing`), and every run on it asks for that one workspace. No project or instance setting turns this off. It goes wrong in two ways:

- **The workspace is closed.** Paperclip closes an issue's isolated workspace when the issue finishes, but leaves the links on other issues. Every run on them then fails before the agent starts: `setup_failed`, "Issue … requested inherited execution workspace reuse for …, but the workspace could not be restored". Retry and comments fail the same way.
- **The workspace belongs to another issue that is still open.** The new issue's commits land on that issue's branch. An agent that notices blocks the issue and asks for a "workspace ruling".

`pch workspace ISSUE` shows the link: whose workspace, its status and branch. For a closed one it also lists the other open issues still linked to it. `--apply` makes the same change as **New isolated workspace** in the issue's Workspace picker: the link is cleared, and the next run gets a new worktree. Unlike the picker, it keeps the issue's other workspace settings, such as a pinned branch or its environment. With a closed workspace, every open issue linked to it is changed; with a live one, only the issue you named, because a live workspace may be shared on purpose. Nothing is posted and no status changes. The command prints the comment that tells the assignee to carry on.

```text
$ pch workspace ACM-416
ACM-416: blocked — Intermittent: SelfTest on elevated Windows
Workspace: reuses ACM-318's workspace 1a2b3c4d (archived 2026-10-16T06:36:12.000Z, branch ACM-318-recovery): every run fails at setup
Also linked to it: ACM-415 (in_review)

--apply gives these 2 issues a new isolated workspace on the next run,
like "New isolated workspace" in the issue's Workspace picker. Its other workspace settings (a pinned branch, the environment) are kept.
The closed workspace and its branch are left as they are.
  pch workspace ACM-416 --apply
```

It leaves alone an issue with a run queued or running, an issue that is done or cancelled, and an issue with a workspace change already scheduled for its next run. On a Paperclip whose issues don't carry a copy of their workspace, it won't act on a workspace it can't read: "not found" there can also mean your key may not read it.

Paperclip only accepts this change while **Instance settings → Experimental → Enable Isolated Workspaces** is on. While it's off, the Workspace picker is hidden and Paperclip drops the change without an error. The command checks the setting first and reads each issue back afterwards, so it says so instead of reporting a change that didn't happen.

[The watchdog](watchdog.md#8-issues-linked-to-a-closed-workspace) clears links to a closed workspace by itself (`WATCHDOG_CLEAR_DEAD_LINKS`). Use the command for a link to another issue's live workspace, or to clear one without waiting.

`pch why` recommends this command when the issue is linked to a closed workspace, or when its assignee's last run failed restoring one. It also recommends it when an agent has blocked the issue with a note about its workspace or branch while it is linked to another issue's live workspace.

## `worktrees`: finished issues' worktrees still on disk

Each issue with an isolated workspace gets its own git worktree, and every one carries its own build output: a few hundred MB each for a .NET or Node project, more for one that builds a desktop app. Paperclip removes a worktree when its workspace is closed. Its reaper closes the workspaces of finished issues by itself, but only when all of these hold:

- the issue, and every issue under it, is done or cancelled;
- the worktree has no uncommitted changes, untracked files included;
- Paperclip can prove the branch was delivered: a merged PR it can read through its own GitHub connection, or the branch's commits on the base branch. A squash merge leaves different commits on the base branch, so it proves nothing without the PR;
- the issue finished at least `PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS` ago (7 by default).

Miss any one and the worktree stays. On a busy instance they pile up into hundreds of worktrees and tens of GB, inside a WSL or VM disk that doesn't shrink by itself.

`pch worktrees` lists the open workspaces of issues finished at least a day ago (`--min-days N` to change that), with what Paperclip's own close check (`close-readiness`) says about each. Every workspace it won't close, or leaves for you, has its folder on the line below, so you can look at it yourself:

```text
$ pch worktrees
ACM: 231 open workspaces, 162 of them worktrees of issues finished 1+ days ago
  Paperclip can close 171 and remove their worktrees:
    ACM-296    done       14d  ACM-296-fody-weavers-compile-assets-only
    ACM-326    cancelled  13d  ACM-326-regenerate-wirecontract
    …
  4 may hold work that isn't on GitHub. Look at these yourself:
    ACM-51     done       14d  2 modified tracked files  ACM-51-module-settings-one-credential-key-rule
               /srv/app/.paperclip/worktrees/ACM-51-module-settings-one-credential-key-rule
    ACM-241    cancelled  11d  2 commits not on master  ACM-241-protected-build-renames-nothing
               /srv/app/.paperclip/worktrees/ACM-241-protected-build-renames-nothing
    …
  On Paperclip's host, git -C <folder> status --short lists the uncommitted files; git -C <folder> log --oneline <base>..HEAD the unmerged commits.
  Paperclip won't close 23:
    ACM-305    done        6d  still linked to open issue ACM-318 (in_progress)  ACM-305-…
               /srv/app/.paperclip/worktrees/ACM-305-…
    ACM-311    cancelled   4d  run 5e6f7a8b still holds the issue although it ended (cancelled 4d ago): see pch why ACM-311  ACM-311-…
               /srv/app/.paperclip/worktrees/ACM-311-…
  Left alone: 31 of open issues (18 in_progress, 9 blocked, 4 todo), 2 of issues finished in the last day.
  --verbose lists each of them, and why.

--apply closes these 171 workspaces, as their Close button does: …
  pch worktrees --apply
```

`--apply` closes the first group one at a time, as the workspace's **Close** button does (`PATCH /api/execution-workspaces/:id` with `status: "archived"`). Paperclip stops the workspace's runtime services, runs the project's clean-up and teardown commands, removes the worktree (`git worktree remove --force`, so untracked build output goes with it) and deletes the branch it created if that branch is merged. The issue, its history and the branch on GitHub stay. When a clean-up fails, the command prints the end of its output. A workspace whose clean-up failed earlier (`cleanup_failed`) counts as closed in Paperclip and can't be closed again, so the command only lists it with its folder: if the folder is still there, remove it with `git worktree remove --force <folder>` from the project's checkout.

What it leaves alone:

- **Workspaces of open issues**, and of issues finished less than `--min-days` ago (default 1), in case one is reopened.
- **Modified tracked files.** Always: commit or discard them yourself.
- **Untracked files** (anything git doesn't ignore: scratch clones, new files nobody committed) unless you pass `--include-untracked`. Ignored build output (`bin/`, `obj/`, `node_modules/`) doesn't count.
- **Commits not on the base branch** unless you pass `--include-unmerged`. A squash-merged branch always looks like this, because the merge puts new commits on the base branch. With `GITHUB_TOKEN` or `GITHUB_TOKEN_FILE` set ("Pull requests: Read"), the command asks GitHub for the branch's PR: a merged PR with at least as many commits as the worktree is ahead holds all of them, so that worktree is closed ("PR #41 merged"). More commits than the PR had means some were made after it, and the worktree is left for you. The repository is the workspace's `repoUrl`, or each of `GITHUB_REPOS`.
- **Sessions on the project's shared checkout** (`shared_workspace`). They're only counted: closing one removes a record and frees nothing.
- **What Paperclip refuses**: a workspace another open issue is still linked to (a follow-up issue that reuses a cancelled one's workspace, say), named with its status, or one whose git state it can't read. Every reason Paperclip gives is shown, not only the first.
- **An issue a run still holds**, named with the run's state. A run that has ended but still holds the issue is Paperclip's to release: a cancelled run's process may still be alive, so the helper doesn't close the workspace under it. `pch why ISSUE` says what holds it, and `pch release` releases a hold whose run can't prove it stopped.

A workspace whose folder is already gone is still closed (`its folder is already gone`): that tidies Paperclip's record and frees nothing on disk.

`--verbose` also lists each workspace left alone (an open issue's, with its status; a recently finished one's, with how long ago; one with no source issue; one whose issue isn't listed, deleted or not visible to you), with its folder. Without it they are only counted, by status.

Cancelled issues are treated like done ones: a cancelled issue's workspace with uncommitted changes is listed for you to look at, never closed, and one with commits that were never merged is listed too unless you pass `--include-unmerged`.

The helper changes nothing on disk itself; Paperclip does the removal and records each step in the workspace's operations. To have Paperclip's reaper keep up by itself, shorten its cooldown with `PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS` in Paperclip's environment. Reclaiming the freed space from a WSL or VM disk is a separate step (on WSL: `fstrim`, then compact the `.vhdx`).

## `worktrees --links`: every run fails at setup on relative worktree links

Every run on an issue fails within seconds, before the agent starts, with `workspace_validation_failed` and "The selected execution workspace's original repository could not be verified", and Paperclip's recovery blocks the issue for a board decision. `pch why` shows the reason Paperclip recorded. With `source_registration_unproven`, Paperclip couldn't prove that the worktree links back to its project checkout. The usual cause is git's `worktree.useRelativePaths` (git 2.48 or newer) set for the user Paperclip runs as: git then writes both of a worktree's links as relative paths, which git is happy with and Paperclip can't follow, so every worktree created after that fails. See [watchdog 20](watchdog.md#20-relative-worktree-links) and [Paperclip internals](paperclip-internals.md).

`pch worktrees --links` lists the issues parked that way, grouped by project checkout (the part of the workspace's path before `/.paperclip/worktrees/`), with each issue's assignee and worktree, then the commands to run on Paperclip's host for that checkout:

```text
$ pch worktrees --links
ACM: 2 issues fail every run at setup: Paperclip can't prove their worktrees link back to the project checkout (source_registration_unproven)

  Project checkout /srv/app: 2 issues
    ACM-12     Builder        /srv/app/.paperclip/worktrees/ACM-12-login
    ACM-14     Reviewer       /srv/app/.paperclip/worktrees/ACM-14-tests
  Check: cat '/srv/app/.paperclip/worktrees/ACM-12-login/.git'   (a gitdir: that doesn't start with / confirms relative links)
  On the Paperclip host, as the user Paperclip runs as (this repository only; the user's global git setting stays):
    B='/srv/app'
    git -C "$B" config --local worktree.useRelativePaths false
    git -C "$B" worktree list --porcelain | sed -n 's/^worktree //p' | tail -n +2 | tr '\n' '\0' | xargs -0 -r git -C "$B" worktree repair --no-relative-paths
    git -C "$B" worktree list --porcelain | sed -n 's/^worktree //p' | tail -n +2 | sed 's|$|/.git|' | tr '\n' '\0' | xargs -0 -r grep -L '^gitdir: /' | wc -l     # 0: every worktree links to the checkout by absolute path
    grep -L '^/' "$B"/.git/worktrees/*/gitdir | wc -l     # 0: the checkout links to every worktree by absolute path
    [ "$(git -C "$B" worktree list --porcelain | … | wc -l)" -eq 0 ] && [ "$(grep -L '^/' "$B"/.git/worktrees/*/gitdir | wc -l)" -eq 0 ] && { git -C "$B" config --unset extensions.relativeWorktrees || [ $? -eq 5 ]; }     # only once both counts are 0: .NET SourceLink and libgit2 refuse the extension git leaves behind
  Every worktree in the checkout is repaired, not only these: any other with relative links fails on its next run.

Once the repair has run on the host:
  pch worktrees --links --retry
```

- **The check** prints the worktree's own link: `gitdir: ../../../.git/worktrees/…` (relative) confirms the cause. A folder instead of a file means the worktree was replaced by a separate clone, which the repair doesn't fix.
- **The repair** sets `worktree.useRelativePaths false` in that repository's own config, so worktrees Paperclip creates there from now on get absolute links whatever the user's global setting says, and rewrites the links of every worktree git lists for the checkout as absolute paths. For Paperclip's own layout that is `git -C "$B" worktree repair --no-relative-paths "$B"/.paperclip/worktrees/*/`, the form that fixes it; going by `git worktree list` also catches a worktree a branch name with a slash nests a level down, and never another repository's. Run it as the user Paperclip runs as, so the files keep their owner. Both counts must print 0. It needs GNU `xargs` (`-r`), as on any Linux host.
- **The last line** removes `extensions.relativeWorktrees` from the checkout's config. Git turns that repository extension on when it writes relative links, and `git worktree repair --no-relative-paths` leaves it on. Git and Paperclip don't mind it, but tools with their own git reader refuse the whole repository: .NET SourceLink fails every `dotnet build` with "Unsupported repository extension 'relativeworktrees'", and libgit2-based tools can fail the same way. It runs only when both counts are 0, so a half-finished repair never leaves relative links without the extension git needs to read them; a key that is already gone (`git config --unset` exits 5) counts as done. (`pch` prints the counting pipeline in full where this shows `…`.)
- **Repaired with 1.14.0, and builds now fail** with "Unsupported repository extension 'relativeworktrees'": run only that last line (with `B` set to the checkout). `pch why` recommends it when an agent's comment or its last run's error carries that message.
- **For worktrees outside Paperclip's own layout** (a project whose workspace strategy sets `worktreeParentDir`), the checkout can't be told from the path, so the first line asks git for it.
- **Other reasons** (`source_repository_mismatch`, a missing worktree, …) are listed under "Also parked on workspace validation, for other reasons"; `pch why ISSUE` says what each needs.

The helper never touches the disk, and usually runs where it can't see Paperclip's, so the repair is yours to run. Then `--retry` comments, as you, on each issue still parked with `source_registration_unproven`: a board comment is the retry Paperclip waits for (it moves the issue to `todo` and wakes the assignee). It then waits up to a minute and reports each issue's next run: past setup (finished, or running with its adapter started: a run is `running` from the moment it is claimed, before the workspace check), the same failure again, a setup failure for another reason now, or not started yet; either failure fails the command. The same failure again means the links are still relative, or the worktree isn't one the repair fixes: a separate clone (its `.git` is a folder), or one `git worktree list` doesn't show. It leaves alone an issue that is no longer parked that way, is also blocked by an unresolved issue (a comment wouldn't reopen it), has a review stage pending (set it back to In review instead, which wakes the stage's participant), has a run queued or going, or whose agent is paused, terminated or awaiting approval, and one whose last run that reached the model was stopped by the model's safety classifier: that stays your call. It never cancels or pauses a run.

[The watchdog](watchdog.md#20-relative-worktree-links) tells the board once per checkout when issues are parked this way (`WATCHDOG_WORKTREE_LINKS`), and names this command. It doesn't comment on the issues: before the repair, a comment only fails the same way.

## Debugging with an LLM

For those cases, `pch why ISSUE --prompt` prints the same diagnostics, the recommendation and the issue's last three comments as one prompt, ready to paste into an LLM chat. The plain output works too: it lets an assistant tell a dropped wake from a dependency gate, a failed clean-up, or a run that never released execution:

```text
$ pch why ACM-8
ACM-8: in_review — Add retry to the uploader
Diagnosis: The most recent wake for ACM-8 is deferred for issue_commented.
Blockers: all done; dependency ready: yes
Latest wake requests:
  2026-09-30T21:52:24.371Z  issue_assigned  → completed
  2026-09-30T21:52:26.611Z  missing_issue_comment  → cancelled (failed)
  2026-09-30T21:52:54.458Z  issue_commented  → deferred_issue_execution
Latest runs:
  2026-09-30T21:52:24.371Z  Engineer  succeeded  lease released
  2026-09-30T21:52:26.611Z  Engineer  cancelled (issue_reassigned)  lease expired
```

For a blocker stuck in finalization, `why` also lists the last workspace operations, with the error output of the one that failed.

---

[← Back to the README](../README.md)
