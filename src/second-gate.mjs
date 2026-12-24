// A second gate on a CI run (CI_SECOND_GATES), for the watchdog's CI check (ci-runs.mjs), the
// relay's merge-queue drops (merge-queue.mjs) and `pch check`.
//
// Some repositories run their slow lanes in a second workflow, started by workflow_run, which
// reports through a commit status rather than a job of the first run. The first run is then
// green while the lanes are still queued. With a gate configured for the repository, a run of
// its first workflow is finished only when:
//
//   first run                gate of that same run     it counts as
//   not completed            (not read)                going
//   completed, not success   (not read)                finished, as without a gate
//   completed, success       pending, or not found     going
//   completed, success       success                   finished, green
//   completed, success       failure or error          finished, red
//
// The newest run counts: before the gate is read, the first workflow's runs for the same event
// and commit are listed, and a newer one is followed instead (a replaced run can end without a
// verdict). There is no time limit while the second run is open. Two cases would wait forever
// and are red 10 minutes on: the second run completed with its status still pending, and a green
// first run for which no status was published (and no second run is still open).
//
// The newest status on the commit can belong to another run (a skipped draft's, or one after the
// merge), so a status counts only when github-actions[bot] wrote it, and the run its target_url
// names has a title that starts with the configured prefix, filled in with the first run's id
// and attempt.
//
// Reading statuses needs "Commit statuses: Read". While GitHub refuses it, a green run is neither
// green nor red, and the log says so once per repository.

import { ts } from "./util.mjs";

// The events whose runs have a second gate. A run someone dispatched, say, has none.
const GATED_EVENTS = new Set(["pull_request", "merge_group", "push", "schedule"]);
const STATUS_AUTHOR = "github-actions[bot]";
const GRACE_MS = 10 * 60_000;
const PAGE_SIZE = 100;
const LIST_PAGES = 5; // of the repository's workflow_run runs, before a missing verdict is called one

export const NO_VERDICT = "the second CI run ended without a verdict";
export const NOT_PUBLISHED = "no verdict was published by the second CI run";
export const STATUS_PERMISSION = "Commit statuses: Read";

// CI_SECOND_GATES: entries separated by ";", each "owner/repo|workflow file|status context|title
// prefix of the second run", the prefix with {run_id} and {attempt}. { gates, problems }.
export function parseSecondGates(raw, repos = []) {
  const gates = [];
  const problems = [];
  for (const entry of String(raw ?? "").split(";").map((s) => s.trim()).filter(Boolean)) {
    const [repo, workflow, context, ...rest] = entry.split("|").map((s) => s.trim());
    const title = rest.join("|");
    const problem = (why) => problems.push(`CI_SECOND_GATES: "${entry}" ${why}`);
    if (!repo || !workflow || !context || !title) problem("needs four parts: owner/repo|workflow file|status context|title prefix of the second run");
    else if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) problem("must start with owner/repo");
    else if (!/^[^/]+\.ya?ml$/.test(workflow)) problem("must name the first workflow's file, ending in .yml or .yaml, without its folder");
    else if (!title.includes("{run_id}") || !title.includes("{attempt}")) problem("needs {run_id} and {attempt} in its title prefix: they tell which run a status belongs to");
    else if (repos.length && !repos.includes(repo.toLowerCase())) problem(`is never read: ${repo} is not in GITHUB_REPOS`);
    else if (gates.some((g) => g.repo === repo.toLowerCase())) problem(`is a second gate for the same repository: ${repo} is there twice`);
    else gates.push({ repo: repo.toLowerCase(), workflow, context, title });
  }
  return { gates, problems };
}

// The repository's gate, or null.
export const gateOf = (gates, repo) => (gates ?? []).find((g) => g.repo === String(repo ?? "").toLowerCase()) ?? null;

// The gate this run has, or null: its workflow's file and its event decide. (A run's path is
// ".github/workflows/checks.yml", with "@<ref>" after it for some.)
export function gateFor(gates, repo, run) {
  const gate = gateOf(gates, repo);
  if (!gate || !GATED_EVENTS.has(run?.event)) return null;
  return String(run.path ?? "").split("@")[0].split("/").pop() === gate.workflow ? gate : null;
}

// Does a second run with this title belong to that run and attempt? A prefix that ends in a
// number must end there in the title too: attempt 1 isn't attempt 10. (An .env file drops the
// space that would say so.)
export function titleBelongs(title, prefix, run) {
  const filled = prefix.replaceAll("{run_id}", String(run.id)).replaceAll("{attempt}", String(run.run_attempt ?? 1));
  const s = String(title ?? "");
  return s.startsWith(filled) && !(/\d$/.test(filled) && /^\d/.test(s.slice(filled.length)));
}

// The second run's id: the run in the status's link, or the number the link ends with.
export function secondRunId(targetUrl) {
  const s = String(targetUrl ?? "");
  return (s.match(/\/actions\/runs\/(\d+)/) ?? s.match(/(\d+)\/?$/))?.[1] ?? null;
}

// A status's description, for a quote: one line, short, its links unlinked (a link can mention someone).
const quotable = (text) => String(text ?? "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim().slice(0, 300);

// Why the gate is red: the status's description, or what was missing.
export const gateReason = (gate) => (gate.missing ? gate.missing : gate.description ? `"${gate.description}"` : null);

// A finished run's verdict: the gate's when it has one, else its own conclusion.
export const verdictOf = ({ run, gate }) => gate?.state ?? run.conclusion ?? null;

// When the CI finished: once both halves had. The gate usually reports last, but a second
// workflow with nothing to run for the commit reports within a minute, hours before the first
// run's own lanes are through.
export const finishedAtOf = ({ run, gate }) => Math.max(ts(run.updated_at), gate?.at ?? 0);

export function createSecondGate({ gates = [], github, log, now = () => Date.now(), source = "watchdog" }) {
  const refused = new Set(); // repositories whose statuses the token may not read, warned once until it can

  // A run of the gated workflow that completed with success, with its gate read:
  // { state: "running" | "finished", run, replaced, gate }. `run` is the newest run of the same
  // event and commit; `replaced` is the id of the one asked about when that is another run.
  // `gate` (not there when the newest run hasn't completed, or didn't succeed):
  //   { context, state: "pending" }     the second run is still open (or has just started)
  //   { context, state: "unread" }      GitHub refuses to show the statuses
  //   { context, state: "success", at, url, runId, attempt }
  //   { context, state: "failure", reported, at, url, runId, attempt, description, missing }
  //      attempt: the second run's own;
  //      reported: "failure" or "error", as published; missing: the reason, when nothing was
  // Throws when GitHub doesn't answer: nothing is known then.
  async function resolve(repo, asked) {
    const gate = gateFor(gates, repo, asked);
    let run = asked;
    const newest = await newestRun(repo, gate, asked);
    if (newest) {
      run = newest;
      const replaced = asked.id;
      if (run.status !== "completed") return { state: "running", run, replaced };
      if (run.conclusion !== "success") return { state: "finished", run, replaced };
    }
    const read = { context: gate.context, ...(await verdict(repo, gate, run)) };
    return { state: ["pending", "unread"].includes(read.state) ? "running" : "finished", run, ...(newest ? { replaced: asked.id } : {}), gate: read };
  }

  // The newest run of the first workflow for the same event and commit, when it is newer than this one.
  async function newestRun(repo, gate, run) {
    const q = new URLSearchParams({ event: run.event, head_sha: run.head_sha, per_page: String(PAGE_SIZE) });
    const data = await github.request("GET", `/repos/${repo}/actions/workflows/${encodeURIComponent(gate.workflow)}/runs?${q}`);
    const rows = (Array.isArray(data?.workflow_runs) ? data.workflow_runs : []).filter((r) => r.event === run.event && r.head_sha === run.head_sha && Number(r.id) > Number(run.id));
    return rows.reduce((a, b) => (a && Number(a.id) > Number(b.id) ? a : b), null);
  }

  // What the second run has published for this run, whatever the run itself is doing: the gate
  // as in resolve(), but only ever red for a status that says so, never for a missing one. For a
  // PR the merge queue dropped (merge-queue.mjs), where a red status explains the drop although
  // the run hasn't finished. null when the run has no gate, or nothing is published and no
  // second run that wrote a status is still open.
  async function published(repo, run) {
    const gate = gateFor(gates, repo, run);
    const read = gate && (await verdict(repo, gate, run, { publishedOnly: true }));
    return read ? { context: gate.context, ...read } : null;
  }

  async function verdict(repo, gate, run, { publishedOnly = false } = {}) {
    let own;
    try {
      own = await ownStatus(repo, gate, run);
    } catch (err) {
      if (!/\/statuses\b/.test(err.path ?? "") || !refusal(err)) throw err;
      if (!refused.has(repo)) {
        refused.add(repo);
        log.warn(`${source}: GitHub refused to show commit statuses; until it does, a CI run that passed is neither green nor red here (the token needs "${STATUS_PERMISSION}")`, {
          repo, run: run.id, context: gate.context, error: err.message,
        });
      }
      return { state: "unread" };
    }
    refused.delete(repo);
    const status = own?.status;
    if (status?.state === "success") return { state: "success", at: ts(status.created_at), url: status.target_url, runId: own.second.id, attempt: own.second.run_attempt ?? 1 };
    if (status?.state === "failure" || status?.state === "error") {
      return { state: "failure", reported: status.state, at: ts(status.created_at), url: status.target_url, runId: own.second.id, attempt: own.second.run_attempt ?? 1, description: quotable(status.description) || null };
    }
    // Pending, or nothing published: open for as long as a second run of this run is, and for
    // 10 minutes after.
    if (own && own.second.status !== "completed") return { state: "pending" };
    if (publishedOnly) return null;
    const doneAt = Math.max(ts(run.updated_at), ts(own?.second.updated_at));
    if (!doneAt || now() < doneAt + GRACE_MS) return { state: "pending" };
    const others = await secondRuns(repo, gate, run);
    if (others.some((r) => r.status !== "completed")) return { state: "pending" };
    const second = own?.second ?? others[0] ?? null;
    const at = Math.max(doneAt, ...others.map((r) => ts(r.updated_at))) + GRACE_MS;
    if (now() < at) return { state: "pending" };
    return { state: "failure", reported: "failure", at, url: second?.html_url ?? run.html_url ?? null, runId: second?.id ?? null, attempt: second?.run_attempt ?? 1, description: null, missing: status ? NO_VERDICT : NOT_PUBLISHED };
  }

  // The newest status that belongs to this run, with its second run: { status, second }, or null.
  async function ownStatus(repo, gate, run) {
    const seconds = new Map(); // id → the run, or null when it isn't there
    for (let page = 1; ; page += 1) {
      const rows = await github.commitStatuses(repo, run.head_sha, { page, perPage: PAGE_SIZE });
      for (const status of rows) {
        if (status.context !== gate.context || status.creator?.login !== STATUS_AUTHOR) continue;
        const id = secondRunId(status.target_url);
        if (!id) continue;
        if (!seconds.has(id)) {
          seconds.set(id, await github.workflowRun(repo, id).catch((err) => {
            if (err.status === 404) return null;
            throw err;
          }));
        }
        const second = seconds.get(id);
        if (second && titleBelongs(second.display_title, gate.title, run)) return { status, second };
      }
      if (rows.length < PAGE_SIZE) return null;
    }
  }

  // Every second run of a first run, newest first, from the repository's workflow_run runs
  // since the first run started: one no status names yet (its first job can wait for a runner
  // too), or another beside the one that wrote the last status (workflow_run can start one
  // when the first run is requested and one when it completes).
  async function secondRuns(repo, gate, run) {
    const mine = [];
    const since = ts(run.run_started_at ?? run.created_at);
    if (!since) return mine;
    const created = `>=${new Date(since - 60_000).toISOString().replace(/\.\d+Z$/, "Z")}`;
    for (let page = 1; page <= LIST_PAGES; page += 1) {
      const q = new URLSearchParams({ event: "workflow_run", created, per_page: String(PAGE_SIZE), page: String(page) });
      const data = await github.request("GET", `/repos/${repo}/actions/runs?${q}`);
      const rows = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
      mine.push(...rows.filter((r) => titleBelongs(r.display_title, gate.title, run)));
      if (rows.length < PAGE_SIZE) break;
    }
    return mine;
  }

  return {
    // Whether the run has a second gate at all, and whether it has to be read now.
    has: (repo, run) => Boolean(gateFor(gates, repo, run)),
    due: (repo, run) => run?.status === "completed" && run.conclusion === "success" && Boolean(gateFor(gates, repo, run)),
    covers: (repo) => Boolean(gateOf(gates, repo)),
    contextOf: (repo) => gateOf(gates, repo)?.context ?? null,
    resolve,
    published,
  };
}

// GitHub won't show it to this token: rejected, or not allowed (not its rate limit). A 404 on
// the statuses of a commit whose run was just read is a permission too.
const refusal = (err) => err.status === 401 || err.status === 404 || (err.status === 403 && !/rate limit/i.test(err.message));
