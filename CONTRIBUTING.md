# Contributing

Thanks for helping. Issues describing a Paperclip situation the helper doesn't handle are as valuable as code. Please include `pch why ISSUE` output and your Paperclip version (`/api/health` shows the commit).

## Layout

```
src/
  index.mjs         entry point: the service, and command dispatch
  config.mjs        settings from the environment, validated
  context.mjs       config + logger + API client + identity, built once
  paperclip.mjs     HTTP client: timeouts, safe retries, readable errors
  github.mjs        GitHub API client (the conflict sweep, merge-queue drops, CI runs)
  relay.mjs         GitHub webhooks → decisions and comments (routing each event)
  webhook-server.mjs  the relay's HTTP side: signatures, duplicate deliveries, answering in time
  decisions.mjs     finding a PR's issue and recording your decision on it; the issue that owns a PR, for automatic notices
  conflicts.mjs     the relay's sweep for PRs with merge conflicts
  merge-queue.mjs   the relay's handling of PRs the merge queue drops
  quiet-notes.mjs   the relay's quiet notes, in each issue's pull-requests document
  identifiers.mjs   finding issue identifiers (ACM-12) in PR titles, branches and bodies
  watchdog.mjs      stalled-work checks and nudges (the list of checks is at its top)
  ci-runs.mjs       watchdog 11: CI runs agents wait on, the backstop monitor that holds the wait, and runners that fail every job's set-up
  second-gate.mjs   a CI run's second gate (CI_SECOND_GATES): the commit status of a second workflow, for ci-runs, merge-queue and `pch check`
  board-held.mjs    watchdog 12, 13: issues waiting on your review
  questions.mjs     watchdog 10: question cards addressed to a teammate, and cards for the board about a paused teammate
  release.mjs       watchdog 7, 22 and `pch release`: holds Paperclip can't release, runs that never started, and runs the board cancelled
  workspace.mjs     watchdog 8, 9 and `pch workspace`: workspace links
  worktree-links.mjs  watchdog 20, `pch worktrees --links` and `pch why`: runs refused on the workspace (workspace validation)
  self-wakes.mjs    watchdog 21 and `pch why`: agents woken by their own runs' posted final messages
  resume.mjs        watchdog 15: issues blocked while their agent was paused
  limits.mjs        watchdog 16: usage limits (a recogniser per adapter)
  stages.mjs        watchdog 17: wiped review stages
  paused-holds.mjs  watchdog 18: wakes held by a run an agent's pause cancelled (and the scan of held issues 22 shares)
  unstarted-holds.mjs  watchdog 22: holds behind runs Paperclip cancelled before they started; holds behind runs that executed, reported
  merged-approvals.mjs  watchdog 23: issues back at your approval stage after you merged their PR
  detached-runs.mjs watchdog 24: runs left running with a lost process after Paperclip restarted
  ready.mjs         watchdog 19 and `pch ready`: PRs ready to queue
  board-note.mjs    notes for the board (log, and WATCHDOG_NOTIFY_ISSUE)
  cost-sync.mjs     API-equivalent cost events
  prices.mjs        model price table
  commands.mjs      the one-off `pch` commands
  advice.mjs        `pch why`: diagnosis and recommendation
  blocked.mjs       `pch blocked`
  worktrees.mjs     `pch worktrees`
  usage.mjs         `pch usage`
  answer.mjs        `pch answer`
  store.mjs         small JSON state files, written atomically
  instance.mjs      the service's heartbeat, and whether another helper is already running
  metrics.mjs       all-time counts and the latest warnings and errors (data/metrics.json), for `pch status`
  util.mjs          small shared helpers
  log.mjs           one JSON line per event, with secrets masked
test/
  fake-paperclip.mjs   an in-memory Paperclip for the tests
  fake-github.mjs      an in-memory GitHub for the tests
  helpers.mjs          shared test set-up
  fixtures/            messages the usage-limit recognisers tell apart, word for word from their source
  *.test.mjs
  compat/              the same code against a real Paperclip, one version at a time
docs/paperclip-internals.md   the Paperclip API facts the helper relies on
docs/*.md                     the user guides the README links to (install, relay, watchdog, cost sync, commands, troubleshooting)
install.sh, install.ps1       the installers
```

## Ground rules

- **No npm dependencies.** Node 22's standard library only, so the image stays tiny and there's nothing to audit or update.
- **Every Paperclip behaviour the code relies on goes in [docs/paperclip-internals.md](docs/paperclip-internals.md),** with a source reference, and in the fake server. When the fake server and real Paperclip disagree, fix the fake first; otherwise the tests pass against behaviour Paperclip doesn't have.
- **Anything that writes to Paperclip needs a test,** including what it must *not* do (not your decision, not your repository, API-key runs, and so on).
- **Nothing the helper posts can be taken back** (comments, decisions, cost events), so prefer doing nothing, and saying why, over guessing.
- **Keep log lines one JSON object each,** and never log a token or secret. `log.mjs` masks the obvious ones; don't rely on it.
- **Installers stay short, readable and `sudo`-free.** Keep `install.sh` working on macOS's bash 3.2 (no associative arrays or `mapfile`), and keep `install.ps1` ASCII-only and Windows PowerShell 5.1-compatible.

## Running it

```bash
npm test                     # the whole suite, against the fake Paperclip
node src/index.mjs help      # the CLI, with settings from your environment
docker build -t paperclip-helper:dev .
```

## Checking a Paperclip version

```bash
npm run test:compat                      # Paperclip's latest release
npm run test:compat -- 2026.1001.0       # one version, or several
npm run test:compat -- --keep latest     # leave it running afterwards
```

This downloads that Paperclip from npm (`npx paperclipai@<version>`), starts it with its embedded PostgreSQL in a temporary directory on a free port, runs `test/compat/compat.test.mjs` against it, and removes it. It never touches a Paperclip you already run. It needs what Paperclip needs: Node 24.11 or newer for the 2026.9 releases, and a user that isn't root. On Windows, run it in WSL.

The suite seeds a company with `process`-adapter agents (a shell one-liner each), so runs, wakes and comment queues are real and no model is called. It checks three things:

1. Paperclip's OpenAPI document still lists every endpoint the helper calls.
2. Each response carries the fields the helper reads, and each write behaves as the helper assumes.
3. `login`, the watchdog, the relay, cost sync and the commands work end to end. For example, a hand-off whose wake Paperclip dropped is nudged, and the nudge starts the new owner's run.

`npm run test:compat` starts that Paperclip without your `PAPERCLIP_*` settings (and without `DATABASE_URL`, `BETTER_AUTH_*`, `HOST`, `PORT`): Paperclip hands its agents `PAPERCLIP_API_URL` from its own environment, so a shell set up for your own instance would have the suite's agents post to it.

To run it against a Paperclip you started yourself, set `PAPERCLIP_COMPAT_API`, and start that Paperclip without `PAPERCLIP_API_URL` set. That instance must be in `local_trusted` mode and hold no companies of your own: the suite refuses to run otherwise.

The same suite runs in CI on every push, and daily against Paperclip's latest release (`.github/workflows/compat.yml`). When a new Paperclip passes, add its version to that workflow's list. When the helper calls a new endpoint, the suite's last test fails until you add it to `HELPER_ENDPOINTS` (or, for one Paperclip serves but leaves out of its OpenAPI document, `UNDOCUMENTED_ENDPOINTS`).

What it can't reproduce are failures that need real infrastructure: an environment lease that is refused, a failed `workspace_finalize`, a recovery hold, a workspace validation that fails (git worktrees under a project checkout), and subscription runs with usage. Those stay covered by the fake server's tests and by `pch why` on a live instance.

To try a local image with the installer, set `PCH_IMAGE=paperclip-helper:dev`; the installer uses a local image when it can't pull one.

## Prices

`src/prices.mjs` holds OpenAI list prices for Codex. A pull request that updates a price should link the official pricing page, and add an entry with a new `from` date rather than editing the old one, so past runs keep their price.

## Releasing

1. Update `version` in `package.json` and `CHANGELOG.md`.
2. Tag `vX.Y.Z` and push the tag.

The release workflow tests, builds `linux/amd64` and `linux/arm64`, and pushes `ghcr.io/deventerprisesoftware/paperclip-helper:X.Y.Z`, `:X.Y`, `:X` and `:latest`.
