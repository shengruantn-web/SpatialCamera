import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../scripts/maintenance.mjs", import.meta.url));
const token = "a".repeat(64);
const secret = "private-fixture-marker";
const status = { stale_leases: 0, due_deletions: 2, due_collections: 1, gc_gave_up: 2, cron_run_age_s: null,
  manual_started_age_s: 3, manual_completed_age_s: null };
const run = { expired_leases: 0, purged_captures: 2, collected_captures: 1, orphan_objects_deleted: 4 };

async function invoke(args, env = {}) {
  try {
    const result = await promisify(execFile)(process.execPath, [cli, ...args], {
      env: { MAINTENANCE_TOKEN: token, ...env },
    });
    return { code: 0, ...result };
  } catch ({ code, stdout, stderr }) { return { code, stdout, stderr }; }
}

async function local(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: req.url, headers: req.headers, body });
    handler(res, req);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { origin: "http://127.0.0.1:" + server.address().port, requests };
}

test("one GET or explicitly marked empty POST and only allowlisted output", async t => {
  const { origin, requests } = await local(t, (res, req) => res.end(JSON.stringify({
    ...(req.method === "POST" ? run : status), private_note: secret,
  })));
  for (const [mode, result] of [["--check", status], ["--run", run]]) {
    const { code, stdout, stderr } = await invoke([mode, origin], { SPATIAL_GATEWAY_HEADERS: '{"X-Service":"fixture"}' });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(stdout), result);
    assert.doesNotMatch(stdout + stderr, new RegExp(secret + "|" + token));
    assert.match(stderr, mode === "--run" ? /delete eligible data/ : /orphan objects/);
  }
  assert.deepEqual(requests.map(r => [r.method, r.path, r.headers["x-spatial-maintenance"], r.body]), [
    ["GET", "/api/maintenance/status", undefined, ""], ["POST", "/api/maintenance/run", "run", ""],
  ]);
  for (const request of requests) {
    assert.equal(request.headers.authorization, "Bearer " + token);
    assert.equal(request.headers["x-service"], "fixture");
  }
});

test("invalid origins, modes, secrets and headers fail without a request or echo", async t => {
  const { origin, requests } = await local(t, res => res.end());
  const cases = [
    [[origin]], [["--both", origin]], [["--check", "http://example.invalid"]],
    ...["/private", "/a/..", "?" + secret, "#" + secret].map(suffix => [["--run", origin + suffix]]),
    [["--run", origin.replace("//", "//" + secret + "@")]],
    [["--check", origin], { MAINTENANCE_TOKEN: secret }], [["--check", origin], { WORKER_TOKEN: token }],
    ...["invalid" + secret, "[]", '{"X-Service":1}',
      ...["Authorization", "Host", "X-Job-Lease", "X-Spatial-Maintenance", "oai-authenticated-user-email", "X-Forwarded-User"]
        .map(name => JSON.stringify({ [name]: secret }))].map(raw => [["--run", origin], { SPATIAL_GATEWAY_HEADERS: raw }]),
  ];
  for (const [args, env] of cases) {
    const result = await invoke(args, env);
    assert.equal(result.code, 2);
    assert.doesNotMatch(result.stderr + result.stdout, new RegExp(secret + "|" + token));
  }
  assert.equal(requests.length, 0);
});

test("status failures, malformed counts and redirects produce no replay or disclosure", async t => {
  const replies = [[409, /heartbeat/, 'Scheduled maintenance is current.'], [429, /cooldown/, 'Manual maintenance ran recently.'],
    [503, /storage/, 'Maintenance was incomplete.'], [401, /Unauthorized/, 'Unauthorized operator.'], [404, /disabled/, 'Not found.'],
    [404, /Unexpected/], [429, /Unexpected/], [401, /Unexpected/], [307, /failed/], [200, /Invalid/]];
  let index = 0;
  const { origin, requests } = await local(t, res => {
    res.writeHead(replies[index][0], { location: "/private-" + secret });
    res.end(JSON.stringify({ ...run, error: replies[index][2] ?? secret, expired_leases: -1, detail: secret }));
  });
  for (const [, message] of replies) {
    const result = await invoke(["--run", origin]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr + result.stdout, new RegExp(secret + "|" + token));
    assert.equal(requests.length, ++index);
  }
});
