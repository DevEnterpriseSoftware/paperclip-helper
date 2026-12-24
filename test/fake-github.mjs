// A small in-memory stand-in for the parts of GitHub's REST API the relay uses.
// Tests seed `pulls`, run a sweep, then inspect `comments` and `requests`.

import http from "node:http";

// A pull request as GitHub lists it. `mergeable` is only served on the single-PR
// route; an array is served one value per read (null = still being worked out).
export const pull = (number, extra = {}) => ({
  number,
  state: "open",
  draft: false,
  title: `ACM-1: change ${number}`,
  body: "",
  html_url: `https://github.com/org/app/pull/${number}`,
  head: { ref: `change-${number}`, sha: `sha-${number}-a` },
  base: { ref: "main" },
  mergeable: true,
  ...extra,
});

export async function startFakeGitHub({ token = "ghp_testtoken0123456789abcdef" } = {}) {
  const repos = {}; // "org/app" → repository metadata, including default_branch
  const branches = {}; // "org/app" → { [name]: branch }
  const pulls = {}; // "org/app" → [pull]
  const runs = {}; // "org/app" → { [runId]: workflow run, with `jobs` (served on the jobs route) and `onRerun(run)` }
  const reruns = []; // { repo, id }
  const statuses = {}; // "org/app" → { [sha]: [commit status], newest first }
  const annotations = {}; // check run (job) id → [{ annotation_level, message }]
  const graphql = []; // { query, variables }
  const comments = []; // { repo, number, body }
  const requests = [];
  const fail = {}; // "POST comments" or "GET pull 8" → status
  // The token GitHub accepts. A test renews it (as a GitHub App's hourly token is) by setting `current.token`.
  const current = { token };

  const send = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url, "http://github");
      requests.push({ method: req.method, path: url.pathname + url.search });
      if (req.headers.authorization !== `Bearer ${current.token}`) return send(res, 401, { message: "Bad credentials" });
      let m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)$/);
      if (m && req.method === "GET") {
        if (fail["GET repo"]) return send(res, fail["GET repo"], { message: "Server Error" });
        return repos[m[1]] ? send(res, 200, repos[m[1]]) : send(res, 404, { message: "Not Found" });
      }
      m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/branches\/(.+)$/);
      if (m && req.method === "GET") {
        const branch = branches[m[1]]?.[decodeURIComponent(m[2])];
        return branch ? send(res, 200, branch) : send(res, 404, { message: "Not Found" });
      }
      m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/pulls$/);
      if (m && req.method === "GET") {
        const base = url.searchParams.get("base");
        // state defaults to open, like GitHub; head is "owner:branch".
        const state = url.searchParams.get("state") ?? "open";
        const head = url.searchParams.get("head");
        const rows = (pulls[m[1]] ?? []).filter(
          (p) =>
            (state === "all" || p.state === state) &&
            (!base || p.base.ref === base) &&
            (!head || `${m[1].split("/")[0]}:${p.head.ref}` === head),
        );
        // The list never says whether a PR merges.
        return send(res, 200, rows.map(({ mergeable, ...rest }) => rest));
      }
      m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/);
      if (m && req.method === "GET") {
        const found = (pulls[m[1]] ?? []).find((p) => p.number === Number(m[2]));
        if (!found) return send(res, 404, { message: "Not Found" });
        // A status fails every read; an array fails one read per entry, then reads succeed.
        const key = `GET pull ${m[2]}`;
        if (fail[key]) {
          const status = Array.isArray(fail[key]) ? fail[key].shift() : fail[key];
          if (Array.isArray(fail[key]) && !fail[key].length) delete fail[key];
          return send(res, status, { message: status === 404 ? "Not Found" : "Server Error" });
        }
        const mergeable = Array.isArray(found.mergeable)
          ? found.mergeable.length > 1
            ? found.mergeable.shift()
            : found.mergeable[0]
          : found.mergeable;
        return send(res, 200, { ...found, mergeable });
      }
      // A commit's statuses, newest first, paged. The ref is a SHA or heads/<branch>.
      m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/commits\/(.+)\/statuses$/);
      if (m && req.method === "GET") {
        if (fail["GET statuses"]) return send(res, fail["GET statuses"], { message: fail["GET statuses"] === 401 ? "Bad credentials" : "Resource not accessible by personal access token" });
        const perPage = Number(url.searchParams.get("per_page") ?? 30);
        const page = Number(url.searchParams.get("page") ?? 1);
        const rows = statuses[m[1]]?.[decodeURIComponent(m[2])] ?? [];
        return send(res, 200, rows.slice((page - 1) * perPage, page * perPage));
      }
      // One workflow's runs, by its file name: the list below, for the runs whose path is that file.
      m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/actions(?:\/workflows\/([^/]+))?\/runs$/);
      if (m && req.method === "GET") {
        const file = m[2] ? decodeURIComponent(m[2]) : null;
        // Newest first, filtered by event and `created=>=<time>`, paged, like GitHub's list.
        // `head_sha` (the runs of one commit) and `branch` too.
        const event = url.searchParams.get("event");
        const headSha = url.searchParams.get("head_sha");
        const branch = url.searchParams.get("branch");
        const after = Date.parse(String(url.searchParams.get("created") ?? "").replace(/^>=/, "")) || 0;
        const perPage = Number(url.searchParams.get("per_page") ?? 30);
        const page = Number(url.searchParams.get("page") ?? 1);
        const rows = Object.values(runs[m[1]] ?? {})
          .filter((r) => !file || String(r.path ?? "").split("@")[0].endsWith(`/${file}`))
          .filter((r) => (!event || r.event === event) && (!headSha || r.head_sha === headSha) && (!branch || r.head_branch === branch) && (!after || Date.parse(r.created_at) >= after))
          .sort((a, b) => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0) || Number(b.id) - Number(a.id))
          .map(({ jobs, onRerun, ...rest }) => rest);
        return send(res, 200, { total_count: rows.length, workflow_runs: rows.slice((page - 1) * perPage, page * perPage) });
      }
      m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/check-runs\/(\d+)\/annotations$/);
      if (m && req.method === "GET") {
        if (fail["GET annotations"]) return send(res, fail["GET annotations"], { message: "Resource not accessible by integration" });
        return send(res, 200, annotations[m[2]] ?? []);
      }
      if (url.pathname === "/graphql" && req.method === "POST") {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        graphql.push(body);
        if (fail["POST graphql"]) return send(res, 200, { errors: [{ message: "Resource not accessible by integration" }] });
        return send(res, 200, { data: { enqueuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } } });
      }
      m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(\/jobs|\/rerun-failed-jobs)?$/);
      if (m) {
        if (!m[3] && req.method === "GET" && fail["GET run"]) return send(res, fail["GET run"], { message: "Resource not accessible by integration" });
        const run = runs[m[1]]?.[m[2]];
        if (!run) return send(res, 404, { message: "Not Found" });
        if (m[3] === "/jobs" && req.method === "GET") return send(res, 200, { total_count: (run.jobs ?? []).length, jobs: run.jobs ?? [] });
        if (m[3] === "/rerun-failed-jobs" && req.method === "POST") {
          if (fail["POST rerun"]) return send(res, fail["POST rerun"], { message: "Resource not accessible by integration" });
          reruns.push({ repo: m[1], id: m[2] });
          run.onRerun?.(run);
          return send(res, 201, {});
        }
        if (!m[3] && req.method === "GET") {
          const { jobs, onRerun, ...rest } = run;
          return send(res, 200, rest);
        }
      }
      m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/);
      if (m && req.method === "POST") {
        if (fail["POST comments"]) return send(res, fail["POST comments"], { message: "Resource not accessible by personal access token" });
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")).body;
        comments.push({ repo: m[1], number: Number(m[2]), body });
        return send(res, 201, { id: comments.length });
      }
      send(res, 404, { message: "Not Found" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    token,
    current,
    repos,
    branches,
    pulls,
    runs,
    reruns,
    statuses,
    annotations,
    graphql,
    comments,
    requests,
    fail,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
