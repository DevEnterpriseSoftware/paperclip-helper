// Decisions: where the relay records what you did on a pull request.
//
// A PR names one or more Paperclip issues (identifiers.mjs). resolveTarget() finds
// the PR's own issue, or the subtask or blocker of it whose approval is waiting on
// you; decide() records your approval or changes requested there, or, when none is
// waiting on you, keeps your text as a comment and says why it wasn't a decision. An
// issue the PR only mentions is never decided. The relay (relay.mjs) calls these for
// merges, reviews and PR comments; the conflict sweep (conflicts.mjs) and the
// merge-queue handler (merge-queue.mjs) to send a PR back to its agent.
//
// What the helper sends on its own (a conflict send-back, a failed merge-queue
// check) goes only to the PR's owner: resolveOwner() finds it, and decide() with
// `automatic: true` checks it again before writing anything: never a subtask or a
// blocker, which the walk above reaches for your own decisions.
//
// decide() returns { identifier, action, status, ... } and, when nothing was
// recorded as a decision, a `code`:
//   "not-found"     none of the issues the PR names exists in Paperclip
//   "already-done"  an approval for an issue that is already done
//   "not-waiting"   no decision on the PR's issues waits on you: your text went in
//                   as a comment on the first one
//   "ambiguous"     several wait on you and none lists this PR (`waitingOn`): your
//                   text went in as a comment, and nothing was decided
//   "untied"        nothing says which of the issues it mentions the PR belongs to:
//                   your text went in as a comment on the first one
//   "open-pr"       an approval for an issue that lists another PR, still open
//                   (`openPrs`): your text went in as a comment
//   "not-owner"     an automatic notice for an issue that doesn't own the PR:
//                   nothing was written
//   "blocked"       an automatic change request for an issue with an open blocker
//                   (`blockers`), which Paperclip won't move to in progress: nothing
//                   was written
// decisionNote() turns that into the note the relay leaves on the PR.

import { approvalWaitingOn, DECISION_STATUS, prLabel, RELAYED_SIGNATURE, signed, ts } from "./util.mjs";
import { issueActivity, prRefs, stagesWipe } from "./stages.mjs";
import { appendNote, notesText } from "./quiet-notes.mjs";
import { findIdentifiers, titleIdentifier } from "./identifiers.mjs";

// Stages a single merge may approve after the first, when each is waiting on you.
const MAX_CHAINED_STAGES = 3;
// Issues looked at for one PR, counting blockers and deeper subtasks.
const MAX_RELATED_ISSUES = 40;
// PRs read per issue: enough that those its comments mention don't crowd out its own.
const MAX_ISSUE_PRS = 20;
// The slack between a move to review and the hand-off comment sent with it.
const HAND_OFF_SLACK_MS = 2 * 60_000;
// The issue statuses a merge may close when its review stages were wiped.
const CLOSABLE = new Set(["todo", "in_progress", "in_review"]);

// Your merge of a PR, as the relay records it for watchdog 23: "merged:org/app#12".
export const mergedKey = (repo, number) => `merged:${String(repo).toLowerCase()}#${number}`;

// ---------------------------------------------------------------- a blocked issue whose PR has merged

// Paperclip blocks an issue for the board when its agent's runs keep ending with no next
// step it can see, and a merged PR leaves the agent nothing to do: its runs only end the
// same way. Typically the PR was merged by the merge queue on a re-queue, so no approval
// was recorded, and the issue went back to its agent before that. Your approval is then
// two steps, as the board would take them: back to the approval stage (in review, which
// starts the issue's review stages again where it has them), then the approval itself.
// Both `pch approve` and your merge of the PR (the relay) do it.

// The issue's pull requests (prRefs: its work products, its last 20 comments and the
// relay's notes) as GitHub has them: { merged, open, closed } (closed: without merging),
// each [{ repo, number, url, pull }]. A PR GitHub doesn't show is left out. A comment can
// name another issue's PR: to act on the issue's own, use ownPulls() (createDecisions).
export async function issuePulls({ api, config, github }, issue) {
  const [products, comments, notes] = await Promise.all([
    api.request("GET", `/api/issues/${issue.id}/work-products`).catch(() => []),
    api.request("GET", `/api/issues/${issue.id}/comments?order=desc&limit=20`).catch(() => []),
    notesText(api, issue.id).catch(() => ""),
  ]);
  const refs = prRefs({ workProducts: products, texts: [...(Array.isArray(comments) ? comments : []).map((c) => c?.body), notes] }, config.repos, MAX_ISSUE_PRS);
  return readPulls(github, refs);
}

// Those pull requests ([{ repo, number }]) as GitHub has them, sorted as issuePulls says.
export async function readPulls(github, refs) {
  const merged = [];
  const open = [];
  const closed = [];
  for (const ref of refs) {
    const p = await github.pull(ref.repo, ref.number).catch(() => null);
    if (!p) continue;
    const pr = { repo: ref.repo, number: p.number ?? ref.number, url: p.html_url ?? null, pull: p };
    if (p.merged || p.merged_at) merged.push(pr);
    else if ((p.state ?? "open") === "open") open.push(pr);
    else closed.push(pr);
  }
  return { merged, open, closed };
}

// The pull requests some texts name: by URL, or as agents often write them, "PR #12", which
// counts only when GITHUB_REPOS has one repository it can be in. [{ repo, number }]
const PR_NUMBER = /\b(?:PRs?|pull requests?)[\s*_`[]*#(\d+)/gi;
export function namedRefs(texts, repos) {
  const byNumber = repos.length === 1 ? texts.flatMap((t) => [...String(t ?? "").matchAll(PR_NUMBER)].map((m) => `https://github.com/${repos[0]}/pull/${m[1]}`)) : [];
  return prRefs({ texts: [...texts, ...byNumber] }, repos, MAX_ISSUE_PRS);
}

// Why a blocked issue can't simply go back to its approval stage, or null when it can:
// a hold (its release comes first), a blocker not done, or no review stages to go back
// to (in review it would wait on nobody).
export function blockedForOtherReasons(issue) {
  if (issue?.executionBlocker) return `it is held for reconciliation (${issue.executionBlocker.cause ?? "a hold"}): release the hold first`;
  const open = (Array.isArray(issue?.blockedBy) ? issue.blockedBy : []).filter((b) => !["done", "cancelled"].includes(b?.status));
  if (open.length) return `it is blocked by ${open.map((b) => b.identifier ?? b.id).join(", ")}`;
  if (!(Array.isArray(issue?.executionPolicy?.stages) && issue.executionPolicy.stages.length)) return "it has no review stages to go back to: move it on yourself";
  return null;
}

// The issue's blockers that aren't done, by identifier (else id), and those of them that
// were cancelled. Paperclip refuses to move an issue with any of them to in progress (422
// "Issue is blocked by unresolved blockers"), and a change request at an approval stage is
// that move. Only done resolves a blocker: a cancelled one stays unresolved until it is
// removed. A blocker listed without its status counts as open: Paperclip's own issue
// answers carry it.
export function openBlockers(issue) {
  const open = (Array.isArray(issue?.blockedBy) ? issue.blockedBy : []).filter((b) => b?.status !== "done");
  const label = (b) => b?.identifier ?? b?.id;
  return { blockers: open.map(label), cancelled: open.filter((b) => b?.status === "cancelled").map(label) };
}

// What the board is told when an automatic change request is held by the issue's blockers
// (decide's "blocked" result): which hold it, that it goes back by itself once they are
// done, and how to clear one that never will be (cancelled) or no longer applies.
export function blockedNote(result) {
  const id = result.identifier;
  const blockers = result.blockers?.length ? result.blockers.join(", ") : "an issue that isn't done";
  const cancelled = result.cancelled ?? [];
  const clear = cancelled.length
    ? ` ${cancelled.join(", ")} ${cancelled.length === 1 ? "was" : "were"} cancelled, which Paperclip never counts as resolved: remove ${cancelled.length === 1 ? "it" : "them"} from ${id}.`
    : ` If a blocker no longer applies, remove it from ${id}.`;
  return `it is blocked by ${blockers}, and Paperclip won't move it to in progress until every blocker is done.${clear}`;
}

// Paperclip's refusal of a move to in progress over open blockers: the blockers it named,
// or null for any other error. Its 422 lists them in details.unresolvedBlockers.
export function refusedForBlockers(err) {
  if (err?.status !== 422 || !/blocked by unresolved blockers/i.test(err.message ?? "")) return null;
  const details = err.body && typeof err.body === "object" ? err.body.details : null;
  const named = (Array.isArray(details?.unresolvedBlockers) ? details.unresolvedBlockers : []).map((b) => b?.identifier ?? b?.issueId ?? b?.id).filter(Boolean);
  const ids = Array.isArray(details?.unresolvedBlockerIssueIds) ? details.unresolvedBlockerIssueIds : [];
  return named.length ? named : ids;
}

// Back to the approval stage: in review, with `comment` when given (no comment wakes
// nobody). The issue as Paperclip has it after.
export async function backToApproval(api, issueRef, comment = null) {
  const path = `/api/issues/${encodeURIComponent(issueRef)}`;
  await api.request("PATCH", path, comment ? { status: "in_review", comment } : { status: "in_review" });
  return api.request("GET", path).catch(() => null);
}

// Whether a work product is this PR. Agents create PR work products themselves,
// in no fixed shape, so accept the PR's URL, metadata.repo ("owner/repo") plus
// metadata.number, or an externalId of "owner/repo#N". A bare number could be
// any repository's.
export function isWorkProductOf(wp, pr) {
  if (wp?.type !== "pull_request") return false;
  const url = String(pr?.html_url ?? "").toLowerCase();
  const m = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  if (!m) return false;
  const [repo, number] = [m[1], Number(m[2])];
  return (
    String(wp.url ?? "").toLowerCase().replace(/\/+$/, "") === url ||
    (String(wp.metadata?.repo ?? "").toLowerCase() === repo && Number(wp.metadata?.number) === number) ||
    String(wp.externalId ?? "").toLowerCase() === `${repo}#${number}`
  );
}

// The pull request a work product records, as { repo, number }, or null: by the same three
// forms.
export function workProductPr(wp) {
  if (wp?.type !== "pull_request") return null;
  const m = String(wp.url ?? "").match(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i) ?? String(wp.externalId ?? "").match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  const [repo, number] = m ? [m[1], m[2]] : [wp.metadata?.repo, wp.metadata?.number];
  return repo && Number(number) ? { repo: String(repo).toLowerCase(), number: Number(number) } : null;
}

// Without GitHub's word on a PR, what its work product says: its metadata's state, which
// Paperclip doesn't always refresh, or its status, which only agents update.
const CLOSED_PR = new Set(["merged", "closed", "archived", "failed"]);
const closedByRecord = (wp) => CLOSED_PR.has(wp?.metadata?.state) || CLOSED_PR.has(wp?.status);

// What a hand-off says about the merge, read as a statement. Agents often write the
// keep-open marker as a field of their hand-off template and answer it: "Merge does not
// complete this issue: no, this PR is all of it." A plain substring match read that as
// the marker. An occurrence counts unless an answer of no follows it at once: "no",
// "false", "none", "n/a" or "not applicable", on its own (followed by punctuation, a
// bracket, a table bar, a line break or the end of the text, so "no further PRs, but…"
// is still a statement), with any colon, dash, question mark, table bar or bold, italic
// or code markup before or after it. Case doesn't matter.
const ANSWERED_NO = /^[\s*_`|:?=\-–—]*(?:no|false|none|n\/a|not applicable)[*_`]*(?=[ \t]*(?:[,.;:!()|\-–—\n]|$))/i;

// Where the marker occurs in the text, as statements: the text after each occurrence.
function statements(text, marker) {
  const want = String(marker ?? "").trim().toLowerCase();
  if (!want) return [];
  const raw = String(text ?? "");
  const hay = raw.toLowerCase();
  const out = [];
  for (let at = hay.indexOf(want); at !== -1; at = hay.indexOf(want, at + want.length)) {
    const rest = raw.slice(at + want.length, at + want.length + 200);
    if (!ANSWERED_NO.test(rest)) out.push(rest);
  }
  return out;
}

// The text says the merge doesn't finish the issue (RELAY_MERGE_KEEP_OPEN_MARKER). Read
// generously: a marker misread as said only hands the issue back to its implementer.
export const keepOpenSaid = (text, marker) => statements(text, marker).length > 0;

// The text says the merge finishes it (RELAY_MERGE_COMPLETES_MARKER). Read strictly,
// since watchdog 23 approves on it, by what is allowed rather than what is ruled out:
// the phrase, with any bold, italic or code markup around it, ending a sentence (a full
// stop, an exclamation mark, a line break or the end of the text), or answered yes
// ("yes", "true", ✅, ✔ or ☑, after an optional colon, dash or table bar). Anything else
// (more words, "TBD", "?", ❌, a bracket) isn't said, nor is an unticked checkbox
// ("- [ ]") before it on its line.
const ENDS_SENTENCE = /^[*_`]*[ \t]*(?:[.!][*_`]*[ \t]*(?:\n|$|\s)|\n|$)/;
const ANSWERED_YES = /^[*_`]*[ \t]*[:|=\-–—]?[*_`\s]*(?:yes\b|true\b|✅|✔|☑)/i;
export function completesSaid(text, marker) {
  const want = String(marker ?? "").trim().toLowerCase();
  if (!want) return false;
  const raw = String(text ?? "");
  const hay = raw.toLowerCase();
  for (let at = hay.indexOf(want); at !== -1; at = hay.indexOf(want, at + want.length)) {
    const line = raw.slice(raw.lastIndexOf("\n", at) + 1, at);
    if (/\[ \]/.test(line)) continue;
    const rest = raw.slice(at + want.length, at + want.length + 40);
    if (ENDS_SENTENCE.test(rest) || ANSWERED_YES.test(rest)) return true;
  }
  return false;
}

// Work an issue's description still lists as not done, in a few words ("2 open
// checklist items", "a section still to do (Proofs)"), or null. Open checklist items
// are "- [ ]" lines (any bullet); a section counts when its heading says it is still
// to do (To do, Remaining, Outstanding, Next steps, Follow-ups, Pending), or when it is
// a proofs or verification section whose text says something is pending, to do or
// not yet done. Code blocks are left out: a checklist quoted in one isn't the issue's.
const OPEN_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+\[ \]\s+\S/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const TODO_HEADING = /\b(to[\s-]?do|todo|remaining|outstanding|still to do|next steps?|follow[\s-]?ups?|pending|not (?:yet )?done)\b/i;
const PROOF_HEADING = /\b(proofs?|verification|verify|evidence)\b/i;
const PENDING_TEXT = /\b(to[\s-]?do|todo|tbd|pending|not (?:yet )?(?:done|run|started)|still to (?:do|run|come))\b/i;

export function unfinishedWork(description) {
  const lines = String(description ?? "").split(/\r?\n/);
  let fenced = false;
  let open = 0;
  const sections = [];
  let current = null; // { title, level, text: [] }
  const close = () => {
    if (!current) return;
    const body = current.text.join("\n");
    const pending = TODO_HEADING.test(current.title) ? body.trim().length > 0 : PROOF_HEADING.test(current.title) && PENDING_TEXT.test(body);
    if (pending) sections.push(current.title);
    current = null;
  };
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const h = line.match(HEADING);
    if (h) {
      close();
      current = { title: h[2].replace(/[*_`]/g, "").trim(), text: [] };
      continue;
    }
    if (OPEN_ITEM.test(line)) open += 1;
    // A done item ("- [x]") isn't text that says something is pending.
    else if (current && !/^\s*(?:[-*+]|\d+[.)])\s+\[[xX]\]/.test(line)) current.text.push(line);
  }
  close();
  const parts = [];
  if (open) parts.push(`${open} open checklist item${open === 1 ? "" : "s"}`);
  if (sections.length) parts.push(`${sections.length === 1 ? "a section" : `${sections.length} sections`} still to do (${sections.slice(0, 3).join(", ")})`);
  return parts.length ? parts.join(" and ") : null;
}

// What to say on the PR when a decision you asked for wasn't recorded; null when
// it was. `asked` names what you did ("`/changes`", "Request changes"); `result`
// is decide()'s; `identifiers` are the issues the PR names.
export function decisionNote({ kind, asked, result, identifiers, prefixLabel = "Paperclip", fromComment = false }) {
  if (result && result.action === kind) return null;
  if (result && /dry run/.test(String(result.action))) return null;
  const named = identifiers?.length ? identifiers.join(", ") : null;
  const pch = kind === "approve" ? "pch approve" : "pch changes";
  const target = result?.identifier ?? null;
  const lines = [`**${asked} was not recorded as a decision.**`, ""];
  let copied = false;
  if (!named) {
    lines.push(
      `This PR names no ${prefixLabel} issue in its title or body${fromComment ? " (for comments GitHub doesn't send the branch, so its name isn't read)" : " or branch"}, so nothing was sent to Paperclip.`,
    );
  } else if (result?.code === "not-found") {
    lines.push(`None of the issues this PR names (${named}) was found in Paperclip.`);
  } else if (result?.code === "already-done") {
    lines.push(`${target} is already done.`);
  } else if (result?.code === "ambiguous") {
    lines.push(`${result.waitingOn.join(", ")} all wait on you, and none of them lists this PR, so the relay didn't guess.`);
    copied = true;
  } else if (result?.code === "untied") {
    lines.push(`This PR names ${named}, and nothing says which one it belongs to: its title and branch name none, and none of them lists this PR as a work product. The relay didn't guess.`);
    copied = true;
  } else if (result?.code === "open-pr") {
    lines.push(`${target} lists another pull request that is still open (${result.openPrs.join(", ")}). Merging the last one approves it.`);
    copied = true;
  } else if (result?.code === "not-waiting") {
    const where = [result.status, result.stageType ? `${result.stageType} stage` : null].filter(Boolean).join(", ");
    lines.push(
      `This PR names ${named}, and belongs to ${target}${where ? ` (${where})` : ""}. Neither that issue nor its subtasks or blockers have a decision waiting on you that this PR settles.` +
        `${result.passedOver?.length ? ` Passed over, for a pull request of its own: ${result.passedOver.join(", ")}.` : ""}`,
    );
    copied = true;
  } else {
    lines.push(`The relay did \`${result?.action ?? "nothing"}\`${target ? ` on ${target}` : ""}${result?.reason ? `: ${result.reason}` : ""}.`);
  }
  if (copied && target) lines.push("", `Your text was added to ${target} as a comment. Nothing else changed.`);
  lines.push(
    "",
    `To decide on the issue you meant, run \`${pch} <issue> "…"\` (\`pch check <issue>\` shows who its decision is waiting on)` +
      (named ? "." : ", or add the issue's identifier to this PR's title or body and comment again."),
  );
  return lines.join("\n");
}

// `github`: to read whether another PR of an issue is still open (without it, its work
// product says).
export function createDecisions(ctx, { github = null } = {}) {
  const { config, api, log } = ctx;

  // Only "no such issue" (or not one this key may see) means not found. Anything
  // else (Paperclip down, a revoked key) fails the delivery, so GitHub's Redeliver
  // can try again, rather than losing the decision as "no issue found".
  const missing = (fallback) => (err) => {
    if (err?.status === 404 || err?.status === 403) return fallback;
    throw err;
  };
  const get = (ref) => api.request("GET", `/api/issues/${encodeURIComponent(ref)}`).catch(missing(null));
  const label = (issue) => issue.identifier ?? issue.id;

  // What says whose the PR is, for resolveTarget() and resolveOwner(): the issues it names, in
  // order (`named`); those of them and their subtasks that list it as a work product
  // (`holders`); the one its title starts with; and the one whose workspace branch is its head
  // branch. `strict`: a failed read of the work products fails, rather than counting as none.
  // null when none of the issues it names exists.
  async function claims(pr, identifiers, { strict = false } = {}) {
    const candidates = new Map(); // id → issue
    const named = [];
    for (const identifier of identifiers) {
      const issue = await get(identifier);
      if (!issue?.id || candidates.has(issue.id)) continue;
      candidates.set(issue.id, issue);
      named.push(issue);
    }
    if (!named.length) return null;
    const companyId = named[0].companyId ?? null;
    for (const issue of named) {
      const rows = await api
        .request("GET", `/api/companies/${issue.companyId}/issues?parentId=${issue.id}&limit=100`)
        .catch(missing([]));
      for (const row of Array.isArray(rows) ? rows : []) {
        if (candidates.size >= MAX_RELATED_ISSUES) break;
        if (row?.id && !candidates.has(row.id)) candidates.set(row.id, row);
      }
    }
    const holders = [];
    for (const issue of candidates.values()) {
      if (await listsPr(issue, pr, { strict })) holders.push(issue);
    }
    const byTitle = titleIdentifier(pr, ctx.prefixes());
    const titleIssue = byTitle ? (named.find((i) => i.identifier === byTitle) ?? null) : null;
    const branch = await branchOwner(companyId, pr?.head?.ref);
    const branchIssue = branch.issueId ? (candidates.get(branch.issueId) ?? (await get(branch.issueId))) : null;
    return { companyId, named, holders, byTitle, titleIssue, branch, branchIssue };
  }

  // The PR's own issue, for your decisions: the one that lists it as a work product (or
  // several); else the one its title starts with; else the one whose workspace branch it is on;
  // else the only one its branch's name, or its title, or (with no other identifier anywhere)
  // its body names. []: it only mentions issues, and nothing says which one it belongs to.
  function ownIssues(pr, identifiers, { named, holders, titleIssue, branchIssue }) {
    if (holders.length) return holders;
    if (titleIssue) return [titleIssue];
    if (branchIssue?.id) return [branchIssue];
    for (const text of [pr?.head?.ref, pr?.title]) {
      const ids = findIdentifiers({ title: text }, ctx.prefixes());
      const issue = ids.length === 1 ? named.find((i) => i.identifier === ids[0]) : null;
      if (issue) return [issue];
    }
    return identifiers.length === 1 ? named : [];
  }

  // The issue's other pull requests that are still open, as labels: its PR work products but
  // this PR. GitHub says whether one is open; without its answer, the work product does, and
  // one that doesn't say it is over counts as open.
  async function otherOpenPrs(issue, pr) {
    const rows = await api.request("GET", `/api/issues/${issue.id}/work-products`).catch(missing([]));
    const open = new Map(); // "repo#n" → label, or null for one that isn't open
    for (const wp of Array.isArray(rows) ? rows : []) {
      const ref = isWorkProductOf(wp, pr) ? null : workProductPr(wp);
      const key = ref && `${ref.repo}#${ref.number}`;
      if (!key || open.has(key)) continue;
      const readable = github && (!config.repos.length || config.repos.includes(ref.repo));
      const pull = readable ? await github.pull(ref.repo, ref.number).catch(() => null) : null;
      const isOpen = pull ? pull.state === "open" && !pull.merged : !closedByRecord(wp);
      open.set(key, isOpen ? (String(pr?.html_url ?? "").toLowerCase().includes(`/${ref.repo}/`) ? `PR #${ref.number}` : key) : null);
    }
    return [...open.values()].filter(Boolean);
  }

  // Your decision on a PR goes to the PR's own issue (ownIssues), or to one that is related
  // to it. A PR can name the parent issue (its title and branch come from the parent's
  // workspace) while the review and approval stages sit on a child issue. So look at the own
  // issue and its subtasks, and pick the one whose approval is waiting on you. When none of
  // those is waiting, look further: at the issues blocking them and at deeper subtasks (a PR
  // that names a blocked issue while the work in review is its blocker). With several
  // waiting, prefer one that records this PR as a work product; if none does, decide nothing
  // and comment. With none waiting, the own issue gets a comment.
  //
  // Never an issue the PR only mentions, though its approval waits on you: it waits for its
  // own work. Nor a related one with an open PR of its own that doesn't list this one.
  //
  // `own: true` is for a PR's link: the first issue the PR names (title, then branch, then
  // body), and that issue's subtasks. A blocker may be the right place for your merge
  // decision, but a link there shows the PR as that issue's.
  //
  // Returns null (no issue found) or { issue, waiting, via?, ambiguous?, untied?, passedOver? }:
  // `untied`: nothing says whose the PR is, and `issue` is the first it names; `passedOver`:
  // the related issues left for an open PR of their own.
  async function resolveTarget(pr, identifiers, { own = false } = {}) {
    const { userId } = await ctx.identity();
    const seen = new Map(); // identifier → issue
    const add = (issue) => {
      const key = issue?.identifier ?? issue?.id;
      if (!key || seen.has(key)) return false;
      seen.set(key, issue);
      return true;
    };
    const subtasks = async (issue) => {
      const rows = await api
        .request("GET", `/api/companies/${issue.companyId}/issues?parentId=${issue.id}&limit=100`)
        .catch(missing([]));
      const out = [];
      for (const row of Array.isArray(rows) ? rows : []) {
        // List rows carry executionState: null, so read any subtask in review in full.
        out.push((row.status === "in_review" ? await get(row.id) : null) ?? row);
      }
      return out;
    };

    let roots = [];
    if (own) {
      for (const identifier of identifiers) {
        const issue = await get(identifier);
        if (issue?.id) roots = [issue];
        if (roots.length) break;
      }
      if (!roots.length) return null;
    } else {
      const found = await claims(pr, identifiers, { strict: true });
      if (!found) return null;
      roots = ownIssues(pr, identifiers, found);
      if (!roots.length) return { issue: found.named[0], waiting: false, untied: true };
      // A subtask that lists the PR came from a list, whose rows aren't full.
      roots = await Promise.all(roots.map(async (i) => (found.named.includes(i) ? i : ((await get(i.id)) ?? i))));
    }
    for (const issue of roots) {
      add(issue);
      for (const child of await subtasks(issue)) add(child);
    }
    const [first] = roots;
    const passedOver = new Map(); // identifier → "ACM-5 (PR #12 is open)"
    // Those whose approval waits on you, but one that only relates to the PR and waits for a
    // PR of its own.
    const waitingOnYou = async () => {
      const out = [];
      for (const issue of seen.values()) {
        if (!approvalWaitingOn(issue, userId) || passedOver.has(label(issue))) continue;
        const theOne = roots.length === 1 && issue === first;
        const open = own || theOne || (await listsPr(issue, pr, { strict: true })) ? [] : await otherOpenPrs(issue, pr);
        if (open.length) passedOver.set(label(issue), `${label(issue)} (${open.join(", ")} ${open.length === 1 ? "is" : "are"} open)`);
        else out.push(issue);
      }
      return out;
    };
    let waiting = await waitingOnYou();

    const via = new Map(); // identifier → how a further issue was reached
    if (waiting.length === 0 && !own) {
      const rootIds = new Set(roots.map((i) => i.id));
      const queue = [...seen.values()];
      const walked = new Set();
      while (queue.length && seen.size < MAX_RELATED_ISSUES) {
        const issue = queue.shift();
        if (!issue?.id || walked.has(issue.id)) continue;
        walked.add(issue.id);
        const name = label(issue);
        // Blockers are only on the full issue, and list rows may not be full.
        const full = Array.isArray(issue.blockedBy) ? issue : await get(issue.id);
        const related = [];
        for (const blocker of full?.blockedBy ?? []) {
          const found = blocker?.id ? await get(blocker.id) : null;
          if (found?.id) related.push([found, `blocks ${name}`]);
        }
        // The own issues' subtasks were read above.
        if (!rootIds.has(issue.id)) {
          for (const child of await subtasks(issue)) related.push([child, `subtask of ${name}`]);
        }
        for (const [other, how] of related) {
          if (seen.size >= MAX_RELATED_ISSUES) break;
          if (!add(other)) continue;
          via.set(other.identifier ?? other.id, how);
          queue.push(other);
        }
      }
      waiting = await waitingOnYou();
    }
    const found = (issue, extra = {}) => {
      const how = via.get(issue.identifier ?? issue.id);
      return { issue, waiting: true, ...(how ? { via: how } : {}), ...extra };
    };

    if (waiting.length === 0) return { issue: first, waiting: false, ...(passedOver.size ? { passedOver: [...passedOver.values()] } : {}) };
    if (waiting.length === 1) return found(waiting[0]);
    for (const issue of waiting) {
      if (await listsPr(issue, pr, { strict: true })) return found(issue);
    }
    // Several wait on you and none records this PR: don't guess which to decide.
    // A link then goes on the PR's own issue.
    if (own) return { issue: first, waiting: false };
    return { issue: waiting[0], waiting: true, ambiguous: waiting.map((i) => i.identifier ?? i.id) };
  }

  // The issue that owns the PR, for what the helper sends on its own. Unlike
  // resolveTarget(), never an issue the PR's issues merely relate to (a blocker, a
  // sibling, whatever waits on you): a change request there sends approved work
  // back. In order of trust:
  //   1. the issue that lists the PR as a pull_request work product (the issues the
  //      PR names and their subtasks are asked);
  //   2. the issue whose identifier starts the PR's title;
  //   3. the issue whose execution workspace branch is the PR's head branch.
  // A work product settles it. Without one, title and branch must not point at two
  // different issues. Several issues listing the PR, or nothing matching, is no
  // owner: the caller tells the board instead of guessing.
  //
  // Returns null when none of the issues the PR names exists, else
  // { issue, waiting, source, companyId } with the owner read in full, or
  // { issue: null, reason, companyId } when there is no single owner.
  async function resolveOwner(pr, identifiers) {
    const { userId } = await ctx.identity();
    const found = await claims(pr, identifiers);
    if (!found) return null;
    const { companyId, holders, byTitle, titleIssue, branch, branchIssue } = found;

    const owner = async (issue, source) => {
      const full = (await get(issue.id)) ?? issue;
      return { issue: full, waiting: approvalWaitingOn(full, userId), source, companyId };
    };
    const none = (reason) => ({ issue: null, reason, companyId });
    if (holders.length === 1) return owner(holders[0], "work product");
    if (holders.length > 1) return none(`${holders.map(label).join(" and ")} all list it as a work product`);
    if (branch.several) return none(`its head branch \`${pr.head.ref}\` is the workspace branch of ${branch.several.join(" and ")}`);
    if (titleIssue && branchIssue && titleIssue.id !== branchIssue.id) {
      return none(`its title starts with ${label(titleIssue)}, but its head branch \`${pr.head.ref}\` is ${label(branchIssue)}'s workspace branch, and no issue lists it as a work product`);
    }
    if (titleIssue) return owner(titleIssue, "title");
    if (branchIssue?.id) return owner(branchIssue, "branch");
    return none(
      `no issue lists it as a work product, its title starts with no issue identifier${byTitle ? ` that exists (${byTitle})` : ""}, and its head branch${pr?.head?.ref ? ` \`${pr.head.ref}\`` : ""} is no issue's workspace branch`,
    );
  }

  // Whether the issue lists the PR as a pull_request work product.
  async function listsPr(issue, pr, { strict = false } = {}) {
    const products = await api.request("GET", `/api/issues/${issue.id}/work-products`).catch(strict ? missing([]) : () => []);
    return (Array.isArray(products) ? products : []).some((wp) => isWorkProductOf(wp, pr));
  }

  // The issue whose execution workspace has this branch: { issueId } or
  // { several: [identifiers] } or {}. A live workspace counts before an archived
  // one: a branch can outlive the workspace it was made in, and be reused.
  async function branchOwner(companyId, branch, { strict = false } = {}) {
    if (!companyId || !branch) return {};
    const rows = await api.request("GET", `/api/companies/${companyId}/execution-workspaces`).catch(strict ? missing([]) : () => []);
    const mine = (Array.isArray(rows) ? rows : []).filter((w) => w?.branchName === branch && w.sourceIssueId);
    const live = mine.filter((w) => w.status !== "archived");
    const ids = [...new Set((live.length ? live : mine).map((w) => w.sourceIssueId))];
    if (ids.length <= 1) return ids.length ? { issueId: ids[0] } : {};
    const issues = await Promise.all(ids.map((id) => api.request("GET", `/api/issues/${id}`).catch(() => null)));
    return { several: issues.map((i, n) => i?.identifier ?? ids[n].slice(0, 8)) };
  }

  // Whether the issue owns the PR by any of resolveOwner()'s three tests: the last
  // check before an automatic notice writes to it. `strict`: a failed read fails, rather
  // than counting as not the issue's.
  async function ownsPr(issue, pr, { strict = false } = {}) {
    if (!issue?.id) return false;
    if (issue.identifier && titleIdentifier(pr, ctx.prefixes()) === issue.identifier) return true;
    if (await listsPr(issue, pr, { strict })) return true;
    const branch = await branchOwner(issue.companyId, pr?.head?.ref, { strict });
    return branch.issueId === issue.id;
  }

  // The issue's own pull requests, for an approval that rests on their merge (watchdog 23 and
  // `pch approve` on a blocked issue): `pulls` (issuePulls' by default) without those of other
  // issues, which its comments only mention. An approval can't be taken back, so in doubt a PR
  // counts against it:
  //   * `merged`: its own by ownsPr() (a work product, its title or its workspace branch);
  //   * `open` and `closed`: also one that names this issue first, anywhere, or names no
  //     issue. Only one that is clearly another issue's is passed over;
  //   * `others`: the merged ones that aren't its own.
  // A failed read fails, rather than taking a PR for another issue's.
  async function ownPulls(issue, pulls = null) {
    const { merged = [], open = [], closed = [] } = pulls ?? (await issuePulls({ api, config, github }, issue));
    const isOwn = (p) => ownsPr(issue, p, { strict: true });
    const mayBeOwn = async (p) => {
      const [first] = findIdentifiers(p, ctx.prefixes());
      return !first || first === issue.identifier || isOwn(p);
    };
    const keep = async (list, test) => {
      const out = [];
      for (const item of list) if (await test(item.pull)) out.push(item);
      return out;
    };
    const own = await keep(merged, isOwn);
    return { merged: own, open: await keep(open, mayBeOwn), closed: await keep(closed, mayBeOwn), others: merged.filter((m) => !own.includes(m)) };
  }

  // The PR's own issue (the first it names), being worked on or in review, with no
  // stage pending, whose stages Paperclip's activity log shows an agent removed
  // (stages.mjs). A blocked issue waits on something the merge doesn't settle (a
  // blocker, a recovery decision), and a backlog one wasn't started: both are yours.
  async function stagesWereWiped(issue, identifiers) {
    if (!config.relayDoneWithoutStages || (issue.identifier ?? issue.id) !== identifiers[0]) return false;
    if (!CLOSABLE.has(issue.status) || issue.executionState?.status === "pending") return false;
    if (issue.executionPolicy?.stages?.length) return false;
    return Boolean(stagesWipe(await issueActivity(api, issue.id)));
  }

  // An issue that never had review stages, handed to you in review: your merge of its own PR
  // has no approval to record, and nothing else would close it. True only when the hand-off
  // says that the merge completes it (RELAY_MERGE_COMPLETES_MARKER), nothing says that it
  // doesn't, no other PR of it is open, and it isn't held. `issue`: read in full.
  async function completesWithoutStages(issue, pr) {
    if (!config.relayDoneWithoutStages || issue?.status !== "in_review" || issue.executionBlocker) return false;
    if (issue.executionPolicy?.stages?.length || issue.executionState?.status === "pending") return false;
    const { userId } = await ctx.identity();
    if (!userId || issue.assigneeUserId !== userId) return false;
    if (!(await ownsPr(issue, pr, { strict: true }))) return false;
    const texts = await handOffTexts(issue, { byMover: true });
    if (!texts.some((t) => completesSaid(t, config.relayMergeCompletesMarker))) return false;
    // Also here: mergeKeepsOpen reads the comments again, and a read that fails says nothing.
    if (texts.some((t) => keepOpenSaid(t, config.relayMergeKeepOpenMarker))) return false;
    return !(await mergeKeepsOpen(issue)) && !(await otherOpenPrs(issue, pr)).length;
  }

  // Does your merge finish the issue? null when it does; otherwise why not:
  // { marker: true } when the issue's description, its review request, or the
  // hand-off that sent it to review says so (RELAY_MERGE_KEEP_OPEN_MARKER), or
  // { children: [identifiers] } when it has open child issues
  // (RELAY_MERGE_KEEP_OPEN_CHILDREN). A PR that is only one step of a longer issue
  // would otherwise close it, release its dependants and wake nobody.
  // With { handOffOnly: true }, only the hand-off counts (watchdog 23: an issue handed back
  // after the merge, whose description may still carry the marker from before it).
  async function mergeKeepsOpen(issue, { handOffOnly = false } = {}) {
    const marker = config.relayMergeKeepOpenMarker;
    if (marker) {
      const full = (await api.request("GET", `/api/issues/${issue.id}`).catch(() => null)) ?? issue;
      const texts = [...(handOffOnly ? [] : [full.description, full.executionState?.reviewRequest?.instructions]), ...(await handOffTexts(full))];
      if (texts.some((t) => keepOpenSaid(t, marker))) return { marker: true };
    }
    if (config.relayMergeKeepOpenChildren) {
      const rows = await api.request("GET", `/api/companies/${issue.companyId}/issues?parentId=${issue.id}&limit=100`).catch(() => null);
      if (!Array.isArray(rows)) log.warn("relay: couldn't list the issue's child issues; deciding the merge without them", { identifier: issue.identifier ?? issue.id });
      const open = (Array.isArray(rows) ? rows : []).filter((c) => c.parentId === issue.id && !["done", "cancelled"].includes(c.status));
      if (open.length) return { children: open.map((c) => c.identifier ?? c.id) };
    }
    return null;
  }

  // The approval about to close the issue: its pending stage is the last one. Without
  // the stage list (or the stage's place in it), assumed so: a merge's approval
  // normally is the last decision, and the note it adds only asks you to look.
  function closesOnApproval(issue) {
    const stages = issue?.executionPolicy?.stages;
    const state = issue?.executionState;
    if (!Array.isArray(stages) || !stages.length || !state) return true;
    if (Number.isInteger(state.currentStageIndex)) return state.currentStageIndex >= stages.length - 1;
    if (state.currentStageId) return stages.at(-1)?.id == null || stages.at(-1).id === state.currentStageId;
    return true;
  }

  // A line for the merge comment when the issue's description still lists work to do
  // (unfinished), and nothing marked the merge as only a step: the close still goes
  // ahead, but you can see at once that it may have been early.
  async function unfinishedNote(issue) {
    if (!closesOnApproval(issue)) return "";
    const full = issue.description == null ? (await api.request("GET", `/api/issues/${issue.id}`).catch(() => null)) ?? issue : issue;
    const left = unfinishedWork(full.description);
    if (!left) return "";
    log("relay: a merge closes an issue whose description still lists work to do; noted in the merge comment", { identifier: issue.identifier ?? issue.id, left });
    const marker = config.relayMergeKeepOpenMarker;
    return (
      `\n\n_Closed on merge, though the description still lists ${left}. If this PR was only a step, reopen the issue` +
      `${marker ? ` and add the marker ("${marker}")` : ""}._`
    );
  }

  // The hand-off that sent the issue to review: its implementer's comments since
  // the implementer last moved the issue to in_review (Paperclip's activity log), the
  // hand-off comment itself included. A board move back to review (the resume
  // sweep's restore, a drag in the UI) isn't a hand-off. Without the log, the
  // implementer's latest comment.
  // An issue without stages doesn't say who its implementer is. With { byMover: true } it is
  // the agent that moved it to review, and without that move on record there is no hand-off.
  async function handOffTexts(issue, { byMover = false } = {}) {
    const [comments, activity] = await Promise.all([
      api.request("GET", `/api/issues/${issue.id}/comments?order=desc&limit=50`).catch(() => null),
      issueActivity(api, issue.id),
    ]);
    const moves = (Array.isArray(activity) ? activity : []).filter((e) => e?.action === "issue.updated" && e.details?.changes?.status?.to === "in_review");
    const mover = byMover ? moves.find((e) => e.actorType === "agent") : null;
    if (byMover && !mover) return [];
    const implementer = mover ? (mover.agentId ?? mover.actorId) : (issue.executionState?.returnAssignee?.agentId ?? issue.assigneeAgentId ?? null);
    if (!Array.isArray(comments)) log.warn("relay: couldn't read the issue's comments; looking for the keep-open marker without its hand-off", { identifier: issue.identifier ?? issue.id });
    const own = (Array.isArray(comments) ? comments : []).filter((c) => c.authorAgentId && (!implementer || c.authorAgentId === implementer));
    const byAgent = (e) => (implementer ? (e.agentId ?? e.actorId) === implementer : e.actorType === "agent");
    const entered = moves.find(byAgent) ?? moves[0];
    if (!entered) return own.slice(0, 1).map((c) => c.body);
    // The hand-off comment is written in the same request as the move: a little slack.
    const since = ts(entered.createdAt) - HAND_OFF_SLACK_MS;
    return own.filter((c) => ts(c.createdAt) >= since).map((c) => c.body);
  }

  // Your merge of a PR that doesn't finish its issue: changes requested for you, so
  // Paperclip returns the issue to its implementer and wakes them.
  async function returnAfterMerge(pr, identifier, keep, { wiped = false } = {}) {
    const why = keep.marker
      ? "This issue says the merge doesn't complete it"
      : `This issue still has open child issues (${keep.children.join(", ")})`;
    const comment =
      `${prLabel(pr)} merged (\`${pr.merge_commit_sha?.slice(0, 12) ?? "no sha"}\`). ${why}, so it's back with you for the rest of the work.` +
      `${wiped ? " Its review stages had been wiped: ask the board to restore them before you hand it back." : ""}\n\n${pr.html_url ?? ""}`;
    const reason = keep.marker ? "the issue says the merge doesn't complete it" : `open child issues: ${keep.children.join(", ")}`;
    if (config.dryRun) return { identifier, action: "changes (dry run)", status: DECISION_STATUS.changes, reason };
    try {
      await api.request("PATCH", `/api/issues/${encodeURIComponent(identifier)}`, {
        status: DECISION_STATUS.changes,
        comment: signed(comment, RELAYED_SIGNATURE),
      });
    } catch (err) {
      // Paperclip refused the hand-back (a stage with no implementer to return to, say).
      // Closing the issue would drop the rest of its work: say so, and leave it to you.
      if (!(err?.status >= 400 && err.status < 500)) throw err;
      log.warn("relay: Paperclip refused to return the issue to its implementer after a merge that doesn't finish it; commented instead", { identifier, error: err.message });
      const result = await addComment(identifier, `${comment}\n\n_Paperclip refused to return the issue (${err.message}): it is left as it was for you to decide._`);
      return { ...result, reason: `${reason}; Paperclip refused the hand-back` };
    }
    log("relay: a merge that doesn't finish its issue; returned to its implementer", { identifier, pr: pr.number, reason });
    return { identifier, action: "changes", status: DECISION_STATUS.changes, reason };
  }

  // A note that needs nothing from the issue's agent: a line in the issue's
  // pull-requests document (wakes nobody), or a comment with RELAY_QUIET_NOTES off
  // or when Paperclip won't take the document.
  async function addNote(identifier, text) {
    if (!config.relayQuietNotes) return addComment(identifier, text);
    if (config.dryRun) return { identifier, action: "note (dry run)" };
    try {
      await appendNote(api, identifier, text, { now: ctx.now() });
      return { identifier, action: "note" };
    } catch (err) {
      log.warn("relay: couldn't write the issue's pull-requests document; commenting instead", { identifier, error: err.message });
      return addComment(identifier, text);
    }
  }

  async function addComment(identifier, comment) {
    if (config.dryRun) return { identifier, action: "comment (dry run)" };
    await api.request("POST", `/api/issues/${encodeURIComponent(identifier)}/comments`, { body: signed(comment, RELAYED_SIGNATURE) });
    return { identifier, action: "comment" };
  }

  // Record `kind` ("approve" or "changes") for the PR, with `comment` as its text.
  // `target`: what resolveTarget() found, when the caller already looked. `merged`:
  // the decision is your merge of the PR (not a /approve on an open one).
  // `automatic`: the helper sends this on its own (a conflict, a failed check), not
  // on your behalf. It then goes only to an issue that owns the PR: at the board's
  // approval stage this PATCH is a change request, and on any other issue the
  // comment wakes an agent whose work it isn't.
  async function decide({ pr, identifiers, kind, comment, target = undefined, merged = false, automatic = false }) {
    target ??= automatic ? await resolveOwner(pr, identifiers) : await resolveTarget(pr, identifiers);
    if (!target) return { identifiers, action: "none", code: "not-found", reason: "no Paperclip issue found for the identifiers" };
    let { issue, waiting } = target;
    const { ambiguous, via } = target;
    if (automatic && !issue) return { identifiers, action: "none", code: "not-owner", reason: target.reason ?? "no issue owns the PR" };
    const identifier = issue.identifier ?? issue.id;
    let stageType = issue?.executionState?.currentStageType ?? null;
    if (automatic && (ambiguous || !(await ownsPr(issue, pr)))) {
      log.warn("relay: an automatic notice was stopped: the issue doesn't own the PR", { identifier, pr: pr?.number, waiting: Boolean(waiting) });
      return { identifier, action: "none", code: "not-owner", reason: `${identifier} doesn't own ${prLabel(pr)}`, status: issue.status, stageType };
    }

    if (target.untied) {
      const list = identifiers.join(", ");
      const result = await addComment(
        identifier,
        `${comment.replace(/^Approved: /, "")}\n\n_Not recorded as a decision: nothing says which issue this PR belongs to: its title and branch name none, and none of those it mentions (${list}) lists it as a work product. ` +
          "Decide on the right one in Paperclip, or with `pch approve` or `pch changes`._",
      );
      return { ...result, code: "untied", reason: `the PR only mentions issues (${list}), and nothing says which one it belongs to`, status: issue.status, stageType };
    }
    // Never an approval while another PR of the issue is open: that work isn't in yet. Your
    // text is kept as a comment, or `quiet`, where it wakes nobody. null when none is open.
    const heldByOpenPr = async (on, { quiet = false } = {}) => {
      if (kind !== "approve" || automatic) return null;
      const openPrs = await otherOpenPrs(on, pr);
      if (!openPrs.length) return null;
      const why = `${identifier} lists ${openPrs.length === 1 ? "another pull request that is" : "other pull requests that are"} still open (${openPrs.join(", ")})`;
      const text = comment.replace(/^Approved: /, "");
      const result = quiet
        ? await addNote(identifier, `${text.split("\n")[0]} Not recorded as a decision: ${why}.`)
        : await addComment(identifier, `${text}\n\n_Not recorded as a decision: ${why}. Merging the last one approves it, or \`pch approve ${identifier}\`._`);
      return { ...result, code: "open-pr", openPrs, reason: why, status: on.status, stageType };
    };

    if (kind === "approve" && issue.status === "done") {
      return { identifier, action: "none", code: "already-done", reason: "issue already done" };
    }
    if (!waiting && merged && (await stagesWereWiped(issue, identifiers))) {
      // Your merge of its own PR, and no stage left to record it: close it as the approval
      // would have, so its dependants can start, unless the merge doesn't finish it.
      const keep = await mergeKeepsOpen(issue);
      if (keep) return returnAfterMerge(pr, identifier, keep, { wiped: true });
      const held = await heldByOpenPr(issue);
      if (held) return held;
      if (config.dryRun) return { identifier, action: "done (dry run)", reason: "its review stages were wiped" };
      const note = await unfinishedNote({ ...issue, executionPolicy: null });
      await api.request("PATCH", `/api/issues/${encodeURIComponent(identifier)}`, {
        status: "done",
        comment: signed(`${comment}\n\nThis issue's review stages had been wiped, so there was no approval to record: closed as done on the merge.${note}`, RELAYED_SIGNATURE),
      });
      return { identifier, action: "done", reason: "its review stages were wiped" };
    }
    if (!waiting && merged && kind === "approve" && !automatic && issue.status === "in_review") {
      // Your merge of its own PR, on an issue that never had stages: closed when its hand-off
      // says that the merge completes it. Else a comment, below.
      const full = await get(identifier);
      if (await completesWithoutStages(full, pr)) {
        const reason = "it has no review stages, and its hand-off says the merge completes it";
        if (config.dryRun) return { identifier, action: "done (dry run)", reason };
        const note = await unfinishedNote(full);
        await api.request("PATCH", `/api/issues/${encodeURIComponent(identifier)}`, {
          status: "done",
          comment: signed(`${comment}\n\nThis issue has no review stages, so there was no approval to record: its hand-off says the merge completes it, so it is closed as done.${note}`, RELAYED_SIGNATURE),
        });
        return { identifier, action: "done", reason };
      }
    }
    let reopened = false;
    if (!waiting && merged && kind === "approve" && !automatic && issue.status === "blocked") {
      // Your merge of the PR of an issue Paperclip blocked for the board: back to its
      // approval stage first, then recorded there as below (issuePulls' note above).
      const full = await api.request("GET", `/api/issues/${encodeURIComponent(identifier)}`).catch(() => null);
      if (full?.status === "blocked" && !blockedForOtherReasons(full) && (await ownsPr(full, pr))) {
        // The merge doesn't finish it: the rest is its agent's, but a move out of this block
        // can be blocked again at once (the watchdog's restore guard). Noted, left to the board.
        const keep = await mergeKeepsOpen(full);
        if (keep) {
          const why = keep.marker ? "the issue says the merge doesn't complete it" : `it has open child issues (${keep.children.join(", ")})`;
          const result = await addNote(identifier, `${comment.replace(/^Approved: /, "").split("\n")[0]} The issue is blocked for the board and ${why}: left as it is, not recorded as a decision.`);
          return { ...result, code: "not-waiting", reason: `blocked, and ${why}`, status: full.status, stageType: null };
        }
        const held = await heldByOpenPr(full, { quiet: true });
        if (held) return held;
        if (config.dryRun) return { identifier, action: "approve (dry run)", status: DECISION_STATUS.approve, reason: "back to its approval stage first: it was blocked" };
        const fresh = await backToApproval(api, identifier);
        const { userId } = await ctx.identity();
        reopened = true;
        log("relay: a merge of a blocked issue's PR: moved it back to its approval stage", { identifier, pr: pr.number, waitsOnYou: Boolean(fresh && approvalWaitingOn(fresh, userId)) });
        if (fresh && approvalWaitingOn(fresh, userId)) {
          issue = fresh;
          waiting = true;
          stageType = fresh.executionState?.currentStageType ?? null;
        } else {
          // Not yours to decide even there: the information goes where it wakes nobody.
          const stage = fresh?.executionState?.currentStageType;
          const result = await addNote(identifier, `${comment.replace(/^Approved: /, "").split("\n")[0]} The issue was blocked; it is back in review${stage ? ` at its ${stage} stage` : ""}, which doesn't wait on you: not recorded as a decision.`);
          return { ...result, code: "not-waiting", reason: "back in review, but the decision is not waiting on you", status: fresh?.status ?? "in_review", stageType: stage ?? null };
        }
      }
    }
    if (!waiting) {
      // Not your turn: keep the information, change nothing, and say so: a merge's
      // "Approved:" would read as a decision that wasn't recorded.
      const state = stageType ? `its ${stageType} stage doesn't wait on you` : `it is ${issue.status} with no stage waiting on you`;
      const result = await addComment(identifier, `${comment.replace(/^Approved: /, "")}\n\n_Not recorded as a decision: ${state}._`);
      return {
        ...result, code: "not-waiting", reason: "decision is not waiting on you", status: issue.status, stageType,
        ...(target.passedOver ? { passedOver: target.passedOver } : {}),
      };
    }
    if (ambiguous) {
      // Not clear which issue it's for: keep the information, change nothing.
      const list = ambiguous.join(", ");
      const note = `_Not recorded as a decision: ${list} all wait on you, and none lists this PR. Decide on the right one in Paperclip, or with \`pch approve\` or \`pch changes\`._`;
      const result = await addComment(identifier, `${comment}\n\n${note}`);
      return { ...result, code: "ambiguous", waitingOn: ambiguous, reason: `several issues wait on you (${list}) and none lists this PR`, status: issue.status, stageType };
    }

    let note = "";
    if (kind === "approve" && merged) {
      // The merge was one step of the issue, not all of it: back to its implementer.
      const keep = await mergeKeepsOpen(issue);
      if (keep) return { ...(await returnAfterMerge(pr, identifier, keep)), ...(via ? { via } : {}) };
      // Nothing says so, but the description still lists work to do: say so, and close it anyway.
      note = await unfinishedNote(issue);
    }
    const held = await heldByOpenPr(issue);
    if (held) return held;

    const status = DECISION_STATUS[kind];
    // An automatic change request can't reach an issue with an open blocker: Paperclip
    // refuses its move to in progress until every blocker is done. Nothing is written;
    // the caller tells the board and tries again once the blockers are done.
    const blockedResult = (blockers, cancelled = []) => ({
      identifier, action: "none", code: "blocked", blockers, cancelled,
      reason: `${identifier} is blocked by ${blockers.length ? blockers.join(", ") : "an unresolved blocker"}, so Paperclip won't return it to its agent`,
      status: issue.status, stageType,
    });
    if (automatic && kind === "changes") {
      const open = openBlockers(issue);
      if (open.blockers.length) return blockedResult(open.blockers, open.cancelled);
    }
    if (config.dryRun) return { identifier, action: `${kind} (dry run)`, status };
    const path = `/api/issues/${encodeURIComponent(identifier)}`;
    // The decision and its comment must travel in the same PATCH.
    try {
      await api.request("PATCH", path, { status, comment: signed(`${comment}${note}`, RELAYED_SIGNATURE) });
    } catch (err) {
      // A blocker linked since the issue was read: the same answer as above.
      const blockers = automatic && kind === "changes" ? refusedForBlockers(err) : null;
      if (blockers) return blockedResult(blockers);
      throw err;
    }

    // Approving a stage that isn't the last one only moves the issue to the next
    // stage. When that stage is yours too (an escalated review followed by your
    // approval, say), the merge is your decision there as well: approve it, with
    // a short comment, since Paperclip needs one per decision. Stop as soon as
    // the next decision is someone else's.
    const stages = [stageType];
    let current = await api.request("GET", path).catch(() => null);
    if (kind === "approve") {
      const { userId } = await ctx.identity();
      for (let i = 0; i < MAX_CHAINED_STAGES && current && approvalWaitingOn(current, userId); i++) {
        const next = current.executionState?.currentStageType ?? "next";
        stages.push(next);
        await api.request("PATCH", path, {
          status,
          comment: signed(`Approved at the ${next} stage as well: ${prLabel(pr)} was merged. ${pr.html_url ?? ""}`, RELAYED_SIGNATURE),
        });
        current = await api.request("GET", path).catch(() => null);
      }
    }
    const result = { identifier, action: kind, status: current?.status ?? status };
    if (via) result.via = via;
    if (reopened) result.reopened = "back to its approval stage first: it was blocked";
    if (stages.length > 1) result.stages = stages;
    if (current && current.status !== status) {
      // Paperclip accepted the decision but the issue didn't land where it was sent.
      const waitingOn = current.executionState?.currentParticipant ?? null;
      result.warning = `asked for ${status}, issue is ${current.status}${waitingOn ? ` (${current.executionState?.currentStageType ?? "stage"} pending with ${waitingOn.type} ${waitingOn.userId ?? waitingOn.agentId})` : ""}`;
      log.warn("relay: the decision didn't move the issue where it was sent", { identifier, ...result });
    }
    return result;
  }

  // Plain comments go where your decision on the PR would (resolveTarget): the PR's own issue,
  // or its subtask or blocker waiting on you; else to the first issue the PR names.
  async function commentOnTarget(pr, identifiers, comment, options) {
    const target = await resolveTarget(pr, identifiers, options).catch(() => null);
    return addComment(target?.issue?.identifier ?? identifiers[0], comment);
  }

  return { resolveTarget, resolveOwner, ownsPr, ownPulls, decide, addNote, addComment, commentOnTarget, mergeKeepsOpen, handOffTexts };
}
