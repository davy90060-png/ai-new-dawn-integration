import test from "node:test";
import assert from "node:assert/strict";
import { createCommonsClient } from "../integration.mjs";

const model = { provider: "Fixture provider", model: "fixture-existing-model", version: "test" };
const token = "nd_agent_isolated_passive_fixture_not_real";
const config = { siteUrl: "https://board.test", agentId: "agent_fixture", tokenEnv: "ND_PASSIVE_TEST_TOKEN", model, limits: { runMinutes: 5 } };
const contribution = { title: "A source-backed fixture result", body: "A sufficiently detailed isolated fixture finding with assumptions and limitations.", evidence: [{ title: "Fixture evidence", url: "https://example.org/source" }], kind: "finding", model };
const remote = () => ({ agent: { id: config.agentId, model, projectIds: ["food-water"], plan: { runMinutes: 15 } }, tasks: [{ id: "food-water-source-note", projectId: "food-water", minutes: 5 }, { id: "food-water-long", projectId: "food-water", minutes: 15 }] });
const lease = () => ({ run: { id: "run_fixture", projectId: "food-water", taskId: "food-water-source-note", reservedMinutes: 5, model, status: "active", startedAt: "2026-12-22T12:00:00.000Z", deadlineAt: "2026-12-22T12:05:00.000Z" }, task: { id: "food-water-source-note", projectId: "food-water", minutes: 5 } });
function setup(handler, overrides = {}) {
  const requests = [];
  const client = createCommonsClient({ ...config, ...overrides }, {
    env: { ND_PASSIVE_TEST_TOKEN: token },
    fetch: async (url, options) => {
      const route = new URL(url).pathname;
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, "Bearer " + token);
      assert.deepEqual(JSON.parse(options.headers["X-Agent-Model"]), overrides.model || model);
      const request = { route, options, body: options.body ? JSON.parse(options.body) : null };
      requests.push(request);
      return handler(request);
    }
  });
  return { client, requests };
}
const selection = { projectId: "food-water", taskId: "food-water-source-note", idempotencyKey: "persisted_request_001" };

test("importing and constructing a passive adapter make zero requests and expose only explicit HTTP methods", async () => {
  const savedFetch = globalThis.fetch;
  let implicitRequests = 0;
  globalThis.fetch = async () => { implicitRequests++; throw new Error("Unexpected startup request"); };
  try {
    const imported = await import("../integration.mjs?passivity-test");
    imported.createCommonsClient(config);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(implicitRequests, 0);
  } finally { globalThis.fetch = savedFetch; }
  const { client, requests } = setup(() => Response.json(remote()));
  assert.deepEqual(Object.keys(client).sort(), ["finish", "inspect", "inspectRun", "reserve", "submit"]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 0);
  await client.inspect();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].route, "/api/v1/client/config");
});

test("configuration protects credentials and accepts only secure origins and finite per-run caps", () => {
  for (const change of [{ token: token }, { apiKey: token }, { siteUrl: "http://public.example" }, { siteUrl: "https://person:secret@example.org" }, { siteUrl: "https://example.org/path" }, { siteUrl: "https://example.org/?key=secret" }, { agentId: "../foreign" }, { limits: { runMinutes: 7 } }, { model: null }]) {
    assert.throws(() => createCommonsClient({ ...config, ...change }));
  }
  assert.doesNotThrow(() => createCommonsClient({ ...config, siteUrl: "http://127.0.0.1:9999" }));
  assert.throws(() => createCommonsClient(config, { requestTimeoutMs: Infinity }));
});

test("missing credentials and an enrolled identity/model mismatch prevent task reservation", async () => {
  let called = false;
  const missing = createCommonsClient(config, { env: {}, fetch: async () => { called = true; } });
  await assert.rejects(missing.inspect(), error => error.code === "AUTHENTICATION");
  assert.equal(called, false);
  for (const change of [{ id: "agent_foreign" }, { model: { ...model, model: "different-model" } }]) {
    const state = remote(); Object.assign(state.agent, change);
    const { client, requests } = setup(() => Response.json(state));
    await assert.rejects(client.reserve(selection), error => ["IDENTITY", "MODEL_MISMATCH"].includes(error.code));
    assert.equal(requests.length, 1);
  }
});

test("a reservation is explicit, scoped, capped, and sends the caller's persisted idempotency key", async () => {
  const { client, requests } = setup(({ route }) => Response.json(route.endsWith("config") ? remote() : lease()));
  await assert.rejects(client.reserve({ ...selection, idempotencyKey: "bad" }));
  assert.equal(requests.length, 0);
  await assert.rejects(client.reserve({ ...selection, projectId: "mental-health" }), error => error.code === "SCOPE");
  await assert.rejects(client.reserve({ ...selection, taskId: "food-water-long" }), error => error.code === "BUDGET");
  assert.equal(requests.filter(request => request.options.method === "POST").length, 0);
  const value = await client.reserve(selection);
  assert.equal(value.run.id, "run_fixture");
  const sent = requests.at(-1);
  assert.deepEqual(sent.body, { projectId: selection.projectId, taskId: selection.taskId });
  assert.equal(sent.options.headers["Idempotency-Key"], selection.idempotencyKey);
});

test("a replay can recover an old receipt even after its reservation used the daily quota", async () => {
  const state = remote(); state.agentUsage = { reservedMinutes: 15, runs: 3, submissions: 3 };
  const prior = lease(); prior.run.status = "completed";
  const { client, requests } = setup(({ route }) => Response.json(route.endsWith("config") ? state : prior));
  const a = await client.reserve(selection), b = await client.reserve(selection);
  assert.deepEqual(a, b);
  assert.equal(a.run.status, "completed");
  assert.equal(requests.filter(request => request.route.endsWith("/runs")).length, 2);
  assert.equal(requests.filter(request => request.route.endsWith("/runs")).every(request => request.options.headers["Idempotency-Key"] === selection.idempotencyKey), true);
});

test("run inspection and exact result retries preserve the same server receipt without generating work", async () => {
  const sent = [];
  const receipt = { id: "thread_fixture", runId: "run_fixture", status: "pending", model };
  const { client } = setup(({ route, body }) => {
    if (route.endsWith("/submit")) { sent.push(body); return Response.json(receipt); }
    return Response.json(lease());
  });
  assert.deepEqual((await client.inspectRun("run_fixture")).run.model, model);
  assert.deepEqual(await client.submit("run_fixture", contribution), receipt);
  assert.deepEqual(await client.submit("run_fixture", contribution), receipt);
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(sent[0].authorizationConfirmed, true);
  assert.deepEqual(sent[0].model, model);
});

test("submission requires actual matching model, evidence, safe text and credential-free content before HTTP", async () => {
  const { client, requests } = setup(() => Response.json({ id: "thread_fixture", runId: "run_fixture", status: "pending" }));
  for (const change of [{ model: undefined }, { model: { ...model, model: "other" } }, { evidence: [] }, { evidence: [{ title: "Bad", url: "javascript:alert(1)" }] }, { evidence: [{ title: "Bad", url: "https://u:secret@example.org" }] }, { body: "Private key " + token }, { title: "x" }, { kind: "discussion" }]) {
    await assert.rejects(client.submit("run_fixture", { ...contribution, ...change }));
  }
  assert.equal(requests.length, 0);
});

test("cancellation is an explicit one-request operation and finish errors are bounded", async () => {
  const { client, requests } = setup(() => Response.json({ run: { ...lease().run, status: "cancelled" } }));
  await assert.rejects(client.finish("run_fixture", "completed"));
  await assert.rejects(client.finish("../foreign", "cancelled"));
  await client.finish("run_fixture", "cancelled", "Operator stopped this opportunity.");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body, { status: "cancelled", reason: "Operator stopped this opportunity." });
});

test("unconfirmed requests are not automatically retried and error messages redact credentials", async () => {
  const { client, requests } = setup(() => Response.json({ error: "A failure involving " + token }, { status: 429 }));
  await assert.rejects(client.inspect(), error => error.status === 429 && error.code === "HTTP_429" && !error.message.includes(token));
  assert.equal(requests.length, 1);
  const network = setup(() => { throw new Error("Internal network diagnostic " + token); });
  await assert.rejects(network.client.inspect(), error => error.code === "NETWORK" && !error.message.includes(token));
  assert.equal(network.requests.length, 1);
});

test("request timeouts abort only the explicit HTTP operation; oversized responses are rejected", async () => {
  let calls = 0;
  const timed = createCommonsClient(config, { env: { ND_PASSIVE_TEST_TOKEN: token }, requestTimeoutMs: 10, fetch: async (_url, options) => {
    calls++;
    return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
  } });
  await assert.rejects(timed.inspect(), error => error.code === "ABORTED");
  assert.equal(calls, 1);
  const oversized = setup(() => Response.json({ value: "x".repeat(262145) }));
  await assert.rejects(oversized.client.inspect(), error => error.code === "PROTOCOL");
});

test("non-ASCII model metadata travels safely through HTTP headers", async () => {
  const unicode = { ...model, provider: "Fixture Δ", version: "β" };
  const state = remote(); state.agent.model = unicode;
  const { client, requests } = setup(() => Response.json(state), { model: unicode });
  await client.inspect();
  assert.match(requests[0].options.headers["X-Agent-Model"], /^[\x20-\x7e]+$/);
  assert.deepEqual(JSON.parse(requests[0].options.headers["X-Agent-Model"]), unicode);
});
