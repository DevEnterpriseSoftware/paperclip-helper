// Watchdog 16: usage limits (createLimitCheck; watchdog.mjs runs it each tick).
//
// When a plan hits its usage limit (a Claude subscription's 5-hour or weekly
// limit, a ChatGPT plan's limit for Codex, an API organisation's spend cap or
// quota), every agent on it fails its next run, and Paperclip keeps waking and
// retrying them: hundreds of failed runs before the limit resets.
//
// Each adapter has a recogniser (RECOGNISERS) that decides three things from a
// failed run: whether it is an account limit (pause the account's agents until
// the reset) or transient capacity (left to Paperclip's own retries), when the
// limit resets, and which agents share the account. An adapter without one is
// left alone, as before.
//
// Claude: Paperclip files the failure as `claude_transient_upstream` (as of
// 2026.10) or, in newer source, `provider_quota`; the error text says which limit
// and when it resets: "You've hit your org's monthly spend limit · … · your weekly
// limit resets Oct 12, 4pm (Europe/London)". The same error codes cover real
// transient failures ("Claude exited with code 143"), so only the limit wording
// counts.
//
// A model's own limit (Max and Ultra plans have a separate weekly limit for
// Fable, besides the one across all models): the limit text names the model
// ("Fable weekly limit", "weekly limit for claude-fable-5-2"). Only agents on that
// model under the same subscription stop; the others still have the all-models
// allowance, so the pause covers that subscription's agents on that model only
// (scope "model"). Limit text that names no model is the subscription's own limit.
//
// Codex: the run's error is the Codex CLI's own message (codex-rs
// protocol/src/error.rs, UsageLimitReachedError and CodexErr). Paperclip's error
// code can't be relied on: its CLI path files "Selected model is at capacity" as
// `provider_quota` too, and the API's quota message as neither. So the wording
// decides: the ChatGPT-plan limit ("You’ve hit your usage limit. … Try again at
// 3:45 PM."), the API's quota and billing errors (insufficient_quota, "Quota
// exceeded. Check your plan and billing details."), and the workspace's credit or
// spend cap are limits; "Selected model is at capacity" and "high demand" are
// transient.
//
// The Paperclip Runner: an agent on it has adapterType "paperclip_runner" and its
// harness in its adapter config, so recognisers are picked by harnessOf (util.mjs)
// and a Runner agent is grouped by account with legacy agents on the same login.
// The Runner files a limit as `native_provider_usage_limit` (a rate limit too): with
// Claude's or Codex's limit wording it is the account's limit as above, without it
// that agent's alone. Paperclip itself holds a Runner agent's new work until the
// reported reset and retries the task then, so the watchdog never pauses a Runner
// agent (a pause would block that retry): its limit still pauses the account's
// legacy agents, and the board's note names the Runner agents left running.

import { asleep, harnessOf, onRunner, plural, ts } from "./util.mjs";

const DAY_MS = 24 * 60 * 60_000;
// The Paperclip Runner files a turn its provider ended on an exhausted allowance
// (a usage limit, a rate limit or a quota) under its own code. Without the
// provider's own limit wording it can't say whose allowance ran out.
export const RUNNER_LIMIT_CODE = "native_provider_usage_limit";
import { noteToBoard } from "./board-note.mjs";

const LIMIT_CODES = new Set(["claude_transient_upstream", "provider_quota", RUNNER_LIMIT_CODE]);
// The wording of Claude's limit messages (as Paperclip's own claude-local parser
// matches them, packages/adapters/claude-local/src/server/parse.ts).
const LIMIT_TEXT =
  /you(?:'|’)ve\s+hit\s+your\s+(?:[\w'’-]+\s+){0,3}limit|session\s+limit\s+(?:reached|exceeded)|out\s+of\s+extra\s+usage|claude\s+usage\s+limit\s+reached|5[-\s]?hour\s+limit\s+reached|weekly\s+limit\s+reached|usage\s+limit\s+reached|usage\s+cap\s+reached/i;
// "resets Oct 12, 4pm (Europe/London)", "resets at 4:30pm (UTC)", "resets 16:00".
const RESET_TEXT =
  /\bresets?\s+(?:at\s+|on\s+)?(?:([A-Z][a-z]{2,8})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]\.?\s*m\.?)?(?:\s*\(([^)]+)\))?/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// A model a Claude limit message can name: a model id ("claude-fable-5-2") or a
// family name ("Fable", "Opus"). "Claude" alone names no model.
const CLAUDE_MODEL = String.raw`claude-[a-z0-9][a-z0-9.\[\]-]*|fable|mythos|opus|sonnet|haiku`;
// Up to 40 characters of the same sentence: no full stop (one inside a version
// number, "Opus 5.5", is kept), "·" or "|", or line break.
const SAME_SENTENCE = String.raw`(?:[^.·|\n]|\.(?=\d)){0,40}?`;
// A model's own limit, the model named before the limit ("Fable limit", "Fable
// weekly limit", "your Fable usage has reached its weekly limit") or after it
// ("weekly limit for claude-fable-5-2"). A rate limit is transient, not this.
// The exact wording Claude Code uses in a `-p` run isn't confirmed yet (see
// test/fixtures/limit-messages.mjs): this accepts the model anywhere in the phrase.
const MODEL_LIMIT = new RegExp(
  String.raw`\b(${CLAUDE_MODEL})\b(?:\s+(?:weekly|usage|session|5[-\s]?hour|plan))?\s+limit\b` +
    String.raw`|\b(${CLAUDE_MODEL})\b${SAME_SENTENCE}\b(?:weekly|usage|5[-\s]?hour|session)\s+limit\b` +
    String.raw`|(?<!\brate\s)\blimit\s+(?:for|on)\s+(?:the\s+)?(?:claude\s+)?(${CLAUDE_MODEL})\b`,
  "i",
);

// The family a Claude model belongs to: "claude-fable-5-2" → "fable",
// "claude-3-5-sonnet-20241022" → "sonnet", "opus" or "Opus" → "opus",
// "sonnet[1m]" → "sonnet". null when no model is given.
export function modelFamily(model) {
  const name = String(model ?? "").trim().toLowerCase();
  if (!name) return null;
  const id = name.match(/^(?:anthropic[./:])?claude-(?:[\d.-]+-)?([a-z]+)/);
  if (id) return id[1];
  const word = name.match(/^[a-z]+/);
  return word ? word[0] : name;
}

// The model a Claude agent runs on (its adapter config), or null when it uses the default.
export const claudeModelOf = (agent) => {
  const model = agent?.adapterConfig?.model;
  return typeof model === "string" && model.trim() ? model.trim() : null;
};

// The model's own limit a Claude limit message names: { family, named, weekly } or null.
function claudeModelLimit(text) {
  const m = text.match(MODEL_LIMIT);
  if (!m) return null;
  const named = (m[1] ?? m[2] ?? m[3]).trim();
  const family = modelFamily(named);
  if (!family) return null;
  // The sentence it is in says which limit: Fable's own is weekly.
  const start = Math.max(0, text.lastIndexOf("·", m.index) + 1, text.lastIndexOf("\n", m.index) + 1);
  const sentence = text.slice(start, m.index + m[0].length + 80);
  return { family, named, weekly: family === "fable" || /\bweekly\b/i.test(sentence) };
}

// A Claude agent's run that failed on a usage limit (the subscription's, or one model's own).
export function isClaudeLimitFailure(run, agent) {
  if (harnessOf(agent) !== "claude_local") return false;
  return CLAUDE.classify(run)?.kind === "limit";
}

// The wall-clock parts of a moment in a time zone.
function partsIn(date, timeZone) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  return { year: +p.year, month: +p.month, day: +p.day, hour: +p.hour % 24, minute: +p.minute };
}

// The moment a wall-clock time in a time zone happens (DST-safe), or null.
function fromWallClock({ year, month, day, hour, minute }, timeZone) {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target;
  for (let i = 0; i < 4; i++) {
    const p = partsIn(new Date(guess), timeZone);
    const offset = target - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    if (offset === 0) return guess;
    guess += offset;
  }
  return null;
}

function validZone(name) {
  if (!name) return null;
  const zone = name.trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}

// Claude's older format names the reset as a Unix time: "Claude AI usage limit reached|1760281200".
const EPOCH_RESET = /usage\s+limit\s+reached\|(\d{10})\b/i;
// The reset follows the limit phrase closely; a "resets" further away is about something else.
const RESET_WINDOW = 200;
// The longest limit is a week: a date further out was misread.
const MAX_RESET_AHEAD_MS = 8 * 24 * 60 * 60_000;

// When the limit resets, from the error text: { at (ms), timeZone } or null.
// Without a date, the next such time after `now`; without a time zone, UTC (the
// zone Claude gives is the account's; a guess here would be the helper's own).
export function parseReset(text, now) {
  const all = String(text ?? "");
  const epoch = all.match(EPOCH_RESET);
  if (epoch) {
    const at = Number(epoch[1]) * 1000;
    return at > now && at - now <= MAX_RESET_AHEAD_MS ? { at, timeZone: "UTC" } : null;
  }
  const limit = all.match(LIMIT_TEXT);
  const near = limit ? all.slice(limit.index, limit.index + limit[0].length + RESET_WINDOW) : all;
  const m = near.match(RESET_TEXT);
  if (!m) return null;
  const [, monthName, dayText, hourText, minuteText, meridiem, zoneText] = m;
  let hour = Number(hourText);
  const minute = Number(minuteText ?? 0);
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (/^p/i.test(meridiem) ? 12 : 0);
  } else if (minuteText == null) {
    return null; // "resets 4" alone isn't a time
  }
  if (hour > 23 || minute > 59) return null;
  const timeZone = validZone(zoneText) ?? "UTC";
  const today = partsIn(new Date(now), timeZone);
  if (monthName) {
    const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase()) + 1;
    const day = Number(dayText);
    if (!month || day < 1 || day > 31) return null;
    // The year isn't given: the one that puts the date in the coming week.
    for (const year of [today.year, today.year + 1]) {
      const at = fromWallClock({ year, month, day, hour, minute }, timeZone);
      if (at != null && at > now && at - now <= MAX_RESET_AHEAD_MS) return { at, timeZone };
    }
    return null;
  }
  for (const add of [0, 1]) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + add));
    const at = fromWallClock({ year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate(), hour, minute }, timeZone);
    if (at != null && at > now) return { at, timeZone };
  }
  return null;
}

// Settings that send an agent's runs somewhere other than a Claude account's
// token or login: Bedrock, a proxy, or another token type.
const OWN_ROUTE = ["CLAUDE_CODE_USE_BEDROCK", "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"];
const isSet = (value) => value != null && value !== "" && value !== "0" && value !== "false";
const REDACTED = /^\*+REDACTED\*+$/;

// Which Claude account an agent's runs are billed to, as far as Paperclip shows,
// in the order Paperclip's claude-local adapter picks credentials: the secret
// behind ANTHROPIC_API_KEY, else behind CLAUDE_CODE_OAUTH_TOKEN, else the Claude
// login stored in its config directory (CLAUDE_CONFIG_DIR, or the machine's
// default). A token in the environment wins over the stored login, so a
// per-agent CLAUDE_CONFIG_DIR (its own sessions and settings) doesn't change the
// account when a token secret is bound. An agent whose account can't be compared
// (a token typed in as plain text, or a config directory, which Paperclip
// redacts; Bedrock or a proxy; a managed AI connection) is its own group: it is
// paused when it fails itself. null for an agent that isn't a Claude agent.
export function subscriptionOf(agent) {
  if (harnessOf(agent) !== "claude_local") return null;
  const own = `agent:${agent.id}`;
  const env = agent.adapterConfig?.env ?? {};
  if (agent.runtimeConfig?.aiConnection || agent.adapterConfig?.managedAiConnection) return own;
  if (OWN_ROUTE.some((name) => isSet(env[name]?.value ?? env[name]))) return own;
  for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    const binding = env[name];
    if (binding == null || binding === "") continue;
    if (binding?.type === "secret_ref" && binding.secretId) return `${name}:secret:${binding.secretId}`;
    return own;
  }
  // No token: the login stored in the config directory. The same directory is the same login.
  const dir = env.CLAUDE_CONFIG_DIR;
  if (dir == null || dir === "") return "host-login";
  if (dir?.type === "secret_ref" && dir.secretId) return `host-login:secret:${dir.secretId}`;
  const path = typeof dir === "string" ? dir : dir?.value;
  return path && !REDACTED.test(path) ? `host-login:${path}` : own;
}

// ---------------------------------------------------------------- Codex

// The Codex CLI's messages, word for word (codex-rs protocol/src/error.rs in
// openai/codex as of 2026-10-23). The plan's limit always starts "You’ve hit your
// usage limit" and is followed by "." or, for one model's own limit, " for <model>.
// Switch to another model now"; the reset follows as "Try again at <time>." or
// "… or try again at <time>.", or "later" when Codex doesn't know it.
const CODEX_PLAN_LIMIT = /you(?:'|’)ve\s+hit\s+your\s+usage\s+limit(?:\.|\s+for\s+(.+?)\.\s+switch\s+to\s+another\s+model)/i;
// API-key quota and billing (CodexErr::QuotaExceeded, from the API's error codes),
// the API's own wording when it is passed through, and a workspace's credits or
// spend cap (RateLimitReachedType). None of them gives a reset time.
const CODEX_BILLING =
  /quota\s+exceeded\.\s+check\s+your\s+plan\s+and\s+billing\s+details|you\s+exceeded\s+your\s+current\s+quota|\binsufficient_quota\b|\bcredit_balance_exhausted\b|\b(?:organization|project)_spend_limit_exceeded\b|\borganization_usage_limit_exceeded\b|your\s+workspace\s+is\s+out\s+of\s+credits|you\s+hit\s+your\s+spend\s+cap/i;
// Capacity, not a limit: another model, or a later retry, works (CodexErr::ServerOverloaded,
// CodexErr::InternalServerError). Paperclip's retries handle it.
const CODEX_CAPACITY =
  /selected\s+model\s+is\s+at\s+capacity|\bmodel\s+is\s+at\s+capacity|at\s+capacity\s+for\s+this\s+model|we(?:'|’)re\s+currently\s+experiencing\s+high\s+demand/i;
// format_retry_timestamp: "3:45 PM" on the same day, else "Oct 25th, 2026 3:45 PM",
// in the local time zone of the machine Codex runs on (Paperclip's).
const CODEX_RESET =
  /try\s+again\s+at\s+(?:([A-Z][a-z]{2})\s+(\d{1,2})(?:st|nd|rd|th)?,\s+(\d{4})\s+)?(\d{1,2}):(\d{2})\s*([AP])\.?M\b/i;

// The time zone Codex wrote its reset time in: WATCHDOG_LIMIT_TIME_ZONE, else the
// helper's own (usually the same machine as Paperclip).
export function localZone() {
  try {
    return validZone(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? "UTC";
  } catch {
    return "UTC";
  }
}

// When a Codex limit resets, from its "try again at …", read in `timeZone`; null
// when it says "later" or names no time. Codex writes a time without a date only
// for a reset later the same day (in its zone), so such a time that has already
// passed means the zone is wrong (WATCHDOG_LIMIT_TIME_ZONE isn't Paperclip's): null,
// a guessed wait, rather than the same time tomorrow.
export function parseCodexReset(text, now, timeZone = localZone()) {
  const m = String(text ?? "").match(CODEX_RESET);
  if (!m) return null;
  const [, monthName, dayText, yearText, hourText, minuteText, meridiem] = m;
  const hour12 = Number(hourText);
  const minute = Number(minuteText);
  if (hour12 < 1 || hour12 > 12 || minute > 59) return null;
  const hour = (hour12 % 12) + (/^p/i.test(meridiem) ? 12 : 0);
  const zone = validZone(timeZone) ?? "UTC";
  if (monthName) {
    const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase()) + 1;
    const day = Number(dayText);
    if (!month || day < 1 || day > 31) return null;
    const at = fromWallClock({ year: Number(yearText), month, day, hour, minute }, zone);
    return at != null && at > now && at - now <= MAX_RESET_AHEAD_MS ? { at, timeZone: zone } : null;
  }
  const today = partsIn(new Date(now), zone);
  const at = fromWallClock({ ...today, hour, minute }, zone);
  return at != null && at > now ? { at, timeZone: zone } : null;
}

// Which account a Codex agent's runs are billed to, in the order Paperclip's
// codex-local adapter picks credentials (execute.ts): the OPENAI_API_KEY secret,
// else the login in its CODEX_HOME (a secret, or a path Paperclip shows), else the
// machine's shared Codex login (Paperclip seeds its managed homes from it). A key
// or a home typed in as plain text is redacted for board callers, so it can't be
// compared; with a proxy (OPENAI_BASE_URL), CODEX_API_KEY or a managed AI
// connection the agent is its own group too: paused when it fails itself.
export function codexAccountOf(agent) {
  if (harnessOf(agent) !== "codex_local") return null;
  const own = `agent:${agent.id}`;
  const env = agent.adapterConfig?.env ?? {};
  if (agent.runtimeConfig?.aiConnection || agent.adapterConfig?.managedAiConnection) return own;
  if (["OPENAI_BASE_URL", "CODEX_API_KEY"].some((name) => isSet(env[name]?.value ?? env[name]))) return own;
  const key = env.OPENAI_API_KEY;
  if (key != null && key !== "") {
    return key?.type === "secret_ref" && key.secretId ? `codex:OPENAI_API_KEY:secret:${key.secretId}` : own;
  }
  const home = env.CODEX_HOME;
  if (home == null || home === "") return "codex:host-login";
  if (home?.type === "secret_ref" && home.secretId) return `codex:CODEX_HOME:secret:${home.secretId}`;
  const path = typeof home === "string" ? home : home?.value;
  return path && !REDACTED.test(path) ? `codex:home:${path}` : own;
}

// ---------------------------------------------------------------- recognisers

// classify(run, { now, timeZone }, agent) → null (not a limit or capacity failure),
// { kind: "transient" } (left to Paperclip's retries), or { kind: "limit", reset,
// scope, what }: reset { at, timeZone } or null when the message has none; scope
// "account" (every agent on the account), "model" (the account's agents on one
// model: that model's own limit; with `model`, the model as the failing agent
// runs it or as the message names it, and `family`, what agents are matched by),
// or "agent" (only an agent that hits it: Codex's limit for one model); what names
// it for the board; zone, the time zone to tell the board a guessed reset in (the
// message's own when it names one).
const CLAUDE = {
  adapterType: "claude_local",
  label: "Claude",
  accountOf: (agent) => subscriptionOf(agent),
  classify(run, _options, agent) {
    if (run?.status !== "failed" || !LIMIT_CODES.has(run.errorCode)) return null;
    const text = String(run.error ?? "");
    const own = claudeModelLimit(text);
    const at = ts(run.finishedAt ?? run.updatedAt ?? run.createdAt);
    if (!own && !LIMIT_TEXT.test(text)) {
      // The Runner's code without Claude's limit wording: a rate limit as likely as the
      // account's limit, so it is that agent's alone (which Paperclip holds by itself).
      return run.errorCode === RUNNER_LIMIT_CODE ? { kind: "limit", reset: parseReset(text, at), scope: "agent", what: "usage limit" } : { kind: "transient" };
    }
    const reset = parseReset(text, at);
    if (!own) return { kind: "limit", reset, scope: "account", what: "usage limit" };
    // One model's own limit: the agent's own model when it is that one, else the one named.
    const agentModel = claudeModelOf(agent);
    const model = agentModel && modelFamily(agentModel) === own.family ? agentModel : own.named;
    const period = own.weekly ? "weekly limit" : "usage limit";
    return {
      kind: "limit", reset, scope: "model", model, family: own.family,
      what: own.family === "fable" ? `Fable ${period}` : `${period} for ${model}`,
    };
  },
};

const CODEX = {
  adapterType: "codex_local",
  label: "Codex",
  accountOf: codexAccountOf,
  classify(run, { timeZone } = {}) {
    if (run?.status !== "failed") return null;
    const text = String(run.error ?? "");
    const at = ts(run.finishedAt ?? run.updatedAt ?? run.createdAt);
    const plan = text.match(CODEX_PLAN_LIMIT);
    if (plan) {
      const model = plan[1]?.trim();
      return {
        kind: "limit",
        reset: parseCodexReset(text.slice(plan.index), at, timeZone),
        // One model's own limit: switching models works, so only agents that hit it wait.
        scope: model ? "agent" : "account",
        what: model ? `usage limit for ${model}` : "usage limit",
        zone: validZone(timeZone) ?? "UTC",
      };
    }
    if (CODEX_BILLING.test(text)) return { kind: "limit", reset: null, scope: "account", what: "quota or billing limit", zone: validZone(timeZone) ?? "UTC" };
    if (CODEX_CAPACITY.test(text)) return { kind: "transient" };
    // The Runner's own limit code, in wording the patterns above don't know: a rate
    // limit as likely as the plan's, so it is that agent's alone (Paperclip holds it).
    if (run.errorCode === RUNNER_LIMIT_CODE) {
      return { kind: "limit", reset: parseCodexReset(text, at, timeZone), scope: "agent", what: "usage limit", zone: validZone(timeZone) ?? "UTC" };
    }
    return null;
  },
};

export const RECOGNISERS = new Map([CLAUDE, CODEX].map((r) => [r.adapterType, r]));
// "Claude", "Codex": the adapter as the board knows it.
export const labelOf = (adapterType) => RECOGNISERS.get(adapterType)?.label ?? adapterType ?? "agent";

// The account an agent's runs are billed to, for any adapter with a recogniser; null otherwise.
export function accountOf(agent) {
  return RECOGNISERS.get(harnessOf(agent))?.accountOf(agent) ?? null;
}

// What the agent's adapter makes of a failed run (see the recognisers above); null
// for an adapter without a recogniser, which keeps today's behaviour (nothing paused).
export function classifyFailure(run, agent, options = {}) {
  return RECOGNISERS.get(harnessOf(agent))?.classify(run, options, agent) ?? null;
}

// A short, readable reset time for the board: in the zone the limit message named.
export function resetLabel(at, timeZone = "UTC") {
  const text = new Intl.DateTimeFormat("en-GB", {
    timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(at));
  return `${text} (${timeZone})`;
}

// The key a limit verdict pauses agents by: the account (`scope: "account"`), the
// account's agents on one model (`model:<account>:<family>`), or one agent
// (`agent:<id>`, Codex's limit for one model). null when the account isn't known.
export function limitKeyOf(verdict, agent) {
  if (verdict?.scope === "agent") return `agent:${agent.id}`;
  const account = accountOf(agent);
  if (!account) return null;
  return verdict?.scope === "model" ? `model:${account}:${verdict.family}` : account;
}

// The newest limit failure per key (limitKeyOf) among a company's runs, after
// `since` (per key), with every agent that failed on it since. [{ key, run, agent,
// at, verdict, failed: [agentId] }]
function latestLimitFailures(runs, agents, sinceByKey = new Map(), timeZone, log) {
  const found = new Map();
  for (const run of Array.isArray(runs) ? runs : []) {
    const agent = agents.get(run.agentId);
    const verdict = classifyFailure(run, agent, { timeZone });
    if (verdict?.kind !== "limit") continue;
    const key = limitKeyOf(verdict, agent);
    if (!key) continue;
    const at = ts(run.finishedAt ?? run.updatedAt ?? run.createdAt);
    if (at <= (sinceByKey.get(key) ?? 0)) continue;
    // The full text, so the wording of each limit can be checked against a real message.
    if (harnessOf(agent) === "claude_local") {
      log?.debug?.("watchdog: a Claude run failed on a usage limit", {
        agent: agent.name, model: claudeModelOf(agent), run: run.id, errorCode: run.errorCode ?? null, scope: verdict.scope, what: verdict.what, error: String(run.error ?? ""),
      });
    }
    const prior = found.get(key);
    const failed = [...new Set([...(prior?.failed ?? []), agent.id])];
    if (!prior || at > prior.at) found.set(key, { key, run, agent, at, verdict, failed });
    else prior.failed = failed;
  }
  return [...found.values()];
}

// The agents an event pauses: those on its account (an `agent:<id>` event, only
// that agent); for one model's own limit, those of the account on that model. An
// agent on the default model (none set) counts when it failed on that limit itself.
function onScope(agent, event) {
  if (event.scope === "model") {
    if (accountOf(agent) !== event.modelAccount && event.modelAccount !== `agent:${agent.id}`) return false;
    const model = claudeModelOf(agent);
    return model ? modelFamily(model) === event.family : (event.failed ?? []).includes(agent.id);
  }
  return accountOf(agent) === event.account || event.account === `agent:${agent.id}`;
}

// A paused agent no longer on the model whose limit paused it: its model was changed meanwhile.
function switchedModel(agent, event) {
  if (event.scope !== "model" || !agent) return false;
  const model = claudeModelOf(agent);
  return Boolean(model) && modelFamily(model) !== event.family;
}

// Runs that are going or about to: pausing the agent would cancel them, and a run
// cancelled mid-way gets its issue blocked by Paperclip's recovery. A scheduled
// retry hasn't started and only waits for its time, so it doesn't hold the pause.
const LIVE = new Set(["queued", "running"]);
// No reset time in the message: look again in an hour, then back off (2, 4, 8 hours)
// while the account keeps failing the same way.
const UNKNOWN_WAIT_MS = 60 * 60_000;
const MAX_UNKNOWN_WAIT_MS = 8 * 60 * 60_000;
// A new limit failure this soon after a resume is the same limit: no second note.
const SAME_EVENT_MS = 6 * 60 * 60_000;
// Leeway when telling the watchdog's pause apart from a later one by a person.
const PAUSE_MATCH_MS = 60_000;
// Resume attempts per agent before it's left to you.
const MAX_RESUME_TRIES = 5;
// A resume Paperclip accepted but hasn't finished: the board is told after this long,
// and the watchdog stops watching (and leaves it to you) after a day. Paperclip
// finishes a resume by itself, usually within seconds, but only once the agent's
// pause has finished, which waits for every run and workspace lease it had to be
// stopped and cleaned up (docs/paperclip-internals.md, Agents).
const RESUME_STUCK_MS = 10 * 60_000;
const RESUME_WATCH_MS = 24 * 60 * 60_000;
// A pause Paperclip accepted but hasn't finished: the board is told after this long.
// Paperclip retries an unfinished pause about once a minute, and each try reads every
// run the agent has ever had, so one that can never finish costs memory all the while
// (docs/paperclip-internals.md, Agents). The same wait as for any other pause (stuck-pauses.mjs).
const PAUSE_STUCK_MS = 10 * 60_000;
// Ticks an agent may stay busy (its runs keep it from being paused) before the log says so.
const LONG_WAIT_TICKS = 30;

// What usually holds a pause, for the board (watchdog 15's stuck-pause check says the same).
export const PAUSE_HOLDERS =
  "What usually holds a pause: an old run whose recorded process id or process group now belongs to another process " +
  "(common after the host, or WSL, restarted: Paperclip compares start times only when the run recorded one, and never for a group); " +
  "a cancelled run that started but has no process id and no acknowledged cancellation; " +
  "a cancelled run on a remote environment (SSH, a sandbox) whose lease has no stop receipt; " +
  "a process still alive in an old run's process group; or a workspace lease whose clean-up failed. " +
  "Resuming again, Paperclip's lifecycle retry and restarting Paperclip don't help until that run or lease is dealt with. " +
  'The troubleshooting guide\'s "A pause that never finishes" shows how to find which.';

// Is this agent's pause one the usage-limit check made (and so watches and reports itself)?
// One of the company's limit records holds it, with the same pause time.
export function limitPaused(records, companyId, agent) {
  for (const [key, r] of records.entries()) {
    if (!key.startsWith(`limit:${companyId}:`)) continue;
    const entry = r?.paused?.[agent?.id];
    if (entry && Math.abs(ts(agent.pausedAt) - ts(entry.pausedAt)) <= PAUSE_MATCH_MS) return true;
  }
  return false;
}

const names = (list) => list.join(", ");
// The holds Paperclip keeps an agent paused by (2026.10: lifecycleHolds; earlier: its pauseReason).
const holdsOf = (agent) => (Array.isArray(agent?.lifecycleHolds) ? agent.lifecycleHolds : agent?.pauseReason ? [agent.pauseReason] : []);
// What the log says about an agent's pause in Paperclip.
const lifecycleOf = (agent, name) => ({
  agent: name, status: agent?.status ?? null, lifecycleState: agent?.lifecycleState ?? null,
  holds: holdsOf(agent), lifecycleError: agent?.lifecycleError ?? null, pausedAt: agent?.pausedAt ?? null,
});

// The check: pause the agents on an account that hit its limit, each once it has no
// live run; tell the board once; resume exactly those agents at the reset. One
// record per company and account in the watchdog's records,
// `limit:<companyId>:<account>`: { adapter, what, resetAt, timeZone, unknownReset,
// waitMs, paused: { agentId: { name, pausedAt, tries, resumeSentAt, stuckNoted } }, waitTicks: { agentId: ticks
// busy }, notified, runId, resumedAt }. A record from before 1.12 has no adapter: Claude's.
export function createLimitCheck({ api, config, log, records, state, now, stats, dryRunSeen }) {
  const graceMs = config.watchdogLimitResumeGraceMin * 60_000;
  const timeZone = config.watchdogLimitTimeZone || localZone();
  const label = (event) => labelOf(event.adapter ?? "claude_local");
  const keyOf = (companyId, account) => `limit:${companyId}:${account}`;
  const save = (event) => {
    if (config.dryRun) return; // a dry run records nothing
    records.set(keyOf(event.companyId, event.account), { ...event, count: 1, at: now() });
    state.touch();
  };
  // Logs once per key: a dry run's "would", a pause Paperclip refused.
  const once = (key, fn) => {
    if (dryRunSeen.has(key)) return;
    dryRunSeen.add(key);
    fn();
  };

  async function check(companyId, agents) {
    const runs = await api.request("GET", `/api/companies/${companyId}/heartbeat-runs?limit=200`).catch(() => null);
    if (!Array.isArray(runs)) return;
    const events = new Map(); // account → its record
    for (const [key, r] of records.entries()) if (key.startsWith(`limit:${companyId}:`) && r?.account) events.set(r.account, r);

    // New limit failures, or later ones while the account is still paused.
    const since = new Map([...events].map(([account, r]) => [account, Math.max(r.resumedAt ?? 0, r.lastFailureAt ?? 0)]));
    for (const { key: account, run, agent, at, verdict, failed } of latestLimitFailures(runs, agents, since, timeZone, log)) {
      const prior = events.get(account);
      const event = startOrExtend(prior, { companyId, account, run, at, agent, verdict, failed });
      if (!event) continue;
      if (!prior || prior.resumedAt) {
        const whom = verdict.scope === "agent" ? "it" : verdict.scope === "model" ? `its agents on ${verdict.model}` : "its agents";
        once(`limit-detected:${account}:${run.id}`, () =>
          log.warn(`watchdog: ${verdict.scope === "agent" ? "an agent" : `a ${label(event)} account`} hit its ${event.what}; pausing ${whom} until it resets`, {
            agent: agent.name, adapter: harnessOf(agent), runner: onRunner(agent), run: run.id, resetAt: new Date(event.resetAt).toISOString(), knownReset: !event.unknownReset,
            ...(verdict.scope === "model" ? { model: verdict.model } : {}),
          }),
        );
      }
      events.set(account, event);
      save(event);
    }

    for (const event of events.values()) {
      if (event.resumedAt) continue;
      if (now() >= event.resetAt + graceMs) await resume(event, agents);
      else {
        await resumeSwitched(event, agents);
        await pauseIdle(event, agents, runs);
        await notePausing(event, agents);
      }
    }
    logUnrecognised(runs, agents);
  }

  // A failed run whose error talks about a limit or quota, which its adapter's
  // recogniser doesn't take for one: its full text, once a day, so the recogniser
  // can be checked against a real message. Only Codex for now: its wording is read
  // from Codex's source, not yet seen in a run. ("Rate limit" retries, which Codex
  // handles itself, can show up here too: that's what checking is for.)
  const UNRECOGNISED_CHECKED = new Set(["codex_local"]);
  let unrecognisedAt = 0; // a dry run's record, in memory only
  function logUnrecognised(runs, agents) {
    const key = "limit-unrecognised";
    const last = config.dryRun ? unrecognisedAt : records.get(key)?.at ?? 0;
    if (now() - last < DAY_MS) return;
    const candidates = runs
      .filter((run) => run?.status === "failed" && /\b(limit|quota)\b/i.test(String(run.error ?? "")) && ts(run.finishedAt ?? run.createdAt) > last)
      .filter((run) => UNRECOGNISED_CHECKED.has(harnessOf(agents.get(run.agentId))))
      .filter((run) => !classifyFailure(run, agents.get(run.agentId), { timeZone }))
      .sort((a, b) => ts(a.finishedAt ?? a.createdAt) - ts(b.finishedAt ?? b.createdAt));
    const run = candidates[0];
    if (!run) return;
    const agent = agents.get(run.agentId);
    if (config.dryRun) unrecognisedAt = now();
    else {
      records.set(key, { count: 1, at: now(), runId: run.id });
      state.touch();
    }
    log.warn(`watchdog: a failed ${labelOf(harnessOf(agent))} run mentions a limit or quota, but its usage-limit recogniser doesn't take it for one; please check it against this message (logged once a day)`, {
      agent: agent.name, adapter: harnessOf(agent), runner: onRunner(agent), run: run.id, errorCode: run.errorCode ?? null, finishedAt: run.finishedAt ?? null, error: String(run.error),
    });
  }

  // The event a limit failure starts, or the running one it extends; null when
  // its reset has passed already.
  function startOrExtend(prior, { companyId, account, run, at, agent, verdict, failed = [] }) {
    const reset = verdict.reset;
    const active = prior && !prior.resumedAt;
    // The same limit again soon after a resume: it hadn't really reset.
    const repeat = prior?.resumedAt && now() - prior.resumedAt < SAME_EVENT_MS;
    // With no reset time: an hour, doubled each time the same limit comes back (at most 8).
    let waitMs = 0;
    if (!reset) {
      if (repeat && prior.unknownReset) waitMs = Math.min(2 * (prior.waitMs || UNKNOWN_WAIT_MS), MAX_UNKNOWN_WAIT_MS);
      else if (active) waitMs = prior.waitMs || UNKNOWN_WAIT_MS;
      else waitMs = UNKNOWN_WAIT_MS;
    }
    const resetAt = reset?.at ?? at + waitMs;
    if (resetAt + graceMs <= now()) return null;
    // One model's own limit: which agents it covers (onScope).
    const model = verdict.scope === "model"
      ? {
        scope: "model", model: verdict.model, family: verdict.family, modelAccount: accountOf(agent),
        failed: [...new Set([...(active ? prior.failed ?? [] : []), ...failed])],
      }
      : {};
    return {
      companyId, account, adapter: harnessOf(agent), what: verdict.what, runId: run.id, lastFailureAt: at, ...model,
      resetAt: active ? Math.max(prior.resetAt, resetAt) : resetAt,
      timeZone: reset?.timeZone ?? (active ? prior.timeZone : null) ?? verdict.zone ?? "UTC",
      unknownReset: active ? prior.unknownReset && !reset : !reset,
      waitMs,
      paused: active ? prior.paused : {},
      // Kept while the event lasts: a busy agent's retries failing on the limit again extend it.
      waitTicks: active ? prior.waitTicks ?? {} : {},
      notified: active ? prior.notified : Boolean(repeat && prior.notified),
    };
  }

  // Whether the agent is busy right now: a fresh read just before pausing it, since
  // a retry or a new wake can start a run after the tick's list was read. null when
  // Paperclip doesn't answer, or the agent was paused or stopped meanwhile (looked at
  // again next tick).
  async function busyNow(companyId, agent) {
    const [fresh, runs] = await Promise.all([
      api.request("GET", `/api/agents/${agent.id}`).catch(() => null),
      api.request("GET", `/api/companies/${companyId}/heartbeat-runs?agentId=${agent.id}&limit=5`).catch(() => null),
    ]);
    if (!fresh || !Array.isArray(runs) || asleep(fresh)) return null;
    return fresh.status === "running" || runs.some((r) => r.agentId === agent.id && LIVE.has(r.status));
  }

  // Waiting for a busy agent's runs to end is right (pausing would cancel them), but
  // a run that keeps being retried can hold it off until the reset: say so, once.
  function stillWaiting(event, agent) {
    const ticks = (event.waitTicks ??= {});
    ticks[agent.id] = (ticks[agent.id] ?? 0) + 1;
    if (ticks[agent.id] === LONG_WAIT_TICKS) {
      log.warn("watchdog: an agent at its usage limit has had a run queued or going for a long time, so it hasn't been paused; pausing it yourself cancels that run", { agent: agent.name, ticks: LONG_WAIT_TICKS });
    }
  }

  // Pauses the account's agents that have no live run; returns those still busy.
  async function pauseIdle(event, agents, runs) {
    const members = [...agents.values()].filter((a) => onScope(a, event));
    const waiting = [];
    for (const agent of members) {
      if (event.paused[agent.id] || asleep(agent)) continue; // ours, or a person's or not runnable
      // A Runner agent isn't paused: Paperclip holds its new work until the reported
      // reset and retries the task then by itself, which a pause would block.
      if (onRunner(agent)) continue;
      const live = agent.status === "running" || runs.some((r) => r.agentId === agent.id && LIVE.has(r.status));
      if (live) {
        waiting.push(agent);
        stillWaiting(event, agent);
        continue;
      }
      if (config.dryRun) {
        once(`limit-pause:${event.runId}:${agent.id}`, () =>
          log(
            event.scope === "model"
              ? `watchdog: would pause an agent for the ${label(event)} ${event.what} until it resets (dry run)`
              : "watchdog: would pause an agent until its usage limit resets (dry run)",
            { agent: agent.name, ...(event.scope === "model" ? { model: claudeModelOf(agent) ?? event.model } : {}) },
          ));
        continue;
      }
      // Busy, or Paperclip didn't say: not paused this tick, and counted as waiting.
      if ((await busyNow(event.companyId, agent)) !== false) {
        waiting.push(agent);
        stillWaiting(event, agent);
        continue;
      }
      let paused;
      try {
        paused = await api.request("POST", `/api/agents/${agent.id}/pause`, {});
      } catch (err) {
        once(`limit-pause-failed:${event.runId}:${agent.id}`, () =>
          log.warn("watchdog: couldn't pause an agent at its usage limit", { agent: agent.name, error: err.message }),
        );
        continue;
      }
      const pausedAt = paused?.pausedAt ?? new Date(now()).toISOString();
      event.paused[agent.id] = { name: agent.name, pausedAt, tries: 0 };
      // The rest of this tick (the resume sweep's pause tracking) sees it paused.
      Object.assign(agent, { status: paused?.status ?? "paused", pausedAt });
      stats.limitPauses += 1;
      log(`watchdog: paused an agent until its ${label(event)} ${event.what ?? "usage limit"} resets`, { agent: agent.name, resetAt: new Date(event.resetAt).toISOString() });
    }
    save(event);
    if (!event.notified && Object.keys(event.paused).length) await notify(event, agents, waiting);
  }

  // Tells the board once per event (board-note.mjs).
  async function notify(event, agents, waiting) {
    const paused = Object.values(event.paused).map((p) => p.name);
    const adapter = event.adapter ?? "claude_local";
    const name = label(event);
    // Agents on other adapters: named by adapter when it has a recogniser.
    const others = [...agents.values()].filter((a) => harnessOf(a) !== adapter && !asleep(a));
    const otherLabels = [...new Set(others.filter((a) => RECOGNISERS.has(harnessOf(a))).map((a) => labelOf(harnessOf(a))))];
    // The account's Runner agents, which Paperclip holds and retries by itself (pauseIdle).
    const held = [...agents.values()].filter((a) => onRunner(a) && onScope(a, event) && !asleep(a)).map((a) => a.name);
    const resumeAt = resetLabel(event.resetAt + graceMs, event.timeZone);
    const what = event.what ?? "usage limit";
    const text =
      `${name} ${what} reached: ${plural(paused.length, "agent")}${event.scope === "model" ? ` on ${event.model}` : ""} paused (${names(paused)})` +
      `${waiting.length ? `, and ${plural(waiting.length, "more")} once ${waiting.length === 1 ? "its" : "their"} current run ends (${names(waiting.map((a) => a.name))})` : ""}. ` +
      (event.unknownReset
        ? `${name} didn't say when the limit resets, so the watchdog resumes them at ${resumeAt} to try again.`
        : `The limit resets ${resetLabel(event.resetAt, event.timeZone)}; the watchdog resumes them at ${resumeAt}.`) +
      (event.scope === "model" ? ` ${name} agents on other models keep running.` : "") +
      `${otherLabels.length ? ` ${otherLabels.join(" and ")} agents are unaffected and keep working.` : others.length ? " Agents on other adapters keep working." : ""}` +
      (held.length ? ` ${names(held)} ${held.length === 1 ? "runs" : "run"} on the Paperclip Runner, which holds ${held.length === 1 ? "its" : "their"} work until the reset by itself, so the watchdog leaves ${held.length === 1 ? "it" : "them"} running.` : "") +
      " An agent you pause yourself stays paused.";
    event.notified = true;
    save(event);
    await noteToBoard({ api, config, log }, event.companyId, text);
  }

  // Resumes the agents the watchdog paused, unless a person has paused one since
  // (a later pausedAt) or resumed it already. A refused resume is tried again each
  // tick, up to MAX_RESUME_TRIES. An agent counts as resumed only once Paperclip
  // shows it so: a resume it accepted but hasn't finished (it answers while the agent
  // is still `resuming`, or still `pausing`) is read again each tick, and the board is
  // told if it takes long. The event ends once none is left to resume or watch.
  async function resume(event, agents, { only = null } = {}) {
    if (config.dryRun) return;
    const stuck = [];
    for (const [id, entry] of Object.entries(event.paused)) {
      if (only && !only.has(id)) continue;
      const { name, pausedAt } = entry;
      let agent = agents.get(id);
      if (!agent) agent = await api.request("GET", `/api/agents/${id}`).catch(() => null);
      if (!agent) continue; // can't tell now: next tick
      if (entry.resumeSentAt) {
        // Asked already: wait for Paperclip to finish it, without asking again.
        if (agent.status !== "paused") {
          await resumed(event, id, entry, agent);
          continue;
        }
        const holds = holdsOf(agent);
        if (holds.length || Math.abs(ts(agent.pausedAt) - ts(pausedAt)) > PAUSE_MATCH_MS) {
          log.warn("watchdog: an agent resumed after its usage limit is held paused by something else now; leaving it paused", { agent: name, holds });
          delete event.paused[id];
          continue;
        }
        const waited = now() - entry.resumeSentAt;
        if (waited >= RESUME_WATCH_MS) {
          log.warn("watchdog: Paperclip still shows an agent paused a day after the watchdog resumed it; resume it yourself", lifecycleOf(agent, name));
          delete event.paused[id];
          continue;
        }
        if (waited >= RESUME_STUCK_MS && !entry.stuckNoted) stuck.push({ entry, agent });
        continue;
      }
      if (agent.status !== "paused" || Math.abs(ts(agent.pausedAt) - ts(pausedAt)) > PAUSE_MATCH_MS || (agent.pauseReason && agent.pauseReason !== "manual")) {
        if (agent.status === "paused") log("watchdog: an agent paused for a usage limit was paused again since; leaving it paused", { agent: name });
        delete event.paused[id];
        continue;
      }
      try {
        await api.request("POST", `/api/agents/${id}/resume`, {});
      } catch (err) {
        entry.tries = (entry.tries ?? 0) + 1;
        const giveUp = entry.tries >= MAX_RESUME_TRIES;
        log.warn(`watchdog: couldn't resume an agent after its usage limit reset${giveUp ? "; resume it yourself" : "; trying again next tick"}`, { agent: name, error: err.message });
        if (giveUp) delete event.paused[id];
        continue;
      }
      entry.resumeSentAt = now();
      // Paperclip's answer is no proof: it is the agent as it was (when the resume
      // changes nothing yet) or `resuming`, shown as paused. Read it again.
      const fresh = await api.request("GET", `/api/agents/${id}`).catch(() => null);
      if (fresh && fresh.status !== "paused") await resumed(event, id, entry, fresh, agent);
      else log("watchdog: asked Paperclip to resume an agent after its usage limit reset; waiting for it to finish", lifecycleOf(fresh ?? agent, name));
    }
    if (stuck.length) await noteStuck(event, stuck);
    if (!only && !Object.keys(event.paused).length) event.resumedAt = now();
    save(event);
  }

  // One model's own limit: an agent paused for it whose model was changed since
  // isn't held by that limit any more, so it is resumed now rather than at the reset.
  async function resumeSwitched(event, agents) {
    if (event.scope !== "model" || config.dryRun) return;
    const switched = new Set(Object.keys(event.paused).filter((id) => !event.paused[id].resumeSentAt && switchedModel(agents.get(id), event)));
    if (!switched.size) return;
    for (const id of switched) {
      event.failed = (event.failed ?? []).filter((x) => x !== id);
      log(`watchdog: an agent paused for the ${label(event)} ${event.what} is on another model now; resuming it`, { agent: event.paused[id].name, model: claudeModelOf(agents.get(id)) });
    }
    await resume(event, agents, { only: switched });
  }

  // An agent Paperclip now shows resumed: counted, and the board told if it heard it was stuck.
  async function resumed(event, id, entry, fresh, listed = fresh) {
    Object.assign(listed, { status: fresh.status ?? "idle", pausedAt: fresh.pausedAt ?? null });
    delete event.paused[id];
    stats.limitResumes += 1;
    const waitedMin = Math.round((now() - entry.resumeSentAt) / 60_000);
    log("watchdog: resumed an agent after its usage limit reset", { agent: entry.name, ...(waitedMin ? { waitedMin } : {}) });
    if (entry.stuckNoted) {
      await noteToBoard({ api, config, log }, event.companyId, `${entry.name} is running again: Paperclip finished the resume the watchdog asked for after the ${label(event)} ${event.what ?? "usage limit"} reset, ${waitedMin} minutes later.`, { level: "info" });
    }
  }

  // Tells the board, once per agent, that a pause the watchdog asked for hasn't
  // finished: Paperclip still shows it `pausing` well after. Logged again when it does.
  async function notePausing(event, agents) {
    if (config.dryRun) return;
    const slow = [];
    for (const [id, entry] of Object.entries(event.paused)) {
      if (entry.resumeSentAt) continue; // the resume's own watch takes over
      const agent = agents.get(id);
      if (!agent) continue;
      if (entry.pausingNoted) {
        if (agent.lifecycleState && agent.lifecycleState !== "pausing") {
          delete entry.pausingNoted;
          entry.pausingDone = true;
          log("watchdog: Paperclip finished pausing an agent it had been stuck pausing", lifecycleOf(agent, entry.name));
          save(event);
        }
        continue;
      }
      if (entry.pausingDone || agent.lifecycleState !== "pausing") continue;
      if (now() - ts(entry.pausedAt) < PAUSE_STUCK_MS) continue;
      slow.push({ entry, agent });
    }
    if (!slow.length) return;
    const who = names(slow.map(({ entry }) => entry.name));
    const one = slow.length === 1;
    const minutes = Math.round(Math.min(...slow.map(({ entry }) => now() - ts(entry.pausedAt))) / 60_000);
    const attempts = slow.map(({ agent }) => Number(agent.lifecycleOperation?.attempts)).filter(Number.isFinite);
    const text =
      `${who} ${one ? "was" : "were"} paused for the ${label(event)} ${event.what ?? "usage limit"} ${minutes} minutes ago, ` +
      `but Paperclip still hasn't finished pausing ${one ? "it" : "them"} (lifecycle state \`pausing\`` +
      (attempts.length ? `, ${Math.max(...attempts)} attempts so far` : "") +
      "). Paperclip retries a pause about once a minute until it can prove that every run the agent has ever had has stopped, " +
      "and each try reads all of those runs: on a long run history that can take gigabytes of memory, enough to crash Paperclip at Node's default heap limit. " +
      `The resume at the reset can't take effect until the pause finishes. ${PAUSE_HOLDERS}` +
      (config.watchdogStuckPauseFix ? ` To finish it, run this where Paperclip runs (your fix, from WATCHDOG_STUCK_PAUSE_FIX): \`${config.watchdogStuckPauseFix}\`` : "");
    for (const { entry, agent } of slow) {
      entry.pausingNoted = true;
      log.warn("watchdog: Paperclip hasn't finished pausing an agent the watchdog paused", lifecycleOf(agent, entry.name));
    }
    save(event);
    await noteToBoard({ api, config, log }, event.companyId, text);
  }

  // Tells the board, once per agent, that a resume hasn't taken effect, and why as far as Paperclip shows.
  async function noteStuck(event, stuck) {
    const who = names(stuck.map(({ entry }) => entry.name));
    const one = stuck.length === 1;
    const states = [...new Set(stuck.map(({ agent }) => agent.lifecycleState).filter(Boolean))];
    const errors = [...new Set(stuck.map(({ agent }) => agent.lifecycleError).filter(Boolean))];
    const pausing = states.includes("pausing");
    const text =
      `${who} ${one ? "was" : "were"} resumed after the ${label(event)} ${event.what ?? "usage limit"} reset, but Paperclip still shows ${one ? "it" : "them"} paused` +
      (states.length ? ` (lifecycle state ${states.map((s) => `\`${s}\``).join(", ")})` : "") +
      (errors.length ? `, with the error "${errors.join("; ")}"` : "") +
      ". " +
      (pausing
        ? `Paperclip hasn't finished pausing ${one ? "it" : "them"}: a pause finishes only once every run and workspace lease the agent has had is stopped and cleaned up, and a resume takes effect only after that. ${PAUSE_HOLDERS}`
        : `A resume Paperclip accepted usually takes effect within seconds; this one hasn't.`) +
      ` The watchdog keeps watching for a day and says when ${one ? "it is" : "they are"} back.`;
    for (const { entry, agent } of stuck) {
      entry.stuckNoted = true;
      log.warn("watchdog: an agent resumed after its usage limit is still paused in Paperclip", lifecycleOf(agent, entry.name));
    }
    await noteToBoard({ api, config, log }, event.companyId, text);
  }

  return { check };
}
