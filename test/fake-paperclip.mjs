// A small in-memory stand-in for the parts of Paperclip's API the helper uses.
// Tests seed `db`, run a component, then inspect `db` and `requests`.

import http from "node:http";
import crypto from "node:crypto";

export const ids = {
  company: "c0000000-0000-4000-8000-000000000001",
  user: "u-operator",
};

let counter = 0;
export const uuid = () => {
  counter += 1;
  return `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
};

export function emptyDb() {
  return {
    companies: [{ id: ids.company, name: "Acme", issuePrefix: "ACM" }],
    users: { [ids.user]: { id: ids.user, name: "Operator", email: "operator@example.com" } },
    tokens: {}, // token → { userId, keyId }
    keys: [], // { id, name, expiresAt, userId, revokedAt }
    challenges: {},
    agents: [],
    issues: [],
    projects: [], // { id, companyId, name }
    comments: [],
    patches: [],
    issueRuns: {}, // issueId → [{ runId, agentId, status, createdAt, finishedAt }]
    wakes: {}, // issueId → [{ kind, agentId, status, reason, requestedAt }], newest first
    queuedComments: {}, // issueId → { queueId, state, protocol, revision, targetRunId, entries }
    interrupts: [], // { issueId, body }
    recoveryActions: {}, // issueId → the active recovery action
    recoveryActionHistory: {}, // issueId → recovery actions no longer active (resolved by Paperclip's own sweep, say)
    blockerDiagnostics: {}, // issueId → { readiness, blockers }
    workProducts: {}, // issueId → [...]
    workspaceOps: {}, // workspaceId → [...]
    executionWorkspaces: [], // { id, companyId, sourceIssueId, mode, status, branchName, closedAt, readiness?, closeFails? }
    workspaceCloses: [], // ids of workspaces closed through PATCH /api/execution-workspaces/:id
    experimental: { enableIsolatedWorkspaces: true }, // GET /api/instance/settings/experimental
    heartbeatRuns: [], // { id, companyId, agentId, status, finishedAt, usageJson, contextSnapshot, createdAt, resultJson }
    runEvents: {}, // runId → [{ seq, eventType, payload }], oldest first
    costEvents: [],
    costIdempotency: true, // false: a Paperclip before 2026.10, which drops idempotencyKey
    costStatuses: COST_STATUSES, // OLD_COST_STATUSES: a Paperclip before "estimated" (2026.1012.0 and earlier)
    hangAfterRecording: 0, // the next N cost posts are recorded but never answered
    activity: [],
    budgets: { policies: [] },
    interactions: {}, // issueId → [{ id, kind, status, addresseeAgentId, addresseeUserId, createdByAgentId, payload, createdAt }]
    created: [], // issues created through POST /api/companies/:id/issues
    documents: {}, // issueId → { key → { body, latestRevisionId, … } }
    // Off by default: with it on, a board update or comment wakes the issue's assignee
    // as Paperclip does (a queued run in issueRuns), for tests that check the wake.
    simulateWakes: false,
    // Paperclip 2026.10's agent lifecycle, off by default (see POST /api/agents/:id/pause).
    lifecycleStates: false,
    stuckPauses: new Set(), // agent ids whose pause never finishes (a run or lease that can't be cleaned up)
    // The lifecycle worker finishing an agent's pause or resume: `pausing` becomes
    // `paused` (or goes straight on to resuming when no hold is left), `resuming`
    // becomes ready.
    finishLifecycle(agent) {
      if (agent.lifecycleState === "pausing") agent.lifecycleState = agent.lifecycleHolds?.length ? "paused" : "resuming";
      if (agent.lifecycleState === "resuming") Object.assign(agent, { lifecycleState: "ready", status: "idle", pausedAt: null, pauseReason: null, lifecycleHolds: [] });
    },
  };
}

const GUARD =
  "This hostname is not allowed for this Paperclip instance. If you want to allow a hostname, run npx paperclipai allowed-hostname <host>.";

// A comment by the key's user, with the fields Paperclip's comment list carries.
function boardComment(issue, body, via, who) {
  return {
    id: uuid(), issueId: issue.id, identifier: issue.identifier, body, via,
    authorType: "user", authorUserId: who?.userId ?? null, authorAgentId: null, createdAt: new Date().toISOString(),
  };
}

// Paperclip's cost statuses: since paperclipai/paperclip#14997, and before it.
export const COST_STATUSES = ["reported", "estimated", "unpriced"];
export const OLD_COST_STATUSES = ["reported", "unpriced"];

// Paperclip's record of a blockers-resolved wake (routes/issues.ts, and the recovery's
// liveness backstop, 2026.1106.0): an `issue.blockers_resolved_wake_emitted` activity on
// the dependent, with the woken agent and the run the wake made (details.wakeupRunId,
// null when the wake was deferred or skipped).
export function blockersResolvedWake(db, dependent, { agentId = dependent.assigneeAgentId, runId = null, source = "workspace.finalize", blockerIds = [], at = new Date().toISOString() } = {}) {
  const entry = {
    id: uuid(), companyId: dependent.companyId, actorType: "system", actorId: "issue_update", agentId,
    action: "issue.blockers_resolved_wake_emitted", entityType: "issue", entityId: dependent.id,
    details: { source, wakeupRunId: runId, idempotencyKey: null, resolvedBlockerIssueId: blockerIds[0] ?? null, blockerIssueIds: blockerIds },
    createdAt: at,
  };
  db.activity.push(entry);
  return entry;
}

// A pending card an agent saved on its issue for a person to answer (no addressee agent),
// as GET /api/issues/:id/interactions lists it.
export function boardCard(db, issue, { kind = "ask_user_questions", createdByAgentId = issue.assigneeAgentId, addresseeUserId = null, at = new Date().toISOString(), prompt = "Which option should I take?" } = {}) {
  const card = {
    id: uuid(), issueId: issue.id, kind, status: "pending", addresseeAgentId: null, addresseeUserId, createdByAgentId,
    payload: { questions: [{ id: "q1", prompt }] }, createdAt: at,
  };
  (db.interactions[issue.id] ??= []).push(card);
  return card;
}
const BILLING_TYPES = ["metered_api", "subscription_included", "subscription_overage", "credits", "fixed", "unknown"];
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Zod's string().datetime(): UTC only, so a "Z" and no offset.
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;

// Like Paperclip's createCostEventSchema (packages/shared/src/validators/cost.ts):
// the issues, in Zod's shape, of a cost event it would refuse. Unknown fields are dropped, not refused.
export function costEventIssues(body, statuses = COST_STATUSES) {
  const issues = [];
  const issue = (field, message, code = "invalid_type") => issues.push({ code, path: [field], message });
  const b = body && typeof body === "object" ? body : {};
  if (typeof b.agentId !== "string" || !GUID.test(b.agentId)) issue("agentId", "Invalid GUID", "invalid_format");
  for (const f of ["issueId", "projectId", "goalId", "heartbeatRunId"]) {
    if (b[f] != null && (typeof b[f] !== "string" || !GUID.test(b[f]))) issue(f, "Invalid GUID", "invalid_format");
  }
  for (const f of ["provider", "model"]) {
    if (typeof b[f] !== "string" || !b[f]) issue(f, "Too small: expected string to have >=1 characters", "too_small");
  }
  if (b.biller !== undefined && (typeof b.biller !== "string" || !b.biller)) issue("biller", "Too small: expected string to have >=1 characters", "too_small");
  const oneOf = (values) => `Invalid option: expected one of ${values.map((v) => JSON.stringify(v)).join("|")}`;
  if (b.billingType !== undefined && !BILLING_TYPES.includes(b.billingType)) issue("billingType", oneOf(BILLING_TYPES), "invalid_value");
  if (b.costStatus !== undefined && !statuses.includes(b.costStatus)) issues.push({ code: "invalid_value", values: statuses, path: ["costStatus"], message: oneOf(statuses) });
  for (const f of ["inputTokens", "cachedInputTokens", "outputTokens", "costCents"]) {
    if (b[f] === undefined && f !== "costCents") continue;
    if (!Number.isInteger(b[f])) issue(f, "Invalid input: expected int");
    else if (b[f] < 0) issue(f, "Too small: expected number to be >=0", "too_small");
  }
  if (typeof b.occurredAt !== "string" || !ISO_UTC.test(b.occurredAt)) issue("occurredAt", "Invalid ISO datetime", "invalid_format");
  return issues;
}

export async function startFake({ db = emptyDb(), allowedHosts = null } = {}) {
  const requests = [];
  const failures = []; // { method, path (regex), status, body, times, hang, delay }

  // Like Paperclip's issue run list (GET /api/issues/:id/runs, seen on 2026.1207.0): it
  // withholds the run's error text (error: null) and trims resultJson to a summary, so a
  // board cancel's error and cancelledByActorType are only on GET /api/heartbeat-runs/:id.
  const LISTED_RESULT_KEYS = ["stopReason", "timeoutFired", "timeoutSource", "timeoutConfigured", "effectiveTimeoutSec", "executionCancellation"];
  const listedRun = (entry) => {
    const detail = db.heartbeatRuns.find((r) => r.id === (entry.runId ?? entry.id));
    const result = entry.resultJson ?? detail?.resultJson ?? null;
    const trimmed = result && typeof result === "object"
      ? Object.fromEntries(LISTED_RESULT_KEYS.filter((k) => k in result).map((k) => [k, result[k]]))
      : null;
    return { ...entry, error: null, resultJson: trimmed };
  };

  // Like Paperclip's PATCH /api/issues/:id and issue-comment-wakeup: a board user's
  // comment, or a move out of blocked or backlog to todo, wakes the assignee unless the
  // issue is done or cancelled or the agent can't be invoked (agent-eligibility.ts).
  // Only with db.simulateWakes: the other tests predate it and count runs themselves.
  const wakeAssignee = (issue, reason) => {
    if (!db.simulateWakes || !issue.assigneeAgentId || ["done", "cancelled"].includes(issue.status)) return;
    const agent = db.agents.find((a) => a.id === issue.assigneeAgentId);
    if (!agent || ["paused", "terminated", "pending_approval"].includes(agent.status)) return;
    const runs = (db.issueRuns[issue.id] ??= []);
    // One wake per issue and agent at a time: a later one coalesces into the queued run.
    if (runs.some((r) => r.agentId === agent.id && r.status === "queued")) return;
    // The same run in the company's run list, as Paperclip lists it (heartbeat-runs).
    const runId = uuid();
    const run = { id: runId, runId, companyId: issue.companyId, agentId: agent.id, status: "queued", reason, createdAt: new Date().toISOString() };
    runs.unshift(run);
    db.heartbeatRuns.push(run);
  };
  // A comment on an issue held for reconciliation (any hold the fake doesn't lift on a
  // comment): Paperclip saves its wake behind the hold (queued-comments, deferred). A board
  // user's comment on a held issue that is blocked with no unresolved blocker also reopens
  // it to todo (the comment reopen, a direct update), which clears a policy monitor
  // (monitorClearReasonForIssue). Seen on 2026.1106.0: a watchdog comment on a held issue
  // moved it blocked → todo and the hold stayed.
  const saveBehindHold = (issue, comment, body) => {
    if (issue.status === "blocked" && !/^agent/.test(db.meSource ?? "board_key") && !(issue.blockedBy ?? []).some((b) => !["done", "cancelled"].includes(b.status))) {
      issue.status = "todo";
      if (issue.executionPolicy?.monitor) {
        const { monitor: _gone, ...rest } = issue.executionPolicy;
        issue.executionPolicy = rest.stages?.length ? rest : null;
        if (issue.executionState?.monitor) issue.executionState = { ...issue.executionState, monitor: { ...issue.executionState.monitor, status: "cleared", clearReason: "invalid_status", nextCheckAt: null } };
      }
    }
    (db.wakes[issue.id] ??= []).unshift({ kind: "wake_request", agentId: issue.assigneeAgentId, status: "deferred_issue_execution", reason: "issue_commented", requestedAt: new Date().toISOString() });
    const q = (db.queuedComments[issue.id] ??= { issueId: issue.id, queueId: uuid(), state: "deferred", targetRunId: null, revision: "r1", protocol: "legacy", entries: [] });
    q.entries = [...(q.entries ?? []), { comment: { id: comment.id, body }, position: q.entries?.length ?? 0 }];
  };
  const heldForReconciliation = (issue) => {
    const hold = issue.executionBlocker;
    if (hold?.cause !== "legacy_execution_requires_reconciliation") return false;
    const source = db.heartbeatRuns.find((r) => r.id === hold.runId);
    return source?.errorCode !== "agent_paused" && issue.executionState?.status !== "pending";
  };
  // An issue's blockers as Paperclip shows them: identifier and status from the blocker
  // itself where the fake has it, else as the test listed them.
  const blockerRows = (issue) =>
    (issue.blockedBy ?? []).map((b) => {
      const row = db.issues.find((i) => i.id === b.id);
      return row ? { ...b, identifier: b.identifier ?? row.identifier, status: b.status ?? row.status } : b;
    });
  const issueByRef = (ref) => db.issues.find((i) => i.id === ref || i.identifier?.toUpperCase() === String(ref).toUpperCase());
  const actor = (req) => {
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    return token ? db.tokens[token] ?? { invalid: true } : null;
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : undefined;
    const url = new URL(req.url, "http://fake");
    const p = url.pathname;
    const q = url.searchParams;
    requests.push({ method: req.method, path: p + url.search, body, host: req.headers.host });
    // A test's hook: change the world between two of the helper's requests.
    db.onRequest?.(req.method, p + url.search);
    const send = (status, data) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(data === undefined ? "" : JSON.stringify(data));
    };

    if (allowedHosts) {
      const host = (req.headers.host ?? "").replace(/:\d+$/, "");
      if (!allowedHosts.includes(host)) return send(403, { error: GUARD });
    }
    // A failure matches the path, or the path with its query (to fail one listing).
    const failure = failures.find((f) => f.method === req.method && (f.path.test(p) || f.path.test(p + url.search)) && f.times !== 0);
    if (failure) {
      if (failure.times > 0) failure.times -= 1;
      if (failure.hang) return; // never answer
      if (failure.delay) await new Promise((resolve) => setTimeout(resolve, failure.delay));
      // A slow answer (no status): answered as usual, only later.
      if (failure.status != null) return send(failure.status, failure.body ?? { error: "injected failure" });
    }

    const who = actor(req);
    if (who?.invalid && p !== "/api/health") return send(401, { error: "Agent token did not verify; obtain fresh credentials and retry" });
    let m;

    // ---- health and auth
    // Like Paperclip, the version and commit are only told to an authenticated caller.
    if (p === "/api/health") {
      const build = who && !who.invalid ? db.build ?? {} : {};
      // db.serverInfo ({ processStartedAt, git }): Paperclip's process, also only for an authenticated caller.
      const info = who && !who.invalid && db.serverInfo ? { serverInfo: db.serverInfo } : {};
      return send(200, { status: "ok", deploymentMode: "authenticated", deploymentExposure: "private", ...build, ...info });
    }
    if (p === "/api/cli-auth/challenges" && req.method === "POST") {
      const id = uuid();
      const secret = `pcp_cli_auth_${crypto.randomBytes(8).toString("hex")}`;
      const boardApiToken = `pcp_board_${crypto.randomBytes(24).toString("hex")}`;
      db.challenges[id] = { id, secret, boardApiToken, status: "pending" };
      return send(201, {
        id,
        token: secret,
        boardApiToken,
        approvalPath: `/cli-auth/${id}?token=${secret}`,
        approvalUrl: null,
        pollPath: `/cli-auth/challenges/${id}`,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        suggestedPollIntervalMs: 1000,
      });
    }
    if ((m = p.match(/^\/api\/cli-auth\/challenges\/([^/]+)$/)) && req.method === "GET") {
      const ch = db.challenges[m[1]];
      if (!ch || q.get("token") !== ch.secret) return send(404, { error: "CLI auth challenge not found" });
      return send(200, { id: ch.id, status: ch.status });
    }
    if (p === "/api/cli-auth/me") {
      if (!who) return send(401, { error: "Board authentication required" });
      return send(200, {
        userId: who.userId,
        user: db.users[who.userId],
        companyIds: db.companies.map((c) => c.id),
        source: db.meSource ?? "board_key", // a test can make the key something other than a board user's
        keyId: who.keyId,
      });
    }
    if (p === "/api/board-api-keys" && req.method === "POST") {
      if (!who) return send(401, { error: "Board authentication required" });
      const id = uuid();
      const token = `pcp_board_${crypto.randomBytes(24).toString("hex")}`;
      const key = { id, name: body.name, expiresAt: body.expiresAt ?? null, userId: who.userId, revokedAt: null };
      db.keys.push(key);
      db.tokens[token] = { userId: who.userId, keyId: id };
      return send(201, { ...key, token });
    }
    if (p === "/api/board-api-keys" && req.method === "GET") {
      return send(200, db.keys.filter((k) => k.userId === who?.userId && !k.revokedAt));
    }
    if (p === "/api/cli-auth/revoke-current" && req.method === "POST") {
      const token = (req.headers.authorization ?? "").slice(7);
      const entry = db.tokens[token];
      if (!entry) return send(400, { error: "Current board API key context is required" });
      delete db.tokens[token];
      const key = db.keys.find((k) => k.id === entry.keyId);
      if (key) key.revokedAt = new Date().toISOString();
      return send(200, { revoked: true, keyId: entry.keyId });
    }
    if (!who) return send(401, { error: "Board authentication required" });

    // ---- companies
    if ((m = p.match(/^\/api\/companies\/([^/]+)$/))) {
      const c = db.companies.find((x) => x.id === m[1]);
      return c ? send(200, c) : send(404, { error: "Company not found" });
    }
    // Paperclip's inbox dismissals (routes/inbox-dismissals.ts): a board user's own, per item key.
    if ((m = p.match(/^\/api\/companies\/([^/]+)\/inbox-dismissals$/)) && req.method === "POST") {
      if (!/^(approval|join|run|attention):.+$/.test(String(body?.itemKey ?? ""))) return send(400, { error: "Unsupported inbox item key" });
      db.dismissals = [...(db.dismissals ?? []), { companyId: m[1], ...body }];
      return send(201, { itemKey: body.itemKey, kind: body.kind ?? "dismiss" });
    }
    if ((m = p.match(/^\/api\/companies\/([^/]+)\/agents$/))) {
      // Like Paperclip (services/agents.ts list): terminated agents are left out.
      // db.agentListLag (id → fields): the list showing an agent as it was a moment ago,
      // while GET /api/agents/:id has it as it is (seen after a pause on 2026.1207.0).
      return send(200, db.agents.filter((a) => a.companyId === m[1] && a.status !== "terminated").map((a) => ({ ...a, ...(db.agentListLag?.[a.id] ?? {}) })));
    }
    if ((m = p.match(/^\/api\/companies\/([^/]+)\/issues$/)) && req.method === "GET") {
      let list = db.issues.filter((i) => i.companyId === m[1]);
      if (q.get("status")) {
        const statuses = q.get("status").split(",");
        list = list.filter((i) => statuses.includes(i.status));
      }
      if (q.get("parentId")) list = list.filter((i) => i.parentId === q.get("parentId"));
      if (q.get("executionWorkspaceId")) list = list.filter((i) => i.executionWorkspaceId === q.get("executionWorkspaceId"));
      if (q.get("sortField") === "id") list = [...list].sort((a, b) => (a.id < b.id ? -1 : 1));
      if (q.get("afterId")) list = list.filter((i) => i.id > q.get("afterId"));
      const limit = Math.min(Number(q.get("limit") ?? 500), 1000);
      // Like Paperclip, list rows don't carry the execution state.
      return send(200, list.slice(0, limit).map((i) => ({ ...i, executionState: null })));
    }
    if ((m = p.match(/^\/api\/companies\/([^/]+)\/issues$/)) && req.method === "POST") {
      // Like Paperclip's issue create: a title is required; the identifier is the next number.
      if (!body?.title) return send(400, { error: "Validation error" });
      const company = db.companies.find((c) => c.id === m[1]);
      if (!company) return send(404, { error: "Company not found" });
      const n = 1 + Math.max(0, ...db.issues.map((i) => Number(String(i.identifier ?? "").split("-")[1]) || 0));
      const issue = { id: uuid(), identifier: `${company.issuePrefix}-${n}`, companyId: m[1], status: "backlog", updatedAt: new Date().toISOString(), ...body };
      db.issues.push(issue);
      db.created.push(issue);
      return send(201, issue);
    }
    if ((m = p.match(/^\/api\/companies\/([^/]+)\/heartbeat-runs$/))) {
      const limit = Math.min(Number(q.get("limit") ?? 1000), 1000);
      const list = db.heartbeatRuns
        // `unlisted`: a run past the latest 1,000 Paperclip lists, still there by its id.
        .filter((r) => r.companyId === m[1] && !r.unlisted && (!q.get("agentId") || r.agentId === q.get("agentId")))
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .slice(0, limit);
      return send(200, list);
    }
    if ((m = p.match(/^\/api\/companies\/([^/]+)\/projects$/)) && req.method === "GET") {
      return send(200, db.projects.filter((pr) => pr.companyId === m[1]));
    }
    if ((m = p.match(/^\/api\/companies\/([^/]+)\/cost-events$/)) && req.method === "POST") {
      const issues = costEventIssues(body, db.costStatuses);
      if (issues.length) return send(400, { error: "Validation error", details: issues });
      if (body.issueId && !db.issues.some((i) => i.id === body.issueId)) return send(422, { error: "Issue not found" });
      // Like createCostEventInTransaction: a projectId must be a project of the company.
      if (body.projectId) {
        const project = db.projects.find((pr) => pr.id === body.projectId);
        if (!project) return send(404, { error: "Project not found" });
        if (project.companyId !== m[1]) return send(422, { error: "Project does not belong to company" });
      }
      // Paperclip 2026.10 records a receipt once per idempotencyKey: the same receipt
      // again returns the first, a different one is a 409. Older versions drop the key.
      let receipt = body;
      if (!db.costIdempotency) {
        const { idempotencyKey: _dropped, ...rest } = body;
        receipt = rest;
      } else if (body.idempotencyKey) {
        const existing = db.costEvents.find((e) => e.idempotencyKey === body.idempotencyKey);
        if (existing) {
          const { id: _id, companyId: _c, ...was } = existing;
          const same = JSON.stringify(Object.entries(was).sort()) === JSON.stringify(Object.entries(body).sort());
          return same ? send(201, existing) : send(409, { error: "Idempotency key already used for a different cost receipt" });
        }
      }
      const event = { id: uuid(), companyId: m[1], ...receipt };
      db.costEvents.push(event);
      db.activity.push({ action: "cost.reported", actorType: "user", actorId: who.userId, entityType: "cost_event", entityId: event.id, runId: body.heartbeatRunId ?? null });
      if (db.hangAfterRecording > 0) {
        db.hangAfterRecording -= 1;
        return; // recorded, but the answer never comes
      }
      return send(201, event);
    }
    if ((m = p.match(/^\/api\/companies\/([^/]+)\/activity$/))) {
      // Newest first, like Paperclip's activity list, filtered by entityType and entityId.
      const type = q.get("entityType");
      const entity = q.get("entityId");
      return send(200, db.activity.filter((a) => (!type || a.entityType === type) && (!entity || a.entityId === entity)).slice().reverse());
    }
    if ((m = p.match(/^\/api\/companies\/([^/]+)\/costs\/by-agent$/)) && req.method === "GET") {
      // Like Paperclip's costs.byAgent: cost events in [from, to], summed per agent.
      const from = Date.parse(q.get("from") ?? "") || 0;
      const to = Date.parse(q.get("to") ?? "") || Infinity;
      const rows = new Map();
      for (const e of db.costEvents) {
        const at = Date.parse(e.occurredAt ?? "");
        if (e.companyId !== m[1] || !(at >= from && at <= to)) continue;
        const row = rows.get(e.agentId) ?? { agentId: e.agentId, costCents: 0, eventCount: 0 };
        row.costCents += e.costCents ?? 0;
        row.eventCount += 1;
        rows.set(e.agentId, row);
      }
      return send(200, [...rows.values()]);
    }
    if ((m = p.match(/^\/api\/companies\/([^/]+)\/budgets\/overview$/))) {
      return send(200, { companyId: m[1], ...db.budgets });
    }

    // ---- runs
    if ((m = p.match(/^\/api\/heartbeat-runs\/([^/]+)$/))) {
      const run = db.heartbeatRuns.find((r) => r.id === m[1]);
      return run ? send(200, run) : send(404, { error: "Heartbeat run not found" });
    }
    if ((m = p.match(/^\/api\/heartbeat-runs\/([^/]+)\/events$/))) {
      return send(200, db.runEvents[m[1]] ?? []);
    }
    // Like Paperclip's POST /api/heartbeat-runs/:id/cancel (routes/agents.ts, 2026.1207.0): board
    // only; the run ends cancelled, stamped as the board's ("Cancelled by a board operator",
    // resultJson.cancelledByActorType "user"). With db.holdOnBoardCancel, the run's issue is then
    // held for reconciliation behind it, as Paperclip holds an issue behind a cancelled run that executed.
    if ((m = p.match(/^\/api\/heartbeat-runs\/([^/]+)\/cancel$/)) && req.method === "POST") {
      if (!who?.userId) return send(403, { error: "Board access required" });
      const run = db.heartbeatRuns.find((r) => r.id === m[1]);
      if (!run) return send(404, { error: "Heartbeat run not found" });
      db.runCancels = [...(db.runCancels ?? []), { runId: run.id, body: body ?? null }];
      if (["queued", "running", "scheduled_retry"].includes(run.status)) {
        const at = new Date(db.now?.() ?? Date.now()).toISOString();
        Object.assign(run, {
          status: "cancelled", errorCode: "cancelled", error: "Cancelled by a board operator", finishedAt: at, updatedAt: at,
          resultJson: { ...(run.resultJson ?? {}), cancelledByActorType: "user", cancelledByUserId: who.userId },
        });
        for (const list of Object.values(db.issueRuns)) {
          for (const r of list) if ((r.runId ?? r.id) === run.id) Object.assign(r, { status: "cancelled", errorCode: "cancelled", finishedAt: at });
        }
        const issue = db.holdOnBoardCancel && db.issues.find((i) => i.id === run.contextSnapshot?.issueId);
        if (issue) {
          const actionId = uuid();
          issue.executionBlocker = {
            recoveryActionId: actionId, runId: run.id, agentId: run.agentId, cause: "legacy_execution_requires_reconciliation", runStatus: "cancelled",
            runError: "Cancelled by a board operator", canContinue: false, canRetry: false, savedMessageCount: 0,
          };
          issue.status = "blocked";
          db.recoveryActions[issue.id] = { id: actionId, kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", status: "active", ownerType: "board", sourceRunId: run.id };
        }
      }
      return send(200, run);
    }

    // ---- agents
    // Like Paperclip's POST /api/agents/:id/pause and /resume (routes/agents.ts): a board
    // pause records pausedAt and pauseReason "manual" and cancels the agent's active runs.
    if ((m = p.match(/^\/api\/agents\/([^/]+)\/(pause|resume)$/)) && req.method === "POST") {
      const ACTIVE = ["queued", "running", "scheduled_retry"]; // heartbeat/recovery.ts cancels scheduled retries too
      const agent = db.agents.find((a) => a.id === m[1]);
      if (!agent) return send(404, { error: "Agent not found" });
      db.lifecycle = [...(db.lifecycle ?? []), { agentId: agent.id, action: m[2] }];
      // Paperclip 2026.10's lifecycle (modules/agent-lifecycle), when a test turns it on
      // with db.lifecycleStates: a pause is `pausing` until its worker has stopped every
      // run and lease (db.stuckPauses: agents whose pause never finishes), a resume is
      // `resuming` (shown as paused) until the worker finishes it (db.finishLifecycle).
      // Resuming an agent still `pausing` only lifts its holds, and Paperclip answers
      // with the agent as it was.
      if (db.lifecycleStates) {
        const at = new Date(db.now?.() ?? Date.now()).toISOString();
        let answer = agent;
        if (m[2] === "pause") {
          const holds = [...new Set([...(agent.lifecycleHolds ?? []), "manual"])];
          if (["paused", "pausing"].includes(agent.lifecycleState)) Object.assign(agent, { lifecycleHolds: holds, pauseReason: holds[0] });
          else Object.assign(agent, { status: "paused", lifecycleState: "pausing", lifecycleHolds: holds, pauseReason: "manual", pausedAt: at });
          if (!db.stuckPauses?.has(agent.id)) db.finishLifecycle(agent);
        } else {
          const holds = (agent.lifecycleHolds ?? []).filter((h) => ["budget", "company_archived", "company_paused"].includes(h));
          if (agent.lifecycleState === "pausing" || holds.length) {
            answer = structuredClone(agent);
            Object.assign(agent, { lifecycleHolds: holds, pauseReason: holds[0] ?? null });
          } else if (agent.lifecycleState === "paused") {
            Object.assign(agent, { lifecycleState: "resuming", lifecycleHolds: [], pauseReason: null });
          }
        }
        db.activity.push({ action: `agent.${m[2]}d`, entityType: "agent", entityId: agent.id, createdAt: at });
        return send(200, answer);
      }
      if (m[2] === "pause") {
        // db.now: a test's own clock, when it runs on one.
        if (agent.status !== "paused") Object.assign(agent, { status: "paused", pausedAt: new Date(db.now?.() ?? Date.now()).toISOString(), pauseReason: "manual" });
        for (const runs of Object.values(db.issueRuns)) {
          for (const r of runs) if (r.agentId === agent.id && ACTIVE.includes(r.status)) Object.assign(r, { status: "cancelled", errorCode: "agent_paused" });
        }
        for (const r of db.heartbeatRuns) if (r.agentId === agent.id && ACTIVE.includes(r.status)) Object.assign(r, { status: "cancelled", errorCode: "agent_paused" });
      } else {
        Object.assign(agent, { status: "idle", pausedAt: null, pauseReason: null });
      }
      // Both are in the activity log ("agent.paused", "agent.resumed").
      db.activity.push({ action: `agent.${m[2]}d`, entityType: "agent", entityId: agent.id, createdAt: new Date(db.now?.() ?? Date.now()).toISOString() });
      return send(200, agent);
    }
    if ((m = p.match(/^\/api\/agents\/([^/]+)$/))) {
      const agent = db.agents.find((a) => a.id === m[1]);
      if (!agent) return send(404, { error: "Agent not found" });
      if (req.method === "PATCH") {
        if (body.adapterConfig) {
          agent.adapterConfig = { ...agent.adapterConfig, ...body.adapterConfig };
          for (const k of agent.dropOnPatch ?? []) delete agent.adapterConfig[k];
        }
        return send(200, agent);
      }
      return send(200, agent);
    }

    // ---- issues
    if ((m = p.match(/^\/api\/issues\/([^/]+)(\/.*)?$/))) {
      const issue = issueByRef(decodeURIComponent(m[1]));
      if (!issue) return send(404, { error: "Issue not found" });
      const rest = m[2] ?? "";
      if (rest === "" && req.method === "GET") {
        // Like Paperclip, each blocker carries its identifier and status. `db.hideBlockers`
        // answers without them, as an issue read before a blocker was linked.
        const shown = db.hideBlockers ? { ...issue, blockedBy: [] } : issue.blockedBy ? { ...issue, blockedBy: blockerRows(issue) } : issue;
        // Like Paperclip (routes/issues.ts): the issue carries a compact copy of its workspace.
        // null when the issue has no workspace or its row is gone; read without a privacy check.
        if (db.noInlineWorkspace) return send(200, shown);
        const ws = issue.executionWorkspaceId ? db.executionWorkspaces.find((w) => w.id === issue.executionWorkspaceId) : null;
        return send(200, { ...shown, currentExecutionWorkspace: ws ? { ...ws } : null });
      }
      if (rest === "" && req.method === "PATCH") {
        if (body.comment && issue.paused) return send(409, { error: "Task is paused. Resume it before sending a message." });
        // Like Paperclip's issue update (services/issues.ts): no move to in progress while a
        // blocker isn't done (a cancelled one stays unresolved), a change request at a review
        // stage included. The refusal names each blocker (listUnresolvedBlockerDetails).
        if (body.status === "in_progress" && !body.blockedByIssueIds) {
          const open = blockerRows(issue).filter((b) => b.status !== "done");
          if (open.length) {
            const unresolvedBlockers = open.map((b) => ({ issueId: b.id, identifier: b.identifier ?? null, title: null, reason: "not_done" }));
            return send(422, { error: "Issue is blocked by unresolved blockers", details: { unresolvedBlockerIssueIds: open.map((b) => b.id), unresolvedBlockers } });
          }
        }
        db.patches.push({ issueId: issue.id, identifier: issue.identifier, body });
        const before = issue.status;
        let workflowAssigned = false;
        // Paperclip's applyIssueExecutionStageTransition (services/issue-execution-policy.ts):
        // with a stage pending, its participant decides; anyone else on the board who
        // moves the issue out of review dissolves the stage and decides nothing.
        const stage = issue.executionState?.status === "pending" ? issue.executionState : null;
        const decider = stage?.currentParticipant?.type === "user" && who?.userId && stage.currentParticipant.userId === who.userId;
        if (stage && decider && ["done", "in_progress"].includes(body.status)) {
          if (!String(body.comment ?? "").trim()) return send(422, { error: `${body.status === "done" ? "Approving a review or approval stage" : "Requesting changes"} requires a comment.` });
          if (body.status === "done" && issue.nextStages?.length) {
            // Approving a stage that isn't the last moves the issue to the next stage, still in review.
            const next = issue.nextStages.shift();
            issue.executionState = { status: "pending", currentStageType: next.type, currentParticipant: next.participant, returnAssignee: stage.returnAssignee ?? null };
            issue.status = "in_review";
          } else if (body.status === "done") {
            // The last stage approved: the review is complete (buildCompletedState).
            issue.executionState = {
              ...stage, status: "completed", currentStageType: null, currentParticipant: null, reviewRequest: null, lastDecisionOutcome: "approved", changesRequestedCount: 0,
            };
            issue.status = "done";
          } else {
            // Changes requested: back to the implementer who submitted the work
            // (returnAssignee), which the comment then wakes.
            if (!stage.returnAssignee) return send(422, { error: "This execution stage has no return assignee" });
            issue.executionState = { ...stage, status: "changes_requested", lastDecisionOutcome: "changes_requested", changesRequestedCount: 0 };
            Object.assign(issue, { status: "in_progress", assigneeAgentId: stage.returnAssignee.agentId ?? null, assigneeUserId: stage.returnAssignee.userId ?? null });
          }
        } else if (stage && body.status && body.status !== "in_review") {
          // A board override: the stage is gone, no decision is recorded, nothing returns.
          issue.executionState = null;
          issue.status = body.status;
        } else if (body.status === "in_review" && stage?.currentParticipant?.type === "agent") {
          // Like Paperclip's drifted-stage repair: moving an issue back to review re-pends
          // its stage and assigns it to the stage's participant.
          Object.assign(issue, { status: "in_review", assigneeAgentId: stage.currentParticipant.agentId, assigneeUserId: null });
        } else if (body.status === "in_review" && !stage && issue.executionPolicy?.stages?.[0]?.participants?.length && issue.status !== "in_review") {
          // Paperclip's workflow start (2026.1023.0): the first pending stage, the named
          // assignee as its participant when eligible (else the first), whoever had the
          // issue as the return assignee, the review request from the PATCH.
          const first = issue.executionPolicy.stages.find((st) => !(issue.executionState?.completedStageIds ?? []).includes(st.id)) ?? issue.executionPolicy.stages[0];
          const named = first.participants.find((pp) => pp.type === "agent" && pp.agentId === body.assigneeAgentId);
          const participant = named ?? first.participants.find((pp) => !(pp.type === "agent" && pp.agentId === issue.assigneeAgentId)) ?? first.participants[0];
          issue.executionState = {
            status: "pending", currentStageId: first.id ?? null, currentStageIndex: issue.executionPolicy.stages.indexOf(first), currentStageType: first.type,
            currentParticipant: { type: participant.type, agentId: participant.agentId ?? null, userId: participant.userId ?? null },
            returnAssignee: issue.assigneeAgentId ? { type: "agent", agentId: issue.assigneeAgentId, userId: null } : null,
            reviewRequest: body.reviewRequest ?? null, completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null, monitor: null, changesRequestedCount: 0,
          };
          Object.assign(issue, { status: "in_review", assigneeAgentId: participant.agentId ?? null, assigneeUserId: participant.userId ?? null });
          workflowAssigned = true; // the workflow assigns it
        } else if (body.status) {
          // Like Paperclip's policy transition: leaving done or cancelled clears the execution state.
          if (["done", "cancelled"].includes(issue.status) && !["done", "cancelled"].includes(body.status)) issue.executionState = null;
          issue.status = body.status;
        }
        if (body.blockedByIssueIds) issue.blockedBy = body.blockedByIssueIds.map((id) => ({ id }));
        // A reassignment on its own: the stage and the hold stay as they are.
        if ("assigneeAgentId" in body && !workflowAssigned) Object.assign(issue, { assigneeAgentId: body.assigneeAgentId, assigneeUserId: body.assigneeAgentId ? null : issue.assigneeUserId });
        let monitorCleared = false;
        if ("executionPolicy" in body) {
          // Like Paperclip's applyMonitorTransition: a policy sent without its monitor clears it ("manual").
          const had = issue.executionPolicy?.monitor;
          const policy = body.executionPolicy ? { ...body.executionPolicy } : null;
          const asked = policy?.monitor ?? null;
          if (asked && JSON.stringify(asked) !== JSON.stringify(had ?? null)) {
            // A new monitor (prepareIssueMonitorUpdate, applyMonitorTransition and
            // exhaustedMonitorClearReason, services/issue-execution-policy.ts in 2026.1023.0):
            // only on an issue in progress or in review assigned to an agent; nextCheckAt
            // ahead and timeoutAt after it; refused when the issue's attempt count, kept
            // across every monitor it has had, already reaches maxAttempts. The externalRef
            // is stored redacted (normalizeIssueExecutionPolicy), and scheduledBy is
            // "board" for a board user, "assignee" for the agent.
            const now = db.now?.() ?? Date.now();
            const status = body.status ?? issue.status;
            if (!["in_progress", "in_review"].includes(status) || !issue.assigneeAgentId || issue.assigneeUserId) {
              return send(422, { error: "Monitor can only be scheduled on issues assigned to an agent in in_progress or in_review" });
            }
            if (!(Date.parse(asked.nextCheckAt) > now)) return send(422, { error: "Monitor nextCheckAt must be in the future" });
            if (asked.timeoutAt && Date.parse(asked.timeoutAt) <= Date.parse(asked.nextCheckAt)) return send(422, { error: "Monitor timeoutAt must be later than nextCheckAt" });
            if (asked.maxAttempts != null && !(Number.isInteger(asked.maxAttempts) && asked.maxAttempts >= 1 && asked.maxAttempts <= 100)) {
              return send(400, { error: "Invalid execution policy" });
            }
            if (asked.notes != null && String(asked.notes).length > 500) return send(400, { error: "Invalid execution policy" });
            const attemptCount = issue.monitorAttemptCount ?? issue.executionState?.monitor?.attemptCount ?? 0;
            if ((asked.timeoutAt && Date.parse(asked.timeoutAt) <= now) || (asked.maxAttempts != null && attemptCount >= asked.maxAttempts)) {
              return send(422, { error: "Monitor bounds are already exhausted" });
            }
            const scheduledBy = /^agent/.test(db.meSource ?? "board_key") ? "assignee" : "board";
            const stored = {
              nextCheckAt: asked.nextCheckAt, notes: asked.notes ?? null, scheduledBy, kind: asked.kind ?? null, serviceName: asked.serviceName ?? null,
              externalRef: asked.externalRef ? "[redacted]" : null, timeoutAt: asked.timeoutAt ?? null, maxAttempts: asked.maxAttempts ?? null, recoveryPolicy: asked.recoveryPolicy ?? null,
            };
            policy.monitor = stored;
            issue.monitorAttemptCount = attemptCount;
            issue.executionState = {
              ...(issue.executionState ?? {}),
              monitor: { status: "scheduled", ...stored, attemptCount, lastTriggeredAt: issue.executionState?.monitor?.lastTriggeredAt ?? null, clearedAt: null, clearReason: null },
            };
            db.activity.push({ action: "issue.monitor_scheduled", entityType: "issue", entityId: issue.id, actorType: scheduledBy === "board" ? "user" : "agent", details: { ...stored }, createdAt: new Date(now).toISOString() });
          }
          // normalizeIssueExecutionPolicy: no stages and no monitor left is no policy.
          issue.executionPolicy = policy && (policy.stages?.length || policy.monitor) ? policy : null;
          if (had && !asked && issue.executionState?.monitor) {
            issue.executionState = { ...issue.executionState, monitor: { ...issue.executionState.monitor, status: "cleared", clearReason: "manual", nextCheckAt: null } };
          }
          monitorCleared = Boolean(had && !asked);
        }
        // A status Paperclip doesn't keep a monitor in clears it (monitorClearReasonForIssue).
        if (issue.executionPolicy?.monitor && !["in_progress", "in_review"].includes(issue.status)) {
          const reason = ["done", "cancelled"].includes(issue.status) ? issue.status : "invalid_status";
          const { monitor: _gone, ...rest } = issue.executionPolicy;
          issue.executionPolicy = rest.stages?.length ? rest : null;
          if (issue.executionState?.monitor) issue.executionState = { ...issue.executionState, monitor: { ...issue.executionState.monitor, status: "cleared", clearReason: reason, nextCheckAt: null } };
        }
        // Like Paperclip's issue update: with isolated workspaces off, the
        // workspace fields are dropped without an error.
        if (db.experimental?.enableIsolatedWorkspaces !== false) {
          for (const k of ["executionWorkspaceId", "executionWorkspacePreference", "executionWorkspaceSettings"]) {
            if (k in body) issue[k] = body[k];
          }
        }
        const patchComment = body.comment ? boardComment(issue, body.comment, "patch", who) : null;
        if (patchComment) db.comments.push(patchComment);
        issue.updatedAt = new Date().toISOString();
        // Paperclip's disposition guard (services/recovery/service.ts, with db.dispositionGuard):
        // a monitor cleared from an issue in todo or in progress, assigned to an agent, with
        // nothing running or queued there and the last run succeeded, leaves that run's
        // ending without a live path, and the guard queues its disposition repair at once.
        // A comment's wake in the same update joins that run (one wake per agent and issue),
        // so the agent starts as the repair. Seen on 2026.1117.0: the CI report's wake started
        // with wake reason issue_disposition_repair and the previous run's episode, 1/2.
        if (db.dispositionGuard && monitorCleared && ["todo", "in_progress"].includes(issue.status) && issue.assigneeAgentId && !issue.assigneeUserId) {
          const list = db.issueRuns[issue.id] ?? [];
          const going = list.some((r) => ["queued", "running", "scheduled_retry"].includes(r.status));
          const last = list.reduce((a, r) => (!a || Date.parse(r.finishedAt ?? r.createdAt ?? 0) > Date.parse(a.finishedAt ?? a.createdAt ?? 0) ? r : a), null);
          if (!going && last?.status === "succeeded") {
            db.dispositionRepairs = [...(db.dispositionRepairs ?? []), { issueId: issue.id, sourceRunId: last.runId ?? last.id, withComment: Boolean(body.comment) }];
            wakeAssignee(issue, "issue_disposition_repair");
          }
        }
        // Paperclip's recovery on a status change (2026.1117.0, with db.spentRepairs): it looks at
        // an issue as soon as its status changes, before the update's comment wake is queued. An
        // issue moved out of blocked to todo or in progress, assigned to an agent, with nothing
        // queued or going, no monitor and no pending stage, whose latest run was a legacy
        // disposition repair whose attempts are spent (contextSnapshot.legacyDispositionEpisode:
        // counted on that run, not on the issue), is blocked for the board again at once.
        // The comment's wake is queued after that, behind the block.
        if (db.spentRepairs && before === "blocked" && ["todo", "in_progress"].includes(issue.status) && issue.assigneeAgentId && !issue.assigneeUserId &&
            !issue.executionPolicy?.monitor && issue.executionState?.status !== "pending") {
          const list = db.issueRuns[issue.id] ?? [];
          const last = list.reduce((a, r) => (!a || Date.parse(r.createdAt ?? 0) > Date.parse(a.createdAt ?? 0) ? r : a), null);
          const episode = last?.contextSnapshot?.legacyDispositionEpisode;
          if (!list.some((r) => ["queued", "running", "scheduled_retry"].includes(r.status)) && last?.status === "succeeded" && episode && episode.attempt >= episode.maxAttempts) {
            issue.status = "blocked";
            db.comments.push({
              id: crypto.randomUUID(), issueId: issue.id, identifier: issue.identifier, authorAgentId: null, authorUserId: null, authorType: "system", createdAt: new Date(Date.now() + 1).toISOString(),
              body: "Paperclip exhausted the bounded original-owner disposition repair without a durable source-state change.\n\n- Attempts: 2/2\n- Terminal reason: `unchanged_source_state_exhausted`\n- Recovery owner: board",
            });
            db.reEscalations = [...(db.reEscalations ?? []), issue.id];
          }
        }
        if (patchComment && !body.status && heldForReconciliation(issue)) saveBehindHold(issue, patchComment, body.comment);
        else if (body.comment) wakeAssignee(issue, "issue_commented");
        else if (issue.status === "todo" && (before === "blocked" || before === "backlog")) wakeAssignee(issue, "issue_status_changed");
        return send(200, issue);
      }
      if (rest === "/comments" && req.method === "POST") {
        // Paperclip's assertBoardCommentNotPaused: a paused task tree refuses board comments.
        if (issue.paused) return send(409, { error: "Task is paused. Resume it before sending a message." });
        const comment = boardComment(issue, body.body, "comment", who);
        db.comments.push(comment);
        issue.updatedAt = new Date().toISOString();
        // Paperclip's admitExplicitNativeContinuation (on main): a hold a cancelled run
        // left (legacy_execution_requires_reconciliation) lifts only on a board user's comment
        // while the issue is assigned to that run's own agent, invokable, on a conversation
        // adapter; the comment's wake starts its run. Any other comment waits behind the hold.
        // Modelled only for a run a pause cancelled, the case seen working; other holds
        // have proofs of their own (a process, a stop record) the fake doesn't model.
        const hold = issue.executionBlocker;
        const source = hold ? db.heartbeatRuns.find((r) => r.id === hold.runId) : null;
        if (hold?.cause === "legacy_execution_requires_reconciliation" && source?.errorCode === "agent_paused") {
          const owner = db.agents.find((a) => a.id === hold.agentId);
          const user = !/^agent/.test(db.meSource ?? "board_key");
          const conversation = ["claude_local", "codex_local", "gemini_local", "cursor", "opencode_local", "paperclip_runner"].includes(owner?.adapterType);
          if (user && owner && conversation && issue.assigneeAgentId === owner.id && !["paused", "terminated", "pending_approval"].includes(owner.status)) {
            issue.executionBlocker = null;
            db.continuations = [...(db.continuations ?? []), { issueId: issue.id, agentId: owner.id, commentId: comment.id }];
            const runs = (db.issueRuns[issue.id] ??= []);
            const run = { id: uuid(), runId: null, companyId: issue.companyId, agentId: owner.id, status: "queued", reason: "issue_reopened_via_comment", createdAt: new Date().toISOString() };
            run.runId = run.id;
            runs.unshift(run);
            db.heartbeatRuns.push(run);
          } else {
            (db.wakes[issue.id] ??= []).unshift({ kind: "wake_request", agentId: issue.assigneeAgentId, status: "deferred_issue_execution", reason: "issue_commented", requestedAt: new Date().toISOString() });
          }
          return send(201, { id: comment.id, body: body.body });
        }
        // The same reopen on a held review its recovery set to blocked (measured on 2026.1023.0):
        // a direct status update, so the stage stays pending; the comment's wake is saved
        // behind the hold.
        if (issue.status === "blocked" && hold?.cause === "legacy_execution_requires_reconciliation" && issue.executionState?.status === "pending" &&
            !/^agent/.test(db.meSource ?? "board_key") && !(issue.blockedBy ?? []).some((b) => !["done", "cancelled"].includes(b.status))) {
          issue.status = "todo";
          (db.wakes[issue.id] ??= []).unshift({ kind: "wake_request", agentId: issue.assigneeAgentId, status: "deferred_issue_execution", reason: "issue_commented", requestedAt: new Date().toISOString() });
          const q = db.queuedComments[issue.id];
          if (q) q.entries = [...(q.entries ?? []), { comment: { id: comment.id, body: body.body }, position: q.entries?.length ?? 0 }];
          return send(201, { id: comment.id, body: body.body });
        }
        if (heldForReconciliation(issue)) {
          saveBehindHold(issue, comment, body.body);
          return send(201, { id: comment.id, body: body.body });
        }
        // Paperclip's comment reopen (routes/issues.ts, 2026.1023.0): a board user's comment on
        // a blocked issue with no unresolved blocker moves it to todo and wakes the assignee
        // (issue_reopened_via_comment). Modelled for an issue its recovery parked on a workspace
        // validation, where that comment is the board's explicit retry; `db.onReopen(issue, run)`
        // lets a test decide what the new run does.
        const parked = db.recoveryActions[issue.id];
        if (issue.status === "blocked" && parked?.kind === "workspace_validation" && !/^agent/.test(db.meSource ?? "board_key")) {
          issue.status = "todo";
          const owner = db.agents.find((a) => a.id === issue.assigneeAgentId);
          if (owner && !["paused", "terminated", "pending_approval"].includes(owner.status)) {
            const run = { id: uuid(), runId: null, companyId: issue.companyId, agentId: owner.id, status: "queued", reason: "issue_reopened_via_comment", createdAt: new Date().toISOString() };
            run.runId = run.id;
            (db.issueRuns[issue.id] ??= []).unshift(run);
            db.heartbeatRuns.push(run);
            db.onReopen?.(issue, run);
          }
          return send(201, { id: comment.id, body: body.body });
        }
        wakeAssignee(issue, "issue_commented");
        return send(201, { id: comment.id, body: body.body });
      }
      if (rest === "/runs") return send(200, (db.issueRuns[issue.id] ?? []).map(listedRun));
      if ((m = rest.match(/^\/documents\/([^/]+)$/))) {
        // Like Paperclip's issue documents: an update must name the latest revision (409 otherwise).
        const docs = (db.documents[issue.id] ??= {});
        const doc = docs[m[1]];
        if (req.method === "GET") return doc ? send(200, doc) : send(404, { error: "Document not found" });
        if (req.method === "PUT") {
          if (doc?.lockedAt) return send(409, { error: "Document is locked" });
          if (doc && body.baseRevisionId !== doc.latestRevisionId) return send(409, { error: "Document was updated by someone else" });
          const next = { key: m[1], title: body.title ?? null, format: body.format, body: body.body, latestRevisionId: uuid(), latestRevisionNumber: (doc?.latestRevisionNumber ?? 0) + 1 };
          docs[m[1]] = next;
          return send(doc ? 200 : 201, next);
        }
      }
      // Like Paperclip's activity.forIssue: the issue's whole log, newest first.
      if (rest === "/activity") return send(200, db.activity.filter((a) => a.entityType === "issue" && a.entityId === issue.id).slice().reverse());
      if ((m = rest.match(/^\/interactions\/([^/]+)\/respond$/)) && req.method === "POST") {
        // Like Paperclip: a pending ask_user_questions card takes answers [{ questionId, optionIds, otherText }].
        const card = (db.interactions[issue.id] ?? []).find((c) => c.id === m[1]);
        if (!card) return send(404, { error: "Interaction not found" });
        if (card.status !== "pending") return send(409, { error: "Interaction is not pending" });
        if (!Array.isArray(body?.answers)) return send(400, { error: "answers: expected array" });
        const questions = card.payload?.questions ?? [];
        for (const a of body.answers) {
          const q = questions.find((x) => x.id === a.questionId);
          if (!q) return send(422, { error: `Unknown question ${a.questionId}` });
          const ids = new Set((q.options ?? []).map((o) => o.id));
          if ((a.optionIds ?? []).some((id) => !ids.has(id))) return send(422, { error: `Unknown option for question ${q.id}` });
          if (q.selectionMode !== "multi" && (a.optionIds ?? []).length > 1) return send(422, { error: `Question ${q.id} takes one option` });
        }
        for (const q of questions) {
          const a = body.answers.find((x) => x.questionId === q.id);
          // A text question (its only option the free-text one) is answered by otherText alone, as Paperclip reads it.
          const textOnly = (q.options ?? []).length > 0 && (q.options ?? []).every((o) => o.freeText);
          const answered = textOnly ? Boolean(a?.otherText) : Boolean(a?.optionIds?.length || a?.otherText);
          if (q.required === true && !answered) return send(422, { error: `Question ${q.id} requires an answer` });
        }
        Object.assign(card, { status: "answered", result: { version: 1, answers: body.answers }, resolvedAt: new Date().toISOString(), resolvedByUserId: who.userId });
        return send(200, card);
      }
      if (rest === "/interactions" && req.method === "GET") {
        if (db.noInteractions) return send(404, { error: "Not found" });
        return send(200, db.interactions[issue.id] ?? []);
      }
      if (rest === "/work-products") return send(200, db.workProducts[issue.id] ?? []);
      if (rest === "/diagnostics/wakes") {
        return send(200, { issue: { id: issue.id, identifier: issue.identifier, status: issue.status, title: issue.title }, diagnosis: null, events: db.wakes[issue.id] ?? [] });
      }
      if (rest === "/queued-comments" && req.method === "GET") {
        return send(200, db.queuedComments[issue.id] ?? { issueId: issue.id, queueId: null, state: null, targetRunId: null, revision: "r0", protocol: "legacy", entries: [] });
      }
      if (rest === "/queued-comments/interrupt" && req.method === "POST") {
        // Paperclip 2026.916.1: targetRunId is required but nullable; a stale revision is a 409.
        if (!body?.queueId || !body.revision || !("targetRunId" in body)) return send(400, { error: "Validation error" });
        const queue = db.queuedComments[issue.id];
        if (!queue || queue.queueId !== body.queueId) return send(409, { error: "The queued message is no longer pending" });
        if (queue.revision !== body.revision) return send(409, { error: "The queued messages changed in another session" });
        db.interrupts.push({ issueId: issue.id, body });
        // Delivered: one run for the saved messages (with simulateWakes).
        if (!issue.executionBlocker) wakeAssignee(issue, "issue_commented");
        return send(200, queue);
      }
      if (rest === "/recovery-actions/resolve" && req.method === "POST") {
        // Paperclip: the board's reconciliation of a held run releases the hold.
        const hold = issue.executionBlocker;
        // The active recovery action when it isn't the hold's (a disposition repair escalated to
        // the board, say): resolved, the issue moved to sourceIssueStatus, and with "restored"
        // Paperclip starts the assignee's run (seen on 2026.1207.0, the board's own resolve).
        const active = db.recoveryActions[issue.id];
        if (active && active.id === body?.actionId && (!hold || hold.recoveryActionId !== body.actionId)) {
          if (!body.outcome || !body.sourceIssueStatus) return send(400, { error: "Validation error" });
          db.resolutions = [...(db.resolutions ?? []), { issueId: issue.id, body }];
          db.recoveryActionHistory[issue.id] = [{ ...active, status: body.outcome === "cancelled" ? "cancelled" : "resolved", outcome: body.outcome }, ...(db.recoveryActionHistory[issue.id] ?? [])];
          db.recoveryActions[issue.id] = null;
          issue.status = body.sourceIssueStatus;
          issue.updatedAt = new Date().toISOString();
          if (body.outcome === "restored" && !issue.executionBlocker) wakeAssignee(issue, "issue_recovery_restored");
          return send(200, { issue, replayed: false });
        }
        const r = body?.executionReconciliation;
        if (!body?.outcome || !body.sourceIssueStatus || (r && (r.providerStopped !== true || !r.runId || (r.outcomeEvidence ?? "").length < 20))) {
          return send(400, { error: "Validation error" });
        }
        if (!hold || hold.recoveryActionId !== body.actionId || (r && r.runId !== hold.runId)) return send(409, { error: "Recovery action is not active" });
        // Paperclip (routes/issues.ts, main): a reconciliation record goes with a
        // move to todo, and a move to todo for a reconciliation cause needs one; it must come
        // from the run's own agent as the assignee ("The recovery source or task owner changed").
        const reconcile = hold.cause === "legacy_execution_requires_reconciliation" && body.sourceIssueStatus === "todo";
        if (r && !reconcile) return send(409, { error: "An execution reconciliation must target the current execution recovery action and continue the task." });
        if (reconcile && !r) return send(409, { error: "An execution reconciliation is required to continue this task." });
        if (r && hold.agentId && issue.assigneeAgentId && hold.agentId !== issue.assigneeAgentId) return send(409, { error: "The recovery source or task owner changed." });
        // An action Paperclip's own sweep settled (replay "blocked"): without a reconciliation
        // the request is answered as a replay and changes nothing.
        if (hold.settled && !r) return send(200, { issue, recoveryAction: { id: hold.recoveryActionId, status: "resolved" } });
        db.resolutions = [...(db.resolutions ?? []), { issueId: issue.id, body }];
        // Paperclip can hold an issue behind several recovery actions for the same run
        // (seen on 2026.1023.0); the next one shows once this one is resolved.
        issue.executionBlocker = issue.moreHolds?.length ? issue.moreHolds.shift() : null;
        // Paperclip 2026.1023.0: the move to todo is either refused while a stage is pending
        // (a safe hand-back to the hold's owner) or a board override that clears
        // executionState, return assignee and all. Modelled as the clearing, the worse of
        // the two: the helper must never get here.
        if (issue.executionState?.status === "pending" && body.sourceIssueStatus !== issue.status) issue.executionState = null;
        issue.status = body.sourceIssueStatus;
        // The move to todo clears a policy monitor, as any status Paperclip doesn't keep one
        // in does (monitorClearReasonForIssue).
        if (issue.executionPolicy?.monitor && !["in_progress", "in_review"].includes(issue.status)) {
          const { monitor: _gone, ...rest } = issue.executionPolicy;
          issue.executionPolicy = rest.stages?.length ? rest : null;
          if (issue.executionState?.monitor) issue.executionState = { ...issue.executionState, monitor: { ...issue.executionState.monitor, status: "cleared", clearReason: "invalid_status", nextCheckAt: null } };
        }
        issue.updatedAt = new Date().toISOString();
        return send(200, { issue, replayed: false });
      }
      if (rest === "/recovery-actions" && req.method === "GET") {
        const active = db.recoveryActions[issue.id] ?? null;
        return send(200, { active, actions: [...(active ? [active] : []), ...(db.recoveryActionHistory[issue.id] ?? [])] });
      }
      if (rest === "/comments" && req.method === "GET") {
        // Newest first, like ?order=desc.
        const list = db.comments.filter((c) => c.issueId === issue.id).slice().reverse();
        return send(200, list.slice(0, Number(q.get("limit") ?? 50)));
      }
      if (rest === "/diagnostics/blockers") {
        return send(200, db.blockerDiagnostics[issue.id] ?? { readiness: null, blockers: [] });
      }
    }
    if (p === "/api/instance/settings/experimental" && req.method === "GET") {
      if (db.experimental === null) return send(404, { error: "Not found" });
      return send(200, db.experimental);
    }
    if ((m = p.match(/^\/api\/companies\/([^/]+)\/execution-workspaces$/)) && req.method === "GET") {
      // Like Paperclip (services/execution-workspaces.ts list): status is a comma-separated filter.
      let list = db.executionWorkspaces.filter((w) => w.companyId === m[1]);
      if (q.get("status")) {
        const statuses = q.get("status").split(",");
        list = list.filter((w) => statuses.includes(w.status));
      }
      return send(200, list.map(({ readiness, closeFails, ...w }) => w));
    }
    if ((m = p.match(/^\/api\/execution-workspaces\/([^/]+)\/close-readiness$/)) && req.method === "GET") {
      const ws = db.executionWorkspaces.find((w) => w.id === m[1]);
      if (!ws) return send(404, { error: "Execution workspace not found" });
      // Like Paperclip's getCloseReadiness: open issues linked to it block the close.
      const linked = db.issues.filter((i) => i.executionWorkspaceId === ws.id);
      const open = linked.filter((i) => !["done", "cancelled"].includes(i.status));
      const r = {
        workspaceId: ws.id,
        deliveryState: "unknown",
        blockingReasons: open.length ? [open.length === 1 ? "This workspace is still linked to an open issue." : `This workspace is still linked to ${open.length} open issues.`] : [],
        warnings: [],
        linkedIssues: linked.map((i) => ({ id: i.id, identifier: i.identifier, status: i.status })),
        isSharedWorkspace: ws.mode === "shared_workspace",
        isProjectPrimaryWorkspace: false,
        ...ws.readiness,
        git: { baseRef: "master", hasDirtyTrackedFiles: false, hasUntrackedFiles: false, dirtyEntryCount: 0, untrackedEntryCount: 0, aheadCount: 0, behindCount: 0, isMergedIntoBase: true, createdByRuntime: true, ...ws.readiness?.git },
      };
      r.state = r.blockingReasons.length ? "blocked" : "ready";
      return send(200, r);
    }
    if ((m = p.match(/^\/api\/execution-workspaces\/([^/]+)$/)) && req.method === "PATCH") {
      const ws = db.executionWorkspaces.find((w) => w.id === m[1]);
      if (!ws) return send(404, { error: "Execution workspace not found" });
      // Like Paperclip's archive (archiveWorkspaceUnderLifecycleLock): a closed one,
      // archived or cleanup_failed, can't be closed again and answers 404.
      if (body.status === "archived" && ["archived", "cleanup_failed"].includes(ws.status)) {
        return send(404, { error: "Execution workspace not found" });
      }
      if (body.status === "archived") {
        const open = db.issues.filter((i) => i.executionWorkspaceId === ws.id && !["done", "cancelled"].includes(i.status));
        if (open.length) return send(409, { error: "This workspace is still linked to an open issue." });
        db.workspaceCloses.push(ws.id);
        ws.closedAt = new Date().toISOString();
        if (ws.closeFails) {
          ws.status = "cleanup_failed";
          ws.cleanupReason = ws.closeFails;
          db.workspaceOps[ws.id] = [
            { phase: "worktree_cleanup", status: "failed", exitCode: 128, startedAt: ws.closedAt, stderrExcerpt: `fatal: ${ws.closeFails}` },
          ];
        } else {
          ws.status = "archived";
        }
      }
      const { readiness, closeFails, ...rest } = ws;
      return send(200, rest);
    }
    if ((m = p.match(/^\/api\/execution-workspaces\/([^/]+)$/)) && req.method === "GET") {
      // Like Paperclip's assertWorkspacePrivacy: one the key may not read is a 404 too.
      const ws = db.executionWorkspaces.find((w) => w.id === m[1] && !w.private);
      return ws ? send(200, ws) : send(404, { error: "Execution workspace not found" });
    }
    if ((m = p.match(/^\/api\/execution-workspaces\/([^/]+)\/workspace-operations$/))) {
      return send(200, db.workspaceOps[m[1]] ?? []);
    }
    return send(404, { error: `fake: no route for ${req.method} ${p}` });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    db,
    requests,
    fail(method, path, status, { times = 1, body, hang = false } = {}) {
      failures.push({ method, path: path instanceof RegExp ? path : new RegExp(`^${path}$`), status, times, body, hang });
    },
    // The next `times` matching requests are answered as usual, after `ms`.
    slow(method, path, ms, { times = 1 } = {}) {
      failures.push({ method, path: path instanceof RegExp ? path : new RegExp(`^${path}$`), status: null, times, delay: ms });
    },
    clearFailures() {
      failures.length = 0;
    },
    approve(challengeId) {
      const ch = db.challenges[challengeId];
      ch.status = "approved";
      db.tokens[ch.boardApiToken] = { userId: ids.user, keyId: `temp-${challengeId}` };
    },
    // A board key for the operator, as `login` would have saved.
    issueKey(name = "paperclip-helper", expiresAt = null) {
      const id = uuid();
      const token = `pcp_board_${crypto.randomBytes(24).toString("hex")}`;
      db.keys.push({ id, name, expiresAt, userId: ids.user, revokedAt: null });
      db.tokens[token] = { userId: ids.user, keyId: id };
      return token;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
