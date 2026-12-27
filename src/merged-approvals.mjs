// Watchdog 23: an issue back at your approval stage after you merged its PR.
//
// Your merge is your approval (the relay, relay.mjs): it closes the issue whose approval
// waits on you. Two cases leave an issue waiting on you after the merge, both seen
// often:
//
//   * Handed back after the merge. The hand-off said the merge doesn't complete the
//     issue (RELAY_MERGE_KEEP_OPEN_MARKER), so the relay returned it to its implementer
//     for the rest of the work; or the issue was at another stage, or with its
//     implementer, when the PR merged. The implementer then finished and handed the issue
//     to your approval stage again, after the merge. Nothing merges again, so nothing
//     approves it.
//   * Waiting on you for the same merge, which the relay recorded on another issue (a
//     re-review issue that lists the PR, say): the relay decides one issue per merge.
//
// So, once per stall window, for each issue in review whose approval waits on you, not
// held and with no run on it: its pull requests (decisions.mjs ownPulls), without those
// of other issues that its comments only mention. The newest merged one must have been
// merged by you: the relay's record of your merge (kept a week), or GitHub's merged_by for
// a direct merge (GitHub credits a merge-queue merge to the queue's bot, so only the relay
// can tell those). None of its PRs may be open, and
// the PR's branch, if it still exists, must not have moved past what merged. Then:
//
//   * handed back after the merge (the implementer's latest move to review is newer than
//     the merge): approved, unless that hand-off says the merge doesn't complete it, or
//     it has open child issues (RELAY_MERGE_KEEP_OPEN_CHILDREN);
//   * at your stage before the merge, with the merge recorded on another issue: approved
//     only when its hand-off says the merge completes it (RELAY_MERGE_COMPLETES_MARKER)
//     and doesn't say it doesn't.
//
// The approval is the relay's (decide(), with "Approved: PR #N merged into `base` by
// @you …" and the relay's signature), so stages after yours are approved too while they
// wait on you, as for a merge. Once per hand-off. Anything else is left to you, logged
// once. WATCHDOG_APPROVE_MERGED turns it off; it needs a GitHub token and
// GITHUB_OWNER_LOGIN.
//
// An issue can also wait on you with nothing of its own to merge: its fix went in with
// another issue's PR. Whether that PR covers it isn't the Helper's to guess, so nothing is
// approved, but when its hand-off names a PR you merged, and it has no open or merged PR of
// its own, the board is told once per hand-off that only the approval may be missing.

import { listIssues } from "./paperclip.mjs";
import { approvalWaitingOn, prLabel, RELAYED_SIGNATURE, SIGNATURE, ts, WATCHDOG_SIGNATURE } from "./util.mjs";
import { issueActivity } from "./stages.mjs";
import { completesSaid, keepOpenSaid, mergedKey, namedRefs, readPulls } from "./decisions.mjs";
import { noteToBoard } from "./board-note.mjs";

const RECORD = "merged-approval:";
const ELSEWHERE = "merged-elsewhere:";
// The relay keeps its record of your merges this long (the state file's merge-queue
// section); a direct merge GitHub credits to you counts for as long.
const MERGE_RECORD_MS = 7 * 86_400_000;
// The Helper's own automatic comments (the relay's, the watchdog's): not yours. A `pch`
// command's (COMMAND_SIGNATURE) is yours.
const AUTOMATIC = [SIGNATURE, RELAYED_SIGNATURE, WATCHDOG_SIGNATURE];

// A person's status change since `at`, made without a comment (one made with a comment is
// logged with source "comment", and the comment decides). The Helper acts as a person too:
// its moves without a comment (a restore, a move back to the approval stage) count, and
// leave the issue to you, which is the safe side.
export function movedSince(activity, at) {
  return (Array.isArray(activity) ? activity : []).some((e) =>
    e?.action === "issue.updated" && e.actorType === "user" && e.details?.changes?.status && e.details?.source !== "comment" && ts(e.createdAt) > at);
}

// When the implementer last handed the issue to review: the newest move to in_review an
// agent made (Paperclip's activity log), in ms; null without one.
export function handedToReviewAt(activity) {
  let at = null;
  for (const e of Array.isArray(activity) ? activity : []) {
    if (e?.action !== "issue.updated" || e.details?.changes?.status?.to !== "in_review" || e.actorType !== "agent") continue;
    const t = ts(e.createdAt);
    if (t && (at === null || t > at)) at = t;
  }
  return at;
}

export function createMergedApprovalCheck({ ctx, state, records, stats, dryRunSeen, github, decisions }) {
  const { api, config, log } = ctx;
  const now = () => ctx.now();
  const stallMs = config.watchdogStallSec * 1000;
  const scanAt = new Map(); // companyId → last scan
  const said = new Set(); // "key|reason": left to you, logged once
  // issueId → { updatedAt, at }: an issue left to you, unchanged since, is looked at again
  // only hourly (a branch or GitHub's record can change without touching the issue).
  const looked = new Map();
  const RELOOK_MS = 60 * 60_000;

  async function check(companyId) {
    const last = scanAt.get(companyId);
    if (last && now() - last < stallMs) return;
    scanAt.set(companyId, now());
    const { userId } = await ctx.identity();
    if (!userId) return;
    // While a stage waits on a person, Paperclip assigns the issue to them.
    const rows = (await listIssues(api, companyId, "in_review")).filter((i) => i.assigneeUserId === userId && !i.executionRunId && !i.checkoutRunId);
    if (said.size > 5000) said.clear();
    for (const row of rows) {
      const prior = looked.get(row.id);
      if (prior && prior.updatedAt === row.updatedAt && now() - prior.at < RELOOK_MS) continue;
      looked.set(row.id, { updatedAt: row.updatedAt, at: now() });
      try {
        await checkIssue(row, companyId, userId);
      } catch (err) {
        looked.delete(row.id); // tried again next scan
        log.warn("watchdog: couldn't check an issue waiting on you whose PR may have merged", { issue: row.identifier ?? row.id, error: err.message });
      }
    }
  }

  // A comment by a person (not an agent, not the Helper's own automatic ones) since `at`.
  async function commentedSince(issueId, at) {
    const comments = await api.request("GET", `/api/issues/${issueId}/comments?order=desc&limit=50`);
    return (Array.isArray(comments) ? comments : []).some((c) =>
      !c.authorAgentId && (c.authorUserId || c.authorType === "user") && ts(c.createdAt) > at && !AUTOMATIC.some((sig) => String(c.body ?? "").includes(sig)));
  }

  const mergedMs = (m) => ts(m.pull?.merged_at);
  const utc = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  // Your merge: the relay's record of it, or GitHub's word.
  const recordOf = (m) => state.queue.get(mergedKey(m.repo, m.number)) ?? null;
  const mergedByYou = (m) => Boolean(recordOf(m)) || String(m.pull?.merged_by?.login ?? "").toLowerCase() === config.ownerLogin;

  // Nothing of the issue's own is open or merged: when its hand-off names a PR you merged,
  // the board is told that only the approval may be missing. Once per hand-off.
  async function noteMergedElsewhere(issue, companyId, handedAt) {
    const key = `${ELSEWHERE}${issue.id}:${handedAt}`;
    // An older hand-off's record may be forgotten (a week, store.mjs): not told again.
    if (records.has(key) || dryRunSeen.has(key) || now() - handedAt > MERGE_RECORD_MS) return;
    const texts = await decisions.handOffTexts(issue);
    if (texts.some((t) => keepOpenSaid(t, config.relayMergeKeepOpenMarker))) return;
    const { merged, open } = await readPulls(github, namedRefs(texts, config.repos));
    const yours = merged.filter(mergedByYou);
    if (!yours.length || (await decisions.ownPulls(issue, { open })).open.length) return;
    if (config.dryRun) dryRunSeen.add(key);
    else {
      records.set(key, { count: 1, at: now() });
      state.touch();
    }
    const who = issue.identifier ?? issue.id;
    const named = yours.map((m) => `${prLabel(m.pull)}, which you merged on ${utc(mergedMs(m))} UTC`).join(", and ");
    const text =
      `${who} waits for your approval, and no merge will record it: it has no open PR, and its hand-off names ${named}. ` +
      `If nothing else is missing, approve it: \`pch approve ${who}\`.`;
    await noteToBoard(ctx, companyId, `${text}\n\n${yours.map((m) => m.url).filter(Boolean).join("\n")}`.trimEnd(), { issue: who, prs: yours.map((m) => m.number) });
  }

  async function checkIssue(row, companyId, userId) {
    const issue = await api.request("GET", `/api/issues/${row.id}`);
    if (!approvalWaitingOn(issue, userId) || issue.executionBlocker || issue.executionRunId || issue.checkoutRunId) return;
    const who = issue.identifier ?? issue.id;
    const activity = await issueActivity(api, issue.id);
    const handedAt = handedToReviewAt(activity);
    if (!handedAt) return;
    const key = `${RECORD}${issue.id}:${handedAt}`;
    if (records.has(key) || dryRunSeen.has(key)) return;
    const left = (reason, extra = {}) => {
      if (said.has(`${key}|${reason}`)) return;
      said.add(`${key}|${reason}`);
      log("watchdog: an issue back at your approval stage after its PR merged is left to you", { issue: who, reason, ...extra });
    };

    // Its comments can name other issues' PRs: those neither approve it nor hold it back.
    const { merged, open, closed, others } = await decisions.ownPulls(issue);
    const newest = (list) => [...list].sort((a, b) => mergedMs(b) - mergedMs(a))[0];
    if (!merged.length) {
      if (open.length) return; // its own merge is still to come
      const other = newest(others);
      if (other) left(`${prLabel(other)} isn't this issue's own (no work product, title or branch says so)`, { pr: other.number });
      return noteMergedElsewhere(issue, companyId, handedAt);
    }
    if (open.length) return left(`${open.map((p) => prLabel(p)).join(", ")} ${open.length === 1 ? "is" : "are"} still open`);
    const latest = newest(merged);
    const p = latest.pull;
    const record = recordOf(latest);
    const githubBy = p.merged_by?.login ?? null;
    if (!mergedByYou(latest)) {
      return left(`${prLabel(p)} wasn't merged by you${githubBy ? ` (GitHub has @${githubBy})` : ""}, as far as the Helper knows`, { pr: p.number });
    }
    const mergedAt = mergedMs(latest) || record?.at || 0;
    if (!mergedAt) return left(`GitHub doesn't say when ${prLabel(p)} merged`, { pr: p.number });
    // Without the relay's record, only a recent merge: an old one is no decision on this round.
    if (!record && now() - mergedAt > MERGE_RECORD_MS) return left(`${prLabel(p)} merged more than a week ago, before the relay's record of your merges`, { pr: p.number });
    // A PR of the issue given up since the merge: something changed course.
    const dropped = closed.find((c) => ts(c.pull?.closed_at) > mergedAt);
    if (dropped) return left(`${prLabel(dropped)} was closed without merging after ${prLabel(p)} merged`, { pr: p.number });
    // You said something on the issue since the merge (asked for more at your stage, say):
    // the next decision is yours, not one to read from the merge.
    if (await commentedSince(issue.id, mergedAt)) return left(`you commented on it after ${prLabel(p)} merged`, { pr: p.number });
    // Or moved it without a word (a status change made with a comment is the comment's,
    // above: Paperclip logs it with source "comment", as the relay's own hand-back is).
    if (movedSince(activity, mergedAt)) return left(`you changed its status after ${prLabel(p)} merged`, { pr: p.number });

    // Handed back after the merge, or waiting on you for it when it was recorded elsewhere.
    const after = handedAt > mergedAt;
    if (after) {
      const keep = await decisions.mergeKeepsOpen(issue, { handOffOnly: true });
      if (keep) return left(keep.marker ? "its hand-off says the merge doesn't complete it" : `it has open child issues (${keep.children.join(", ")})`, { pr: p.number });
    } else {
      const texts = await decisions.handOffTexts(issue);
      const completes = texts.some((t) => completesSaid(t, config.relayMergeCompletesMarker)) && !texts.some((t) => keepOpenSaid(t, config.relayMergeKeepOpenMarker));
      if (!record?.decided || record.decided === who || !completes) {
        return left("it was at your approval stage before the merge, and its hand-off doesn't say the merge completes it", { pr: p.number, decidedOn: record?.decided ?? null });
      }
    }

    // New commits on the PR's branch since it merged are work no PR has brought in.
    if (p.head?.ref && p.head?.sha) {
      let branch;
      try {
        branch = await github.branch(latest.repo, p.head.ref);
      } catch (err) {
        if (err?.status !== 404) throw err;
        branch = null; // deleted after the merge, as usual
      }
      if (branch?.commit?.sha && branch.commit.sha !== p.head.sha) {
        return left(`its branch has moved on since ${prLabel(p)} merged`, { pr: p.number, branch: p.head.ref });
      }
    }

    const by = record?.by ?? githubBy;
    const sha = (p.merge_commit_sha ?? record?.sha ?? "").slice(0, 12) || "no sha";
    const why = after
      ? "It came back to your approval stage after the merge, and its hand-off doesn't say there is more to do."
      : `It was waiting on you for the same merge, which was recorded on ${record.decided}, and its hand-off says the merge completes it.`;
    const comment = `Approved: ${prLabel(p)} merged into \`${p.base?.ref ?? record?.base ?? "?"}\` by @${by} (${sha}) on ${utc(mergedAt)} UTC. ${why}\n\n${p.html_url ?? ""}`.trimEnd();
    const extra = { issue: who, pr: p.number, repo: latest.repo, mergedAt: new Date(mergedAt).toISOString(), handedAt: new Date(handedAt).toISOString(), after };
    if (config.dryRun) {
      dryRunSeen.add(key);
      log("watchdog: would approve an issue back at your approval stage after you merged its PR (dry run)", extra);
      return;
    }
    records.set(key, { count: 1, at: now() });
    state.touch();
    const result = await decisions.decide({ pr: p, identifiers: [who], kind: "approve", comment, target: { issue, waiting: true } });
    if (result?.action === "approve") {
      stats.mergedApprovals = (stats.mergedApprovals ?? 0) + 1;
      await noteToBoard(ctx, companyId, `${who}: back at your approval stage after you merged ${prLabel(p)}; approved, as your merge would have been. ${why}`, { ...extra, level: "info", approved: true });
      return;
    }
    await noteToBoard(ctx, companyId, `${who}: back at your approval stage after you merged ${prLabel(p)}, but the approval wasn't recorded (${result?.reason ?? result?.action ?? "unknown"}). It is yours to approve.`, { ...extra, result: result?.action ?? null });
  }

  return { check };
}
