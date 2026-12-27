import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { captureOutput, setup } from "./helpers.mjs";
import { ids, uuid } from "./fake-paperclip.mjs";
import * as cmd from "../src/commands.mjs";
import { colourEnabled, colours, plain } from "../src/colour.mjs";
import { writeJson } from "../src/store.mjs";
import { pull, startFakeGitHub } from "./fake-github.mjs";

function agents(db) {
  const make = (name, adapterConfig, extra = {}) => {
    const a = { id: uuid(), companyId: ids.company, name, adapterType: "claude_local", adapterConfig, status: "idle", ...extra };
    db.agents.push(a);
    return a;
  };
  return {
    a: make("Alpha", { model: "claude-opus-5", effort: "xhigh", env: { X: "1" } }),
    b: make("Beta", { model: "claude-opus-5", effort: "high" }),
    c: make("Gamma", { model: "claude-sonnet-5" }),
  };
}

test("set-model previews, then changes only the model and keeps everything else", async (t) => {
  const env = await setup();
  t.after(env.close);
  const { a, b, c } = agents(env.db);
  const preview = await captureOutput(() => cmd.setModel(env.ctx, "claude-opus-5", "claude-opus-5.5"));
  assert.match(preview.join("\n"), /would change Alpha: claude-opus-5 → claude-opus-5.5 \(effort xhigh kept\)/);
  assert.equal(a.adapterConfig.model, "claude-opus-5");

  const lines = await captureOutput(() => cmd.setModel(env.ctx, "claude-opus-5", "claude-opus-5.5", { apply: true }));
  assert.deepEqual(a.adapterConfig, { model: "claude-opus-5.5", effort: "xhigh", env: { X: "1" } });
  assert.equal(b.adapterConfig.model, "claude-opus-5.5");
  assert.equal(c.adapterConfig.model, "claude-sonnet-5");
  assert.equal(lines.filter((l) => l.startsWith("changed")).length, 2);
});

test("set-model warns before moving Codex agents to a model cost sync can't price", async (t) => {
  const env = await setup();
  t.after(env.close);
  const make = (name, model) => {
    const a = { id: uuid(), companyId: ids.company, name, adapterType: "codex_local", adapterConfig: { model, modelReasoningEffort: "high" }, status: "idle" };
    env.db.agents.push(a);
    return a;
  };
  const a = make("Cody", "gpt-6.1-sol");
  make("Rex", "gpt-6.1-sol");

  const priced = (await captureOutput(() => cmd.setModel(env.ctx, "gpt-6.1-sol", "gpt-6.2-sol"))).join("\n");
  assert.doesNotMatch(priced, /no price/);
  assert.match(priced, /would change Cody: gpt-6.1-sol → gpt-6.2-sol \(effort high kept\)/);

  const unpriced = await captureOutput(() => cmd.setModel(env.ctx, "gpt-6.1-sol", "gpt-9-sol", { apply: true }));
  assert.match(unpriced[0], /Cost sync has no price for gpt-9-sol: the Codex agents' runs on it won't be synced until it has one/);
  assert.match(unpriced[0], /prices\.json/);
  assert.equal(unpriced.filter((l) => /no price/.test(l)).length, 1, "said once, not per agent");
  assert.equal(a.adapterConfig.model, "gpt-9-sol", "the warning doesn't stop the move");

  // A model in the data directory's prices.json is priced.
  fs.writeFileSync(env.ctx.config.costPricesFile, JSON.stringify({ models: { "gpt-9-sol": [{ from: "2026-01-01", input: 1, cachedInput: 0.1, output: 5 }] } }));
  const own = (await captureOutput(() => cmd.setModel(env.ctx, "gpt-9-sol", "gpt-6.2-sol"))).join("\n");
  assert.doesNotMatch(own, /no price/);
  make("Lex", "gpt-6.2-sol");
  const back = (await captureOutput(() => cmd.setModel(env.ctx, "gpt-6.2-sol", "gpt-9-sol"))).join("\n");
  assert.doesNotMatch(back, /no price/);
});

test("set-model says nothing about prices for Claude agents or with cost sync off", async (t) => {
  const env = await setup();
  t.after(env.close);
  agents(env.db);
  const claude = (await captureOutput(() => cmd.setModel(env.ctx, "claude-opus-5", "claude-opus-9"))).join("\n");
  assert.doesNotMatch(claude, /no price/);
  env.db.agents.push({ id: uuid(), companyId: ids.company, name: "Cody", adapterType: "codex_local", adapterConfig: { model: "gpt-6.1-sol" }, status: "idle" });
  const off = (await captureOutput(() => cmd.setModel(env.makeCtx({ COST_SYNC: "false" }), "gpt-6.1-sol", "gpt-9-sol"))).join("\n");
  assert.doesNotMatch(off, /no price/);
});

test("set-model flags an agent that lost settings", async (t) => {
  const env = await setup();
  t.after(env.close);
  const { a } = agents(env.db);
  a.dropOnPatch = ["effort"];
  let lines;
  await assert.rejects(async () => {
    lines = await captureOutput(() => cmd.setModel(env.ctx, "claude-opus-5", "x", { apply: true }));
  }, /need checking/);
});

test("approve refuses when the decision isn't waiting on you; changes refuses without a comment", async (t) => {
  const env = await setup();
  t.after(env.close);
  const issue = {
    id: uuid(),
    identifier: "ACM-4",
    companyId: ids.company,
    status: "in_review",
    executionState: { status: "pending", currentParticipant: { type: "agent", agentId: "qa" } },
  };
  env.db.issues.push(issue);
  await assert.rejects(cmd.decide(env.ctx, "approve", "ACM-4", ""), /isn't waiting on you \(current participant: agent qa\)\. Nothing changed/);
  await assert.rejects(cmd.decide(env.ctx, "changes", "ACM-4", ""), /needs a comment/);
  assert.equal(env.db.patches.length, 0);

  issue.executionState.currentParticipant = { type: "user", userId: ids.user };
  await captureOutput(() => cmd.decide(env.ctx, "approve", "acm-4", ""));
  assert.deepEqual(env.db.patches[0].body, { status: "done", comment: "Approved.\n\n_Sent with Paperclip Helper (`pch`)._" });
});

// An issue Paperclip blocked for the board whose PR has merged (PR #57, in GITHUB_REPOS).
async function blockedMerged(t, { pr = { state: "closed", merged: true }, env: extra = {} } = {}) {
  const gh = await startFakeGitHub();
  t.after(gh.close);
  const env = await setup({ env: { GITHUB_TOKEN: gh.token, GITHUB_API: gh.url, GITHUB_REPOS: "org/app", ...extra } });
  t.after(env.close);
  const issue = {
    id: uuid(), identifier: "ACM-57", companyId: ids.company, status: "blocked", assigneeAgentId: uuid(),
    executionPolicy: { stages: [{ id: "s1", type: "approval", participants: [{ type: "user", userId: ids.user }] }] },
  };
  env.db.issues.push(issue);
  env.db.workProducts[issue.id] = [{ type: "pull_request", url: "https://github.com/org/app/pull/57" }];
  gh.pulls["org/app"] = [pull(57, pr)];
  return { env, gh, issue };
}

test("approve on a blocked issue whose PR has merged: back to its approval stage with a comment, then approved", async (t) => {
  const { env, issue } = await blockedMerged(t);
  const lines = await captureOutput(() => cmd.decide(env.ctx, "approve", "ACM-57", ""));
  assert.deepEqual(env.db.patches.map((p) => p.body), [
    { status: "in_review", comment: "Board: back to the approval stage after Paperclip blocked it. PR #57 merged, so the board approves it next.\n\n_Sent with Paperclip Helper (`pch`)._" },
    { status: "done", comment: "Approved.\n\n_Sent with Paperclip Helper (`pch`)._" },
  ]);
  assert.equal(issue.status, "done");
  assert.deepEqual(lines, ["ACM-57: blocked with PR #57 merged; back to its approval stage, then approved (done)."]);
});

test("approve on a blocked issue refuses, changing nothing: its PR still open, a hold, an open blocker, no merged PR, or no GitHub token", async (t) => {
  const open = await blockedMerged(t, { pr: { state: "open" } });
  await assert.rejects(cmd.decide(open.env.ctx, "approve", "ACM-57", ""), /ACM-57 is blocked, and PR #57 is still open\. Nothing changed\./);
  assert.equal(open.env.db.patches.length, 0);

  const held = await blockedMerged(t);
  held.issue.executionBlocker = { cause: "legacy_execution_requires_reconciliation" };
  await assert.rejects(cmd.decide(held.env.ctx, "approve", "ACM-57", ""), /held for reconciliation \(legacy_execution_requires_reconciliation\): release the hold first\. Nothing changed\./);

  const blocker = await blockedMerged(t);
  blocker.issue.blockedBy = [{ id: uuid(), identifier: "ACM-56", status: "in_progress" }];
  await assert.rejects(cmd.decide(blocker.env.ctx, "approve", "ACM-57", ""), /it is blocked by ACM-56\. Nothing changed\./);

  const none = await blockedMerged(t);
  none.env.db.workProducts[none.issue.id] = [];
  await assert.rejects(cmd.decide(none.env.ctx, "approve", "ACM-57", ""), /ACM-57 is blocked, and no merged PR of its own was found in GITHUB_REPOS\. Nothing changed\./);

  const bare = await blockedMerged(t, { env: { GITHUB_TOKEN: "" } });
  await assert.rejects(cmd.decide(bare.env.ctx, "approve", "ACM-57", ""), /needs GITHUB_TOKEN or GITHUB_TOKEN_FILE to check\. Nothing changed\./);
  for (const e of [held, blocker, none, bare]) assert.equal(e.env.db.patches.length, 0);
});

// A comment of the agent's on the blocked issue, and another issue's PR on GitHub.
function agentSays(env, issue, body) {
  env.db.comments.push({ id: uuid(), issueId: issue.id, identifier: issue.identifier, authorType: "agent", authorAgentId: uuid(), authorUserId: null, body, createdAt: new Date().toISOString() });
}
const elsewhere = (gh, number, fields = {}) => {
  const p = pull(number, { title: `ACM-1: another change ${number}`, ...fields });
  gh.pulls["org/app"].push(p);
  return p.html_url;
};
const MERGED = { state: "closed", merged: true };

test("approve on a blocked issue whose own PR has merged: other issues' PRs its comments mention, open or merged, neither stop it nor are named", async (t) => {
  const { env, gh, issue } = await blockedMerged(t);
  agentSays(env, issue, `Done. ${elsewhere(gh, 58)} builds on it, and ${elsewhere(gh, 59, MERGED)} fixed the blocker.`);
  const lines = await captureOutput(() => cmd.decide(env.ctx, "approve", "ACM-57", ""));
  assert.equal(issue.status, "done");
  assert.match(env.db.patches[0].body.comment, /PR #57 merged, so the board approves it next\./);
  assert.deepEqual(lines, ["ACM-57: blocked with PR #57 merged; back to its approval stage, then approved (done)."]);
  for (const text of [...lines, ...env.db.patches.map((p) => p.body.comment)]) assert.doesNotMatch(text, /#5[89]/);
});

test("approve on a blocked issue never takes another issue's merge for its own: refused, nothing changed, the PR named", async (t) => {
  for (const [what, own, mention] of [
    ["its own closed without merging, a link", { state: "closed", merged: false }, (url) => `The fix went in with ${url}.`],
    ["none listed, a bare number", null, () => "The fix went in with PR #58."],
  ]) {
    const { env, gh, issue } = await blockedMerged(t, own ? { pr: own } : {});
    if (!own) env.db.workProducts[issue.id] = [];
    agentSays(env, issue, mention(elsewhere(gh, 58, MERGED)));
    await assert.rejects(
      cmd.decide(env.ctx, "approve", "ACM-57", ""),
      /ACM-57 is blocked, and no merged PR of its own was found in GITHUB_REPOS\. Its comments name PR #58, which merged: check whether that covers this issue, and if so approve it in Paperclip\. Nothing changed\./,
      what,
    );
    assert.equal(issue.status, "blocked", what);
    assert.equal(env.db.patches.length, 0, what);
  }
});

test("approve on a blocked issue refuses while its own PR is open, though another issue's has merged", async (t) => {
  const { env, gh, issue } = await blockedMerged(t, { pr: { state: "open" } });
  agentSays(env, issue, `It builds on ${elsewhere(gh, 58, MERGED)}.`);
  await assert.rejects(cmd.decide(env.ctx, "approve", "ACM-57", ""), /ACM-57 is blocked, and PR #57 is still open\. Nothing changed\./);
  assert.equal(env.db.patches.length, 0);
});

test("approve on a blocked issue: an open PR that names no other issue may be its own, and one behind many mentions is found", async (t) => {
  const { env, gh, issue } = await blockedMerged(t);
  agentSays(env, issue, `The follow-up is ${elsewhere(gh, 60, { title: "Follow-up" })}.`);
  await assert.rejects(cmd.decide(env.ctx, "approve", "ACM-57", ""), /PR #60 is still open/);

  const far = await blockedMerged(t);
  const others = [61, 62, 63, 64].map((n) => elsewhere(far.gh, n, MERGED)).join(" ");
  agentSays(far.env, far.issue, `Checked against ${others}. Part two: ${elsewhere(far.gh, 65, { title: "ACM-57: part two" })}`);
  await assert.rejects(cmd.decide(far.env.ctx, "approve", "ACM-57", ""), /PR #65 is still open/);
  for (const e of [env, far.env]) assert.equal(e.db.patches.length, 0);
});

test("approve on a blocked issue whose approval stage isn't yours: back in review, not approved, and says so", async (t) => {
  const { env, issue } = await blockedMerged(t);
  issue.executionPolicy.stages[0].participants = [{ type: "agent", agentId: "qa" }];
  const lines = await captureOutput(() => cmd.decide(env.ctx, "approve", "ACM-57", ""));
  assert.deepEqual(env.db.patches.map((p) => p.body.status), ["in_review"]);
  assert.match(lines.join("\n"), /^ACM-57: back in review \(PR #57 merged\), but its decision isn't waiting on you \(current participant: agent qa\)\. Not approved\.$/);
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;
});

test("comment posts the text as a comment, and needs both an issue and text", async (t) => {
  const env = await setup();
  t.after(env.close);
  env.db.issues.push({ id: uuid(), identifier: "ACM-4", companyId: ids.company, status: "todo" });
  await assert.rejects(cmd.comment(env.ctx, "ACM-4", ""), /usage: pch comment/);
  await assert.rejects(cmd.comment(env.ctx, undefined, "hi"), /usage: pch comment/);
  assert.equal(env.db.comments.length, 0);
  const lines = await captureOutput(() => cmd.comment(env.ctx, "acm-4", "Please rebase first."));
  assert.deepEqual(env.db.comments.map((c) => [c.identifier, c.body, c.via]), [["ACM-4", "Please rebase first.\n\n_Sent with Paperclip Helper (`pch`)._", "comment"]]);
  assert.deepEqual(env.db.patches, []);
  assert.deepEqual(lines, ["acm-4: comment added."]);
});

test("revoke revokes the key in Paperclip and deletes the file", async (t) => {
  const env = await setup();
  t.after(env.close);
  const token = env.ctx.readToken();
  const keyId = env.db.tokens[token].keyId;
  await captureOutput(() => cmd.revoke(env.ctx));
  assert.equal(env.db.tokens[token], undefined);
  assert.ok(env.db.keys.find((k) => k.id === keyId).revokedAt);
  assert.equal(fs.existsSync(env.ctx.config.tokenFile), false);
});

test("revoke keeps the file when Paperclip refuses, so you can retry", async (t) => {
  const env = await setup();
  t.after(env.close);
  env.fake.fail("POST", "/api/cli-auth/revoke-current", 500);
  await assert.rejects(cmd.revoke(env.ctx), /500/);
  assert.equal(fs.existsSync(env.ctx.config.tokenFile), true);
});

test("login swaps the temporary token for a named key and saves it", async (t) => {
  const env = await setup({ env: { PAPERCLIP_PUBLIC_URL: "https://paperclip.example.com" } });
  t.after(env.close);
  fs.rmSync(env.ctx.config.tokenFile);
  const approver = setInterval(() => {
    for (const ch of Object.values(env.db.challenges)) if (ch.status === "pending") env.fake.approve(ch.id);
  }, 50);
  t.after(() => clearInterval(approver));
  const lines = await captureOutput(() => cmd.login(env.ctx));
  assert.match(lines.join("\n"), /https:\/\/paperclip\.example\.com\/cli-auth\//);
  const saved = fs.readFileSync(env.ctx.config.tokenFile, "utf8").trim();
  assert.ok(saved.startsWith("pcp_board_"));
  const key = env.db.keys.find((k) => env.db.tokens[saved]?.keyId === k.id);
  assert.equal(key.name, "paperclip-helper");
  assert.ok(Date.parse(key.expiresAt) > Date.now() + 360 * 86_400_000);
  // The temporary token was revoked.
  const temp = Object.values(env.db.challenges)[0].boardApiToken;
  assert.equal(env.db.tokens[temp], undefined);
});

test("status and health read the service's status file", async (t) => {
  const env = await setup();
  t.after(env.close);
  await assert.rejects(cmd.health(env.ctx), /no recent heartbeat/);
  writeJson(env.ctx.config.statusFile, {
    version: "1.0.0",
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    relay: { on: false },
    watchdog: {
      on: true, lastTickAt: new Date().toISOString(), nudges: 3, heals: 1, lastTickMs: 40, ciLoopsRestored: 1, ciBackstops: 2, ciBackstopsPulled: 1, ciBackstopsRaised: 1,
      lastTick: {
        requests: 412, shared: 138,
        checks: [{ name: "hand-offs", ms: 12_340, requests: 210 }, { name: "blocked issues", ms: 900, requests: 1 }],
        slowest: [{ kind: "GET /api/issues/:id/runs", count: 210, ms: 113_400, avgMs: 540, maxMs: 2100 }],
      },
      github: { reads: 30, notModified: 21 },
    },
    costSync: { on: true, posted: 5, postedCents: 1234, unpriced: { "gpt-9": 2 } },
  });
  const ok = await captureOutput(() => cmd.health(env.ctx));
  assert.deepEqual(ok, ["ok"]);
  const lines = (await captureOutput(() => cmd.status(env.ctx))).join("\n");
  assert.match(lines, /^Paperclip Helper 1\.0\.0: running since /m);
  assert.match(lines, /^Watchdog: on\. Last check .* \(40 ms\)\.$/m);
  // What the last check cost, so a slow one shows where its time went.
  assert.match(lines, /^  Requests to Paperclip: 412, and 138 answers reused within the check\.$/m);
  assert.match(lines, /^  Slowest parts: hand-offs 12\.3 s \(210 requests\), blocked issues 900 ms \(1 request\)\.$/m);
  assert.match(lines, /^  Slowest requests: GET \/api\/issues\/:id\/runs: 210 × 540 ms avg, 2.1 s max\.$/m);
  assert.match(lines, /^  GitHub reads since start: 30, 21 answered "not modified"/m);
  assert.match(
    lines,
    /^  Since start: 3 nudges, 1 blocker repaired, 1 issue taken out of Paperclip's disposition repair, 2 CI backstop monitors scheduled \(1 brought forward for a finished run left unreported; 1 on an issue left in todo, moved to in progress\)\.$/m,
  );
  assert.match(lines, /^Cost sync: on\. .*5 runs \(\$12\.34\) posted since start/m);
  assert.match(lines, /Not priced: gpt-9 \(2 runs\)/);
  assert.match(lines, /as Operator; key "paperclip-helper", no expiry/);
  // A Paperclip that reports no version or commit adds nothing to the line.
  assert.match(lines, /^Paperclip: \S+ as Operator/m);
  env.db.build = { version: "2026.1001.0", commit: "0123abc4567890abcdef0123456789abcdef0123" };
  const withBuild = (await captureOutput(() => cmd.status(env.ctx))).join("\n");
  assert.match(withBuild, /^Paperclip: \S+ \(2026\.1001\.0, commit 0123abc\) as Operator/m);
  process.exitCode = 0;
});

test("probe reports reachability and the hostname guard as JSON", async (t) => {
  const env = await setup({ allowedHosts: ["localhost"] });
  t.after(env.close);
  const guarded = JSON.parse((await captureOutput(() => cmd.probe(env.ctx)))[0]);
  assert.deepEqual({ ok: guarded.ok, code: guarded.code, hostname: guarded.hostname }, { ok: false, code: "hostname_guard", hostname: "127.0.0.1" });
  const ok = JSON.parse((await captureOutput(() => cmd.probe(env.ctx, `http://localhost:${env.fake.port}`)))[0]);
  assert.equal(ok.ok, true);
  assert.equal(ok.deploymentMode, "authenticated");
  process.exitCode = 0;
});

test("check shows the key, its companies and prefixes", async (t) => {
  const env = await setup();
  t.after(env.close);
  const lines = (await captureOutput(() => cmd.check(env.ctx))).join("\n");
  assert.match(lines, /Key belongs to: Operator <operator@example.com>/);
  assert.match(lines, /Company: Acme \(issue prefix ACM\)/);
  assert.ok(path.isAbsolute(env.ctx.config.tokenFile));
});

test("check reads each repository's PRs as a list and one on its own, and says which failed", async (t) => {
  const gh = await startFakeGitHub();
  t.after(gh.close);
  const env = await setup({
    env: {
      GITHUB_WEBHOOK_SECRET: "s",
      GITHUB_OWNER_LOGIN: "Owner",
      GITHUB_REPOS: "org/app,org/empty",
      RELAY_PORT: "0",
      RELAY_FIX_CONFLICTS: "true",
      GITHUB_TOKEN: gh.token,
      GITHUB_API: gh.url,
    },
  });
  t.after(env.close);
  gh.pulls["org/app"] = [pull(41), pull(42)];
  const original = process.exitCode;
  t.after(() => {
    process.exitCode = original;
  });

  let lines = (await captureOutput(() => cmd.check(env.ctx))).join("\n");
  assert.match(lines, /GitHub: GITHUB_TOKEN reads org\/app \(2 open PRs; PR #41 read on its own too\)/);
  assert.match(lines, /GitHub: GITHUB_TOKEN reads org\/empty \(0 open PRs\)/);
  assert.ok(gh.requests.some((r) => r.path === "/repos/org/app/pulls/41"));
  assert.ok(!process.exitCode);

  gh.fail["GET pull 41"] = 404;
  lines = (await captureOutput(() => cmd.check(env.ctx))).join("\n");
  assert.match(lines, /GitHub: GITHUB_TOKEN lists org\/app's PRs \(2 open PRs\), but reading PR #41 on its own failed: GET \/repos\/org\/app\/pulls\/41 → 404: Not Found$/m);
  assert.equal(process.exitCode, 1);
});

test("update explains that it runs on the host, and how to get there", async () => {
  const text = (await captureOutput(() => cmd.update())).join("\n");
  assert.match(text, /install\.sh \| bash/);
  assert.match(text, /docker compose pull && docker compose up -d/);
});

test("wrapper prints the host-side pch scripts, which handle update and pass the rest on", () => {
  for (const kind of ["sh", "ps1"]) {
    const script = cmd.wrapperScript(kind);
    assert.match(script, /update/);
    assert.match(script, /run --rm helper/);
    assert.match(script, new RegExp(`wrapper ${kind}`), `pch.${kind} refreshes itself`);
  }
  assert.match(cmd.wrapperScript("sh"), /^#!\/bin\/sh\n/);
  assert.ok(![...cmd.wrapperScript("ps1")].some((c) => c.charCodeAt(0) > 127), "pch.ps1 is ASCII for Windows PowerShell 5.1");
  assert.throws(() => cmd.wrapperScript("bat"), /wrapper sh\|ps1/);
});

function heldIssue(env, extra = {}) {
  const agent = { id: uuid(), companyId: ids.company, name: "Carla", adapterType: "claude_local", adapterConfig: {}, status: "idle" };
  env.db.agents.push(agent);
  const runId = uuid();
  const actionId = uuid();
  const issue = {
    id: uuid(),
    identifier: "ACM-52",
    companyId: ids.company,
    status: "todo",
    assigneeAgentId: agent.id,
    executionBlocker: {
      recoveryActionId: actionId,
      runId,
      agentId: agent.id,
      cause: "legacy_execution_requires_reconciliation",
      nextAction: "Automatic recovery stopped. Recorded work is preserved; actions with unverified outcomes will not be repeated.",
    },
    ...extra,
  };
  env.db.issues.push(issue);
  env.db.issueRuns[issue.id] = [
    { runId, agentId: agent.id, status: "cancelled", errorCode: "issue_reassigned", createdAt: "2026-10-01T20:20:58.977Z", finishedAt: "2026-10-01T20:21:30.000Z", processPid: null, processGroupId: null },
  ];
  // The run itself carries the process ids the issue's run list leaves out.
  env.db.heartbeatRuns.push({ id: runId, companyId: ids.company, agentId: agent.id, status: "cancelled", processPid: null, processGroupId: null });
  env.db.queuedComments[issue.id] = {
    issueId: issue.id, queueId: uuid(), state: "deferred", targetRunId: null, revision: "r1", protocol: "legacy",
    entries: [{ id: uuid() }],
    executionWait: { reason: "process_identity_missing", message: "The previous run has no verified stop record. Paperclip cannot start this message yet." },
  };
  return { issue, agent, runId, actionId };
}

test("release previews a hold without changing anything", async (t) => {
  const env = await setup();
  t.after(env.close);
  const { issue, runId } = heldIssue(env);
  const lines = await captureOutput(() => cmd.release(env.ctx, "acm-52"));
  const text = lines.join("\n");
  assert.match(text, /held: legacy_execution_requires_reconciliation/);
  assert.match(text, new RegExp(`Held run: ${runId} \\(Carla\\)`));
  assert.match(text, /process: none recorded/);
  assert.match(text, /Saved messages: 1 \("The previous run has no verified stop record/);
  assert.match(text, /Paperclip can't release this by itself/);
  assert.match(text, /pch release acm-52 --apply/);
  assert.equal(env.db.resolutions, undefined);
  assert.deepEqual(env.db.interrupts, []);
  assert.ok(issue.executionBlocker);
});

test("release --apply reconciles the held run and delivers the saved messages", async (t) => {
  const env = await setup();
  t.after(env.close);
  const { issue, runId, actionId } = heldIssue(env);
  const lines = await captureOutput(() => cmd.release(env.ctx, "ACM-52", { apply: true }));
  const [res] = env.db.resolutions;
  assert.equal(res.body.actionId, actionId);
  assert.equal(res.body.outcome, "restored");
  assert.equal(res.body.sourceIssueStatus, "todo");
  assert.deepEqual(
    { runId: res.body.executionReconciliation.runId, providerStopped: res.body.executionReconciliation.providerStopped, actionOutcome: res.body.executionReconciliation.actionOutcome },
    { runId, providerStopped: true, actionOutcome: "mixed" },
  );
  assert.match(res.body.executionReconciliation.outcomeEvidence, /cancelled \(issue_reassigned\).*unverified/);
  assert.equal(issue.executionBlocker, null);
  assert.equal(env.db.interrupts.length, 1);
  assert.equal(env.db.interrupts[0].body.targetRunId, null);
  assert.match(lines.join("\n"), /hold released \(todo\)[\s\S]*Delivered 1 saved message\(s\) to Carla/);
});

test("release refuses a still-running run, a bad outcome, and an issue without a hold", async (t) => {
  const env = await setup();
  t.after(env.close);
  const { issue, runId } = heldIssue(env);
  // Still running, as both the issue's run list and the run itself say.
  env.db.issueRuns[issue.id][0].status = "running";
  env.db.heartbeatRuns.find((r) => r.id === runId).status = "running";
  await assert.rejects(cmd.release(env.ctx, "ACM-52", { apply: true }), /Not releasing: the run is still running/);
  await assert.rejects(cmd.release(env.ctx, "ACM-52", { outcome: "maybe" }), /--outcome must be one of/);
  await assert.rejects(cmd.release(env.ctx, undefined), /usage: pch release/);
  assert.equal(env.db.resolutions, undefined);

  issue.executionBlocker = null;
  const lines = await captureOutput(() => cmd.release(env.ctx, "ACM-52", { apply: true }));
  assert.match(lines.join("\n"), /no execution hold/);
});

test("colour: on a terminal only, NO_COLOR off, FORCE_COLOR on anywhere", () => {
  assert.equal(colourEnabled({}, { isTTY: true }), true);
  assert.equal(colourEnabled({}, { isTTY: false }), false);
  assert.equal(colourEnabled({ NO_COLOR: "1" }, { isTTY: true }), false);
  assert.equal(colourEnabled({ TERM: "dumb" }, { isTTY: true }), false);
  assert.equal(colourEnabled({ FORCE_COLOR: "1" }, { isTTY: false }), true);
  assert.equal(colourEnabled({ FORCE_COLOR: "0" }, { isTTY: true }), false);
  assert.equal(colours({ enabled: false }).red("x"), "x");
  assert.equal(colours({ enabled: true }).red("x"), "\x1b[31mx\x1b[39m");
});

test("slowness: a check against the interval, a part against a sixth and half of it, requests against fixed times", () => {
  assert.equal(cmd.slowness(20_000, { intervalSec: 60 }), null);
  assert.equal(cmd.slowness(30_000, { intervalSec: 60 }), "yellow");
  assert.equal(cmd.slowness(190_667, { intervalSec: 60 }), "red");
  assert.equal(cmd.slowness(9_000, { intervalSec: 60, what: "part" }), null);
  assert.equal(cmd.slowness(12_000, { intervalSec: 60, what: "part" }), "yellow");
  assert.equal(cmd.slowness(40_000, { intervalSec: 60, what: "part" }), "red");
  assert.equal(cmd.slowness(80, { what: "request" }), null);
  assert.equal(cmd.slowness(400, { what: "request" }), "yellow");
  assert.equal(cmd.slowness(1500, { what: "request" }), "red");
  assert.equal(cmd.slowness(2100, { what: "longest" }), "yellow");
});

test("status: sections apart, and in colour on a terminal: on green, off yellow, errors red, slow timings yellow or red", async (t) => {
  const env = await setup();
  t.after(env.close);
  writeJson(env.ctx.config.statusFile, {
    version: "1.0.0",
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    relay: { on: false },
    watchdog: {
      on: true, lastTickAt: new Date().toISOString(), lastTickMs: 190_667, stuck: 2, lastError: "hand-offs: timeout",
      lastTick: {
        requests: 412, shared: 138,
        checks: [{ name: "hand-offs", ms: 120_300, requests: 210 }, { name: "blocked issues", ms: 900, requests: 4 }],
        slowest: [{ kind: "GET /api/issues/:id/runs", count: 210, ms: 113_400, avgMs: 540, maxMs: 6100 }],
      },
    },
    costSync: { on: true, posted: 5, postedCents: 1234 },
  });
  const was = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = "1";
  let lines;
  try {
    lines = await captureOutput(() => cmd.status(env.ctx));
  } finally {
    if (was === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = was;
  }
  const text = lines.join("\n");
  const R = (s) => `\x1b[31m${s}\x1b[39m`;
  const G = (s) => `\x1b[32m${s}\x1b[39m`;
  const Y = (s) => `\x1b[33m${s}\x1b[39m`;
  assert.equal(lines[0], "", "a blank line before");
  assert.equal(lines.at(-1), "", "and after");
  assert.ok(text.includes(`: ${G("running")} since`));
  assert.ok(text.includes(`Relay\x1b[22m: ${Y("off")}.`));
  assert.ok(text.includes(`Watchdog\x1b[22m: ${G("on")}. Last check `));
  assert.ok(text.includes(`(${R("190.7 s")}).`), "a check three times the interval is red");
  assert.ok(text.includes(`hand-offs ${R("120.3 s")} (210 requests)`));
  assert.ok(text.includes(`blocked issues 900 ms (4 requests)`), "a quick part stays plain");
  assert.ok(text.includes(`210 × ${Y("540 ms")} avg, ${R("6.1 s")} max`));
  assert.ok(text.includes(Y("2 issues stuck behind a deferred wake: see the log.")));
  assert.ok(text.includes(R("Last error: hand-offs: timeout")));
  // A blank line between the sections.
  const plainLines = lines.map(plain);
  for (const head of ["Relay:", "Watchdog:", "Cost sync:", "Paperclip:"]) {
    const i = plainLines.findIndex((l) => l.startsWith(head));
    assert.ok(i > 0 && plainLines[i - 1] === "", `${head} has a blank line before it`);
  }
  process.exitCode = 0;
});

test("models says why a paused agent is paused: its holds, a pause Paperclip hasn't finished, and since when", async (t) => {
  const env = await setup();
  t.after(env.close);
  const make = (name, extra) => env.db.agents.push({ id: uuid(), companyId: ids.company, name, adapterType: "claude_local", adapterConfig: { model: "claude-opus-5" }, ...extra });
  make("Stuck", { status: "paused", lifecycleState: "pausing", lifecycleHolds: [], pauseReason: null, pausedAt: "2026-01-15T09:30:35.346Z" });
  make("Yours", { status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual"], pauseReason: "manual", pausedAt: "2026-09-29T09:40:16.521Z" });
  make("Older", { status: "paused", pauseReason: "budget", pausedAt: "2026-10-01T08:00:00Z" }); // a Paperclip before lifecycle holds
  make("Working", { status: "idle", lifecycleState: "ready", lifecycleHolds: [] });
  const lines = await captureOutput(() => cmd.models(env.ctx));
  const line = (name) => lines.find((l) => l.startsWith(name));
  assert.match(line("Stuck"), /paused \(no hold, still pausing, since 2026-01-15 09:30 UTC\)$/);
  assert.match(line("Yours"), /paused \(manual, since 2026-09-29 09:40 UTC\)$/);
  assert.match(line("Older"), /paused \(budget, since 2026-10-01 08:00 UTC\)$/);
  assert.match(line("Working"), /idle$/);
});

test("check says what a merge does to an issue in review with you that has no review stages", async (t) => {
  const env = await setup();
  t.after(() => env.close());
  const issue = { id: uuid(), identifier: "ACM-77", companyId: ids.company, title: "No stages", status: "in_review", assigneeUserId: ids.user, executionPolicy: null, executionState: null };
  env.db.issues.push(issue);
  const lines = async (ctx = env.ctx) => (await captureOutput(() => cmd.check(ctx, "ACM-77"))).join("\n");
  assert.match(await lines(), /It has no review stages\. A merge of its own PR by you closes it \(status done\) if its hand-off says "Merge completes this issue", and otherwise only adds a comment\./);
  assert.match(await lines(env.makeCtx({ RELAY_DONE_WITHOUT_STAGES: "false" })), /A merge would only add a comment/);
  issue.status = "in_progress";
  assert.match(await lines(), /A merge would only add a comment/);
});
