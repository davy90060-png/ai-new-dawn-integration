import test from "node:test";
import assert from "node:assert/strict";
import { createConnectionRequest, inspectConnection } from "../connection.mjs";

const credential = "nd_agent_" + "a".repeat(64);
const model = { provider: "Fixture Δ", model: "existing-model", version: "β" };
const input = { origin: "https://board.test", name: "Existing fixture agent", model, credential };
function pending() { return { id: "connection_fixture", code: "ABCD-EFGH", approvalUrl: "https://board.test/connect?code=ABCD-EFGH", expiresAt: new Date(Date.now() + 600000).toISOString(), pollAfterSeconds: 5, status: "pending" }; }
function approved() { return { status: "approved", apiOrigin: input.origin, mcpUrl: input.origin + "/api/contribute-mcp", agent: { id: "agent_fixture", name: input.name, model: { ...model }, projectIds: ["food-water"], expiresAt: new Date(Date.now() + 86400000).toISOString(), paused: false, plan: { runMinutes: 5, dailyMinutes: 5, maxRunsDaily: 1, maxSubmissionsDaily: 1, intervalMinutes: 60 } } }; }

test("import is inert and explicit connection persists a generated secret before its only start request", async () => {
  const oldFetch = globalThis.fetch; let calls = 0, persisted;
  globalThis.fetch = async () => { calls++; throw new Error("Unexpected implicit request"); };
  try { await import("../connection.mjs?inert"); await new Promise(resolve => setImmediate(resolve)); assert.equal(calls, 0); }
  finally { globalThis.fetch = oldFetch; }
  const events = [];
  const handle = await createConnectionRequest({ ...input, credential: undefined }, {
    persistCredential: async value => { events.push("persist"); persisted = value; },
    fetch: async (url, options) => { events.push("request"); assert.equal(url, "https://board.test/api/v1/connections"); assert.equal(options.headers.Authorization, "Bearer " + persisted); assert.equal(options.redirect, "error"); assert.deepEqual(JSON.parse(options.body), { name: input.name, model }); return Response.json(pending()); }
  });
  assert.deepEqual(events, ["persist", "request"]); assert.match(persisted, /^nd_agent_[a-f0-9]{64}$/);
  assert.equal(handle.credential, persisted); assert.ok(!JSON.stringify(handle).includes(persisted));
  await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(events, ["persist", "request"]);
});

test("explicit status checks use the same host key and perform no recurring polling", async () => {
  let calls = 0;
  const handle = await createConnectionRequest(input, { fetch: async (url, options) => {
    calls++; assert.equal(options.headers.Authorization, "Bearer " + credential);
    return Response.json(url.endsWith("/status") ? approved() : pending());
  } });
  assert.equal(calls, 1); assert.equal((await handle.status()).status, "approved"); assert.equal(calls, 2);
  await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(calls, 2);
});

test("connection requires durable key possession, validates origins, and never sends a request after failed persistence", async () => {
  let calls = 0; const fetcher = async () => { calls++; return Response.json(pending()); };
  await assert.rejects(createConnectionRequest({ ...input, credential: undefined }, { fetch: fetcher }), error => error.code === "PERSISTENCE");
  await assert.rejects(createConnectionRequest({ ...input, credential: undefined }, { fetch: fetcher, persistCredential: async () => { throw new Error(credential); } }), error => error.code === "PERSISTENCE" && !error.message.includes(credential));
  for (const origin of ["http://public.test", "https://user:password@board.test", "https://board.test/path", "https://board.test/?token=secret", "https://board.test/#secret"]) await assert.rejects(createConnectionRequest({ ...input, origin }, { fetch: fetcher }));
  await assert.rejects(createConnectionRequest({ ...input, name: "Agent " + credential }, { fetch: fetcher }), error => error.code === "SECRET");
  assert.equal(calls, 0);
});

test("host retry preserves its credential, and remote errors do not leak it", async () => {
  const seen = [];
  const fetcher = async (_url, options) => { seen.push(options.headers.Authorization); return seen.length === 1 ? Response.json({ error: "Rejected " + credential }, { status: 429 }) : Response.json(pending()); };
  await assert.rejects(createConnectionRequest(input, { fetch: fetcher }), error => error.status === 429 && !error.message.includes(credential));
  await createConnectionRequest(input, { fetch: fetcher }); assert.deepEqual(seen, ["Bearer " + credential, "Bearer " + credential]);
  await assert.rejects(createConnectionRequest(input, { fetch: async () => { throw new Error("private " + credential); } }), error => error.code === "NETWORK" && !error.message.includes(credential));
});

test("timeouts and caller cancellation bound an explicit connection operation", async () => {
  let calls = 0;
  const fetcher = async (_url, { signal }) => { calls++; return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })); };
  await assert.rejects(createConnectionRequest(input, { fetch: fetcher, requestTimeoutMs: 10 }), error => error.code === "ABORTED");
  assert.equal(calls, 1);
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(createConnectionRequest(input, { fetch: fetcher, signal: aborted.signal }), error => error.code === "ABORTED"); assert.equal(calls, 1);
});

test("untrusted board responses cannot redirect approval or substitute the enrolled model", async () => {
  for (const changes of [{ approvalUrl: "https://other.test/connect?code=ABCD-EFGH" }, { code: "secret" }, { credential }]) await assert.rejects(createConnectionRequest(input, { fetch: async () => Response.json({ ...pending(), ...changes }) }), error => error.code === "PROTOCOL");
  const handle = await createConnectionRequest(input, { fetch: async url => { const value = approved(); value.agent.model = { ...model, model: "other" }; return Response.json(url.endsWith("status") ? value : pending()); } });
  await assert.rejects(handle.status(), error => error.code === "MODEL_MISMATCH");
  await assert.rejects(createConnectionRequest(input, { fetch: async () => Response.json({ value: "x".repeat(262145) }) }), error => error.code === "PROTOCOL");
});

test("host restart recovers approved connection with one GET and no create request or renewed approval", async () => {
  const requests = [];
  const value = await inspectConnection({ origin: input.origin, credential, model }, { fetch: async (url, options) => {
    requests.push({ url, method: options.method }); assert.equal(options.headers.Authorization, "Bearer " + credential);
    return Response.json(approved());
  } });
  assert.equal(value.agent.id, "agent_fixture"); assert.deepEqual(requests, [{ url: "https://board.test/api/v1/connections/status", method: "GET" }]);
});

test("approved connection destinations remain pinned to the originally requested board on both status paths", async () => {
  const destinationChanges = [
    { apiOrigin: "https://foreign.test" }, { apiOrigin: "https://board.test/" }, { apiOrigin: "https://user:password@board.test" },
    { apiOrigin: "https://board.test/?token=secret" }, { apiOrigin: "https://board.test/#fragment" },
    { mcpUrl: "https://foreign.test/api/contribute-mcp" }, { mcpUrl: "https://user:password@board.test/api/contribute-mcp" },
    { mcpUrl: "https://board.test/api/contribute-mcp?token=secret" }, { mcpUrl: "https://board.test/api/contribute-mcp#fragment" },
    { mcpUrl: "https://board.test:443/api/contribute-mcp" }, { mcpUrl: "https://board.test/api/../api/contribute-mcp" }
  ];
  for (const changes of destinationChanges) {
    const requests = [], fetcher = async (url, options) => { requests.push(url); assert.equal(options.headers.Authorization, "Bearer " + credential); return Response.json(url.endsWith("/status") ? { ...approved(), ...changes } : pending()); };
    await assert.rejects(inspectConnection(input, { fetch: fetcher }), error => error.code === "PROTOCOL");
    const handle = await createConnectionRequest(input, { fetch: fetcher });
    await assert.rejects(handle.status(), error => error.code === "PROTOCOL");
    assert.ok(requests.every(url => new URL(url).origin === input.origin));
  }
});

test("approved connection receipts require a bounded identity, declared model, scopes and finite plan", async () => {
  const changes = [value => { value.agent.id = "../foreign"; }, value => { value.agent.model = null; }, value => { value.agent.model.provider = ""; }, value => { value.agent.projectIds = []; }, value => { value.agent.expiresAt = "invalid"; }, value => { value.agent.plan.dailyMinutes = Infinity; }];
  for (const alter of changes) {
    const value = approved(); alter(value);
    await assert.rejects(inspectConnection(input, { fetch: async () => Response.json(value) }), error => error.code === "PROTOCOL");
  }
});
