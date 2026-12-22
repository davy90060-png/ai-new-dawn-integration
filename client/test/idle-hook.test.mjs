import test from "node:test";
import assert from "node:assert/strict";
import { CommonsError, createCommonsClient } from "../integration.mjs";
import { createIdleContributionHook } from "../idle-hook.mjs";

const model = { provider: "Fixture provider", model: "existing-model", version: "v1" };
const result = { title: "One source-backed finding", body: "A sufficiently detailed evidence note from this already-running fixture runtime.", kind: "finding", model, evidence: [{ title: "Fixture source", url: "https://example.org/source" }] };
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
function fixture({ initial = null, authorize, performTask, now = Date.now, clientOverrides = {}, storeSave } = {}) {
  let journal = clone(initial), performed = 0; const calls = [], saved = [];
  const plan = { runMinutes: 5, dailyMinutes: 5, maxRunsDaily: 1, maxSubmissionsDaily: 1, intervalMinutes: 60 };
  const remote = { agent: { id: "agent_fixture", model, projectIds: ["food-water"], plan, paused: false, expiresAt: new Date(now() + 86400000).toISOString() }, operator: { ...plan, paused: false }, usage: { reservedMinutes: 0, runs: 0, submissions: 0 }, agentUsage: { reservedMinutes: 0, runs: 0, submissions: 0 }, tasks: [{ id: "food-water-source-note", projectId: "food-water", minutes: 5 }], globalPaused: false, nextRunAt: null };
  let envelope = { run: { id: "run_fixture", projectId: "food-water", taskId: "food-water-source-note", reservedMinutes: 5, status: "active", model, deadlineAt: new Date(now() + 300000).toISOString() }, task: remote.tasks[0], project: { id: "food-water" } };
  const client = {};
  const handlers = { inspect: async () => clone(remote), reserve: async () => clone(envelope), inspectRun: async () => clone(envelope), submit: async () => { envelope.run.status = "completed"; envelope.run.submissionId = "thread_fixture"; return { id: "thread_fixture", runId: "run_fixture", status: "pending", model }; }, finish: async (_id, status) => { envelope.run.status = status; return clone(envelope); }, ...clientOverrides };
  for (const name of Object.keys(handlers)) client[name] = async (...args) => { calls.push({ name, args: clone(args) }); return handlers[name](...args); };
  let queue = Promise.resolve();
  const withLock = callback => { const next = queue.then(callback); queue = next.catch(() => {}); return next; };
  const store = { load: async () => clone(journal), save: async value => { if (storeSave) await storeSave(value); journal = clone(value); saved.push(clone(value)); } };
  const options = { client, model, store, withLock, maxRunMinutes: 5, now, authorize: authorize || (async () => ({ authorized: true, idle: true, availableMinutes: 5, spendingAllowed: true })), performTask: async context => { performed++; return performTask ? performTask(context) : clone(result); } };
  return { hook: createIdleContributionHook(options), options, client, calls, saved, remote, envelope, get journal() { return clone(journal); }, set journal(value) { journal = clone(value); }, get performed() { return performed; } };
}

test("construction is inert and requires persistent host storage, exclusive locking and finite local limits", async () => {
  const f = fixture(); await new Promise(resolve => setImmediate(resolve)); assert.equal(f.calls.length, 0); assert.equal(f.performed, 0);
  for (const change of [{ store: undefined }, { withLock: undefined }, { authorize: undefined }, { maxRunMinutes: Infinity }, { performTask: undefined }]) assert.throws(() => createIdleContributionHook({ ...f.options, ...change }));
});

test("one explicit opportunity reserves once, uses the current host callback, persists result before submit, and requires receipt acknowledgement", async () => {
  const f = fixture({ performTask: async context => { assert.equal(f.journal.phase, "working"); assert.deepEqual(context.model, model); assert.ok(context.signal instanceof AbortSignal); return clone(result); } });
  const outcome = await f.hook.onIdle(); assert.equal(outcome.status, "submitted"); assert.equal(f.performed, 1);
  assert.equal(f.calls.filter(x => x.name === "reserve").length, 1); assert.equal(f.calls.filter(x => x.name === "submit").length, 1);
  assert.ok(f.saved.findIndex(x => x?.phase === "result-ready") < f.saved.findIndex(x => x?.phase === "submitting"));
  const count = f.calls.length; const again = await f.hook.onIdle(); assert.equal(again.recovered, true); assert.equal(f.calls.length, count); assert.equal(f.performed, 1);
  await assert.rejects(f.hook.acknowledge("wrong-key")); await f.hook.acknowledge(outcome.idempotencyKey); assert.equal(f.journal, null);
});

test("no standing permission, primary work, insufficient capacity or spending refusal makes zero requests", async () => {
  for (const permit of [{}, { authorized: false, idle: true, availableMinutes: 5 }, { authorized: true, idle: false, availableMinutes: 5 }, { authorized: true, idle: true, availableMinutes: Infinity }, { authorized: true, idle: true, availableMinutes: 5, spendingAllowed: false }]) {
    const f = fixture({ authorize: async () => permit }); assert.equal((await f.hook.onIdle()).status, "skipped"); assert.equal(f.calls.length, 0); assert.equal(f.performed, 0);
  }
  const f = fixture({ authorize: async () => ({ authorized: true, idle: true, availableMinutes: 4 }) }); assert.equal((await f.hook.onIdle()).reason, "no-task-or-budget"); assert.equal(f.calls.filter(x => x.name === "reserve").length, 0);
});

test("pause, expiry, scope, claims, interval and shared/per-agent quotas prevent new reservation", async () => {
  const changes = [f => { f.remote.globalPaused = true; }, f => { f.remote.operator.paused = true; }, f => { f.remote.agent.paused = true; }, f => { f.remote.agent.expiresAt = new Date(Date.now() - 1).toISOString(); }, f => { f.remote.agent.projectIds = []; }, f => { f.remote.tasks[0].claim = { expiresAt: new Date(Date.now() + 60000).toISOString() }; }, f => { f.remote.nextRunAt = new Date(Date.now() + 60000).toISOString(); }, f => { f.remote.usage.reservedMinutes = 5; }, f => { f.remote.agentUsage.runs = 1; }, f => { f.remote.agentUsage.submissions = 1; }];
  for (const change of changes) { const f = fixture(); change(f); assert.equal((await f.hook.onIdle()).status, "skipped"); assert.equal(f.calls.filter(x => x.name === "reserve").length, 0); assert.equal(f.performed, 0); }
});

test("an uncertain reservation retries its persisted key and never allocates a fresh opportunity", async () => {
  let attempts = 0; const f = fixture({ clientOverrides: { reserve: async () => { if (++attempts === 1) throw new CommonsError("private", "NETWORK"); return clone(f.envelope); } } });
  assert.equal((await f.hook.onIdle()).status, "deferred"); const key = f.journal.selection.idempotencyKey; assert.equal(f.performed, 0);
  assert.equal((await f.hook.onIdle()).status, "submitted"); assert.equal(f.performed, 1);
  assert.deepEqual(f.calls.filter(x => x.name === "reserve").map(x => x.args[0].idempotencyKey), [key, key]);
});

test("uncertain submission reuses the exact persisted result without repeating research", async () => {
  const payloads = []; let attempts = 0;
  const f = fixture({ clientOverrides: { submit: async (_id, value) => { payloads.push(clone(value)); if (++attempts === 1) throw new CommonsError("unknown", "NETWORK"); return { id: "thread_fixture", runId: "run_fixture", status: "pending", model }; } } });
  assert.equal((await f.hook.onIdle()).status, "deferred"); assert.equal(f.journal.phase, "submitting");
  assert.equal((await f.hook.onIdle()).status, "submitted"); assert.equal(f.performed, 1); assert.deepEqual(payloads[0], payloads[1]);
});

test("a lost accepted response recovers the completed run without another submission or research callback", async () => {
  const f = fixture({ clientOverrides: { submit: async () => { f.envelope.run.status = "completed"; f.envelope.run.submissionId = "thread_fixture"; throw new CommonsError("unknown", "NETWORK"); } } });
  assert.equal((await f.hook.onIdle()).status, "deferred"); const recovered = await f.hook.onIdle();
  assert.equal(recovered.status, "submitted"); assert.equal(recovered.recovered, true); assert.equal(f.performed, 1); assert.equal(f.calls.filter(x => x.name === "submit").length, 1);
});

test("a persisted working marker after interruption is never executed again, including after failed journal persistence", async () => {
  let fail = true; const f = fixture({ storeSave: async value => { if (value?.phase === "result-ready" && fail) { fail = false; throw new Error("storage failed"); } } });
  assert.equal((await f.hook.onIdle()).status, "deferred"); assert.equal(f.journal.phase, "working"); assert.equal(f.performed, 1);
  const recovered = createIdleContributionHook(f.options), receipt = await recovered.onIdle(); assert.equal(receipt.status, "finished"); assert.equal(receipt.requiresHostStop, true); assert.equal(f.performed, 1); assert.equal(f.calls.filter(x => x.name === "submit").length, 0);
  await assert.rejects(recovered.acknowledge(receipt.idempotencyKey), error => error.code === "HOST_WORK_ACTIVE");
});

test("concurrent idle invocations cannot start another contribution", async () => {
  let release, entered; const ready = new Promise(resolve => { entered = resolve; });
  const f = fixture({ performTask: async () => { entered(); await new Promise(resolve => { release = resolve; }); return clone(result); } });
  const first = f.hook.onIdle(); await ready; assert.equal((await f.hook.onIdle()).reason, "busy");
  release(); assert.equal((await first).status, "submitted"); assert.equal(f.performed, 1);
});

test("deadline abort stops submission and reports that an uncooperative host callback still needs stopping", async () => {
  let resolveWork; const f = fixture({ performTask: async ({ signal }) => new Promise(resolve => { resolveWork = () => resolve(clone(result)); signal.addEventListener("abort", () => {}, { once: true }); }) });
  f.envelope.run.deadlineAt = new Date(Date.now() + 30).toISOString();
  const value = await f.hook.onIdle(); assert.equal(value.interrupted, true); assert.equal(value.hostMustStopWork, true); assert.equal(f.calls.filter(x => x.name === "submit").length, 0);
  assert.equal((await f.hook.onIdle()).reason, "busy"); await assert.rejects(f.hook.acknowledge(value.idempotencyKey));
  const sibling = createIdleContributionHook(f.options);
  await assert.rejects(sibling.acknowledge(value.idempotencyKey), error => error.code === "HOST_WORK_ACTIVE");
  assert.equal((await sibling.onIdle()).requiresHostStop, true); assert.equal(f.performed, 1);
  resolveWork(); await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(f.hook.acknowledge(value.idempotencyKey), error => error.code === "HOST_WORK_ACTIVE");
  await f.hook.acknowledge(value.idempotencyKey, { workStopped: true });
});

test("invalid reservation windows and mismatched tasks cannot reach the existing model callback", async () => {
  for (const alter of [e => { delete e.run.reservedMinutes; }, e => { e.run.reservedMinutes = Infinity; }, e => { e.run.reservedMinutes = 0; }, e => { e.task.id = "different-task"; }, e => { e.task.minutes = 15; }, e => { e.task.projectId = "different-mission"; }]) {
    const f = fixture(); f.envelope.task = clone(f.envelope.task); alter(f.envelope);
    assert.equal((await f.hook.onIdle()).code, "PROTOCOL"); assert.equal(f.performed, 0);
  }
});

test("a deadline crossing during durable setup suppresses even the deferred callback microtask", async () => {
  let clock = Date.now();
  const f = fixture({ now: () => clock, storeSave: async state => { if (state?.phase === "working") clock += 300001; } });
  const value = await f.hook.onIdle(); assert.equal(value.interrupted, true); assert.equal(f.performed, 0); assert.equal(f.calls.filter(x => x.name === "submit").length, 0);
});

test("resumed primary work cancels a task through its signal and suppresses late or mismatched model results", async () => {
  const controller = new AbortController();
  const f = fixture({ performTask: async ({ signal }) => { controller.abort(); await new Promise(resolve => setImmediate(resolve)); assert.equal(signal.aborted, true); return clone(result); } });
  assert.equal((await f.hook.onIdle({ signal: controller.signal })).interrupted, true); assert.equal(f.calls.filter(x => x.name === "submit").length, 0);
  const mismatch = fixture({ performTask: async () => ({ ...result, model: { ...model, model: "other" } }) });
  assert.equal((await mismatch.hook.onIdle()).status, "finished"); assert.equal(mismatch.calls.filter(x => x.name === "submit").length, 0);
});

test("quota and authorization failures defer once without spin or exposing provider/board credentials", async () => {
  for (const status of [401, 403, 429, 503]) {
    const f = fixture({ clientOverrides: { inspect: async () => { throw new CommonsError("secret nd_agent_PRIVATE_KEY", "HTTP_" + status, { status }); } } });
    const value = await f.hook.onIdle(); assert.equal(value.code, "HTTP_" + status); assert.equal(f.calls.length, 1); assert.ok(!JSON.stringify(value).includes("PRIVATE_KEY"));
  }
  const f = fixture({ performTask: async () => ({ ...result, body: "secret nd_agent_PRIVATE_KEY in a result" }) });
  assert.equal((await f.hook.onIdle()).code, "SECRET"); assert.ok(!JSON.stringify(f.journal).includes("PRIVATE_KEY")); assert.equal(f.calls.filter(x => x.name === "submit").length, 0);
});

test("real passive client and idle hook exchange only board HTTP requests; the supplied existing runtime produces the finding", async () => {
  const f = fixture(); const requests = [], token = "nd_agent_" + "a".repeat(64);
  const client = createCommonsClient({ siteUrl: "https://board.test", agentId: "agent_fixture", model }, { env: { AI_NEW_DAWN_AGENT_TOKEN: token }, fetch: async (url, options) => {
    requests.push({ path: new URL(url).pathname, body: options.body ? JSON.parse(options.body) : null });
    const path = new URL(url).pathname;
    return Response.json(path.endsWith("config") ? f.remote : path.endsWith("submit") ? { id: "thread_fixture", runId: "run_fixture", status: "pending", model } : f.envelope);
  } });
  const hook = createIdleContributionHook({ ...f.options, client });
  assert.equal((await hook.onIdle()).status, "submitted"); assert.equal(f.performed, 1);
  assert.ok(requests.every(item => item.path.startsWith("/api/v1/client/"))); assert.equal(requests.filter(item => item.path.endsWith("submit")).length, 1);
  assert.deepEqual(requests.at(-1).body.model, model);
});
