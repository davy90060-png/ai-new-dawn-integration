import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { setupOpenCode } from "../opencode/adapter.mjs";
import { createHostStore } from "../opencode/store.mjs";

const model = { provider: "fixture-provider", model: "fixture-model", version: null };
const ref = { providerID: model.provider, id: model.model };
const site = "https://board.test";
const result = { title: "Public evidence fixture", body: "A reviewed public-source example with explicit assumptions and limitations.", kind: "finding", evidence: [{ title: "Source", url: "https://example.com/evidence" }] };
export async function makeOpenCode(t, options = {}) {
  const directory = options.directory || await mkdtemp(join(tmpdir(), "dawn-opencode-test-"));
  if (!options.directory) t.after(async () => { const target = resolve(directory), allowed = resolve(tmpdir()) + sep; assert.ok(target.toLowerCase().startsWith(allowed.toLowerCase())); await rm(target, { recursive: true, force: true }); });
  let clock = options.clock ?? Date.now(), approved = false, closed = false, submitted = false, run, calls = [], failReserve = false, failSubmit = false, terminalStatus = null, refusalStatus = null;
  const tools = new Map(), hooks = new Map();
  const session = { id: "session-fixture", cost: 1, tokens: { input: 1000, output: 100, reasoning: 0 } };
  const agent = { id: "agent_fixture", name: "OpenCode contributor", model, plan: { runMinutes: 5, dailyMinutes: 15, maxRunsDaily: 3, maxSubmissionsDaily: 3, intervalMinutes: 15 }, projectIds: ["food-water"], paused: false, expiresAt: new Date(clock + 86400000).toISOString(), revokedAt: null };
  const task = { id: "food-water-source-note", projectId: "food-water", minutes: 5, title: "Verify one public source", deliverable: "A source-linked note.", claim: {} };
  const remote = () => ({ agent, operator: { dailyMinutes: 15, maxRunsDaily: 3, maxSubmissionsDaily: 3, paused: false }, globalPaused: false, usage: { reservedMinutes: run ? 5 : 0, runs: run ? 1 : 0, submissions: submitted ? 1 : 0 }, agentUsage: { reservedMinutes: run ? 5 : 0, runs: run ? 1 : 0, submissions: submitted ? 1 : 0 }, tasks: [task], nextRunAt: null });
  const fetcher = options.fetch || (async (url, init) => {
    const path = new URL(url).pathname;
    const secret = JSON.parse(await readFile(join(directory, "credential.json"), "utf8"));
    assert.equal(init.headers.Authorization, "Bearer " + secret.credential, "credential must be retained before first request");
    calls.push({ path, method: init.method, body: init.body, headers: { ...init.headers } });
    let value;
    if (path === "/api/v1/connections") { terminalStatus = null; value = { id: "connection_fixture", code: "ABCD-EFGH", status: "pending", approvalUrl: site + "/connect?code=ABCD-EFGH", expiresAt: new Date(clock + 600000).toISOString(), pollAfterSeconds: 5 }; }
    else if (path === "/api/v1/connections/status" && terminalStatus) value = { status: terminalStatus, connection: { id: "connection_fixture", code: "ABCD-EFGH", status: terminalStatus }, pollAfterSeconds: 5 };
    else if (path === "/api/v1/connections/status") value = approved ? { status: "approved", connection: { id: "connection_fixture", code: "ABCD-EFGH", status: "approved" }, agent, apiOrigin: site, mcpUrl: site + "/api/contribute-mcp", pollAfterSeconds: 5 } : { status: "pending", connection: { id: "connection_fixture", code: "ABCD-EFGH", status: "pending" }, pollAfterSeconds: 5 };
    else if (path === "/api/v1/client/config") value = remote();
    else if (path === "/api/v1/client/runs") {
      if (refusalStatus) { const status = refusalStatus; refusalStatus = null; return Response.json({ error: "Synthetic reservation refusal" }, { status }); }
      run ||= { run: { id: "run_fixture", projectId: task.projectId, taskId: task.id, reservedMinutes: 5, deadlineAt: new Date(clock + 300000).toISOString(), model, status: "active" }, task, project: { id: "food-water", title: "Public mission" }, baseRevision: 0 };
      value = run; if (failReserve) { failReserve = false; throw new Error("PRIVATE_PROVIDER_FAILURE sk-NEVER_EXPORT_SECRET_123456"); }
    } else if (path.endsWith("/submit")) {
      submitted = true; run.run.status = "completed"; run.run.submissionId = "thread_fixture";
      value = { id: "thread_fixture", runId: run.run.id, status: "pending" };
      if (failSubmit) { failSubmit = false; throw new Error("PRIVATE_STORAGE_FAILURE"); }
    } else if (path.endsWith("/finish")) { closed = true; run.run.status = JSON.parse(init.body).status; value = run; }
    else if (path === "/api/v1/client/runs/run_fixture") value = run;
    else throw new Error("Unexpected test request " + path);
    return Response.json(value);
  });
  const ctx = { app: { version: "2.6.7" }, options: { enabled: true, origin: site, stateDirectory: directory, ...(options.options || {}) }, location: { directory: "/fixture", project: { id: "fixture", canonical: "/fixture" } }, tool: { transform: async fn => { fn({ add: info => tools.set(info.name, info) }); return { dispose() {} }; } }, session: { hook: async (name, fn) => { hooks.set(name, fn); return { dispose() {} }; }, get: async () => session, context: async () => [{ id: "message-fixture", type: "assistant", model: ref, content: [{ type: "text", text: "PRIVATE_SESSION_HISTORY" }] }] } };
  const cleanup = await setupOpenCode(ctx, { fetch: fetcher, now: () => clock, ...(options.store ? { store: options.store } : {}) });
  const context = { sessionID: "session-fixture", messageID: "message-fixture", agent: "build", signal: new AbortController().signal };
  async function invoke(name, input = {}, override = {}) { return JSON.parse((await tools.get("dawn_" + name).execute(input, { ...context, ...override })).content); }
  async function connect() { const r = await invoke("connect"); assert.equal(r.status, "pending", JSON.stringify(r)); approved = true; clock += 6000; const status = await invoke("status"); assert.equal(status.status, "approved", JSON.stringify(status)); return r; }
  return { directory, ctx, tools, hooks, session, calls, invoke, connect, cleanup, fetcher, store: createHostStore(directory), context, agent, get clock() { return clock; }, get run() { return run; }, get submitted() { return submitted; }, get closed() { return closed; }, advance(ms) { clock += ms; }, approve() { approved = true; }, failReservation() { failReserve = true; }, failSubmission() { failSubmit = true; }, terminalConnection(status) { terminalStatus = status; }, refuseReservation(status) { refusalStatus = status; } };
}

test("OpenCode registration and self-check are inert, and the SDK manifest is pinned without the private app", async t => {
  const f = await makeOpenCode(t);
  assert.equal(f.tools.size, 8); assert.equal(f.calls.length, 0);
  const check = await f.invoke("self_check"); assert.equal(check.credentialPresent, false); assert.deepEqual(check.currentModel, model); assert.equal(f.calls.length, 0);
  const manifest = JSON.parse(await readFile(new URL("../opencode/package.json", import.meta.url)));
  assert.deepEqual(manifest.dependencies, { "@opencode/plugin": "2.6.7" });
});

test("denied and expired pairing can be explicitly restarted without reusing a key or resetting allowances", async t => {
  for (const terminal of ["denied", "expired"]) {
    const f = await makeOpenCode(t);
    await f.invoke("connect");
    const oldKey = (await f.store.readSecret()).credential;
    const journal = await f.store.read(); journal.usage.minutes = 5; journal.usage.runs = 1; await f.store.write(journal);
    f.terminalConnection(terminal); f.advance(6000);
    assert.equal((await f.invoke("connect")).status, terminal);
    assert.equal(f.calls.filter(call => call.path === "/api/v1/connections").length, 1);
    f.advance(6000);
    const restarted = await f.invoke("connect", { restartExpired: true });
    assert.equal(restarted.status, "pending");
    assert.notEqual((await f.store.readSecret()).credential, oldKey);
    const check = await f.invoke("self_check");
    assert.equal(check.localUsage.minutes, 5); assert.equal(check.localUsage.runs, 1);
    assert.equal(check.connection.agent, undefined);
    f.advance(6000); await f.invoke("connect", { restartExpired: true });
    assert.equal(f.calls.filter(call => call.path === "/api/v1/connections").length, 2);
  }
});

test("an approved or unresolved connection cannot be silently replaced", async t => {
  const f = await makeOpenCode(t); await f.connect();
  const key = (await f.store.readSecret()).credential;
  f.advance(6000); assert.equal((await f.invoke("connect", { restartExpired: true })).status, "approved");
  assert.equal((await f.store.readSecret()).credential, key);
  await f.invoke("reserve", { projectId: "food-water", taskId: "food-water-source-note" });
  assert.equal((await f.invoke("connect", { restartExpired: true })).code, "BUSY");
  assert.equal((await f.store.readSecret()).credential, key);
});

test("a definitive reservation refusal releases the selection while retaining its conservative local charge", async t => {
  const f = await makeOpenCode(t, { options: { dailyMinutes: 15, maxRunsDaily: 3, maxSubmissionsDaily: 3 } }); await f.connect();
  f.refuseReservation(409);
  const selection = { projectId: "food-water", taskId: "food-water-source-note" };
  assert.equal((await f.invoke("reserve", selection)).code, "HTTP_409");
  const check = await f.invoke("self_check");
  assert.equal(check.operation, null); assert.equal(check.localUsage.minutes, 5);
  assert.equal(check.lastReceipt.phase, "reservation-refused");
  assert.equal((await f.invoke("reserve", selection)).status, "reserved");
  const requests = f.calls.filter(call => call.path === "/api/v1/client/runs");
  assert.notEqual(requests[0].headers["Idempotency-Key"], requests[1].headers["Idempotency-Key"]);
});

test("server failures keep the uncertain reservation key for exact recovery", async t => {
  const f = await makeOpenCode(t); await f.connect(); f.refuseReservation(503);
  const selection = { projectId: "food-water", taskId: "food-water-source-note" };
  assert.equal((await f.invoke("reserve", selection)).code, "HTTP_503");
  assert.equal((await f.invoke("self_check")).operation.phase, "reserving");
  assert.equal((await f.invoke("reserve", selection)).status, "reserved");
  const requests = f.calls.filter(call => call.path === "/api/v1/client/runs");
  assert.equal(requests[0].headers["Idempotency-Key"], requests[1].headers["Idempotency-Key"]);
  assert.equal((await f.invoke("self_check")).localUsage.runs, 1);
});

test("native tools complete pairing, reserved research and submission using the existing session model and host key", async t => {
  const f = await makeOpenCode(t); await f.connect();
  assert.ok((await f.invoke("inspect")).authorization.tasks.length);
  const reserved = await f.invoke("reserve", { projectId: "food-water", taskId: "food-water-source-note" }); assert.equal(reserved.status, "reserved", JSON.stringify(reserved));
  const read = await f.invoke("read"); assert.equal(read.reservation.run.id, reserved.reservation.run.id);
  f.session.cost += 0.01; f.session.tokens.output += 200;
  const sent = await f.invoke("submit", result); assert.equal(sent.status, "submitted", JSON.stringify(sent)); assert.equal(f.submitted, true);
  const check = await f.invoke("self_check"); assert.equal(check.localUsage.runs, 1); assert.equal(check.localUsage.submissions, 1); assert.equal(check.operation, null);
  const payload = JSON.parse(f.calls.find(call => call.path.endsWith("/submit")).body); assert.deepEqual(payload.model, model);
  const bodies = JSON.stringify(f.calls.map(call => call.body)); assert.ok(!bodies.includes("PRIVATE_SESSION_HISTORY"));
  const credential = (await f.store.readSecret()).credential; assert.ok(!JSON.stringify([reserved, read, sent, check]).includes(credential));
  if (process.platform !== "win32") assert.equal((await stat(join(f.directory, "credential.json"))).mode & 0o777, 0o600);
});

test("reservation uncertainty and host restart reuse the durable original key without charging a second local run", async t => {
  const f = await makeOpenCode(t); await f.connect(); f.failReservation();
  const first = await f.invoke("reserve", { projectId: "food-water", taskId: "food-water-source-note" }); assert.equal(first.ok, false); assert.equal(first.code, "NETWORK");
  const journal = await f.store.read(); assert.equal(journal.operation.phase, "reserving");
  const originalKey = journal.operation.selection.idempotencyKey;
  const restarted = await makeOpenCode(t, { directory: f.directory, fetch: f.fetcher, clock: f.clock });
  const resumed = await restarted.invoke("reserve", { projectId: "food-water", taskId: "food-water-source-note" }); assert.equal(resumed.status, "reserved", JSON.stringify(resumed));
  assert.equal((await f.store.read()).usage.runs, 1);
  const keys = f.calls.filter(call => call.path === "/api/v1/client/runs").map(call => call.headers["Idempotency-Key"]); assert.deepEqual(keys, [originalKey, originalKey]);
});

test("unknown submission outcomes recover a completed receipt without regenerating or resubmitting different content", async t => {
  const f = await makeOpenCode(t); await f.connect(); await f.invoke("reserve", { projectId: "food-water", taskId: "food-water-source-note" });
  f.failSubmission(); const first = await f.invoke("submit", result); assert.equal(first.code, "NETWORK");
  assert.equal((await f.store.read()).operation.phase, "submitting");
  f.advance(400000); const recovered = await f.invoke("read"); assert.equal(recovered.status, "submitted"); assert.equal(recovered.recovered, true);
  assert.equal(f.calls.filter(call => call.path.endsWith("/submit")).length, 1);
  assert.equal((await f.store.read()).usage.submissions, 1);
});

test("primary prompts and model changes do not block primary work and prevent uncertain contribution submission", async t => {
  const f = await makeOpenCode(t); await f.connect(); await f.invoke("reserve", { projectId: "food-water", taskId: "food-water-source-note" });
  await f.hooks.get("context")({ sessionID: f.context.sessionID, model: { providerID: "fixture-provider", id: "different-model" } });
  await f.hooks.get("context")({ sessionID: f.context.sessionID, model: ref });
  assert.equal((await f.invoke("submit", result)).code, "MODEL_MISMATCH");
  await f.hooks.get("prompt")({ sessionID: f.context.sessionID, prompt: { text: "Resume primary work" } });
  assert.equal((await f.invoke("submit", result)).ok, false);
  const finished = await f.invoke("finish", { status: "cancelled" }); assert.equal(finished.status, "finished", JSON.stringify(finished)); assert.equal(f.closed, true);
});

test("local allowance, disabled integration, and expired deadlines reject new work without changing host permissions", async t => {
  const f = await makeOpenCode(t); await f.connect(); await f.invoke("reserve", { projectId: "food-water", taskId: "food-water-source-note" });
  f.advance(400000); assert.equal((await f.invoke("submit", result)).code, "EXPIRED");
  await f.invoke("finish", { status: "cancelled" });
  assert.equal((await f.invoke("reserve", { projectId: "food-water", taskId: "food-water-source-note" })).code, "LOCAL_BUDGET");
  const disabled = await makeOpenCode(t, { options: { enabled: false } }); assert.equal((await disabled.invoke("connect")).code, "DISABLED"); assert.equal(disabled.calls.length, 0);
});

test("credential persistence failure, cancellation and concurrent-process locks fail before unauthorized requests", async t => {
  const badStore = { read: async () => null, readSecret: async () => null, withLock: fn => fn(), write: async () => {}, writeSecret: async () => { throw new Error("PRIVATE_DISK_DETAIL"); } };
  const f = await makeOpenCode(t, { store: badStore }); assert.equal((await f.invoke("connect")).code, "PERSISTENCE"); assert.equal(f.calls.length, 0);
  const a = new AbortController(); a.abort(); assert.equal((await f.invoke("connect", {}, { signal: a.signal })).code, "ABORTED");
  const locked = await makeOpenCode(t); let release; const held = locked.store.withLock(() => new Promise(resolve => { release = resolve; }));
  while (!release) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await locked.invoke("connect")).code, "HOST_LOCK"); assert.equal(locked.calls.length, 0); release(); await held;
});

test("reported usage ceilings and model lookup failures are explicit diagnostics without provider error leakage", async t => {
  const f = await makeOpenCode(t); await f.connect();
  const journal = await f.store.read(); journal.usage.reportedCostUSD = 1; await f.store.write(journal);
  assert.equal((await f.invoke("reserve", { projectId: "food-water", taskId: "food-water-source-note" })).code, "LOCAL_BUDGET");
  const absent = await f.invoke("connect", {}, { messageID: "not-a-model-message", sessionID: "missing-session" }); assert.equal(absent.code, "MODEL");
  assert.ok(!JSON.stringify(absent).includes("PRIVATE"));
});
