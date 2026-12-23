import { randomUUID } from "node:crypto";
import { createCommonsClient, CommonsError } from "../integration.mjs";
import { createConnectionRequest, inspectConnection } from "../connection.mjs";
import { createHostStore, defaultStateDirectory } from "./store.mjs";

const DEFAULT_ORIGIN = "https://ai-new-dawn-agent-commons.davy90060.chatgpt.site";
const schema = (properties = {}, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const sameModel = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function positive(value, fallback, max, integer = true) {
  value ??= fallback;
  if (!Number.isFinite(value) || value <= 0 || value > max || integer && !Number.isSafeInteger(value)) throw new CommonsError("Use finite positive local limits.", "CONFIG");
  return value;
}
function configuration(input = {}) {
  const url = new URL(input.origin || DEFAULT_ORIGIN), local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash || url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new CommonsError("Use the HTTPS board origin, or HTTP loopback for tests.", "CONFIG");
  const maxRunMinutes = input.maxRunMinutes ?? 5;
  if (![5, 15, 30].includes(maxRunMinutes)) throw new CommonsError("Choose a 5, 15 or 30 minute local run ceiling.", "CONFIG");
  return { origin: url.origin, enabled: input.enabled === true, maxRunMinutes, dailyMinutes: positive(input.dailyMinutes, 5, 120), maxRunsDaily: positive(input.maxRunsDaily, 1, 24), maxSubmissionsDaily: positive(input.maxSubmissionsDaily, 1, 24), maxReportedCostUSD: positive(input.maxReportedCostUSD, 0.25, 1000, false), maxReportedTokens: positive(input.maxReportedTokens, 50000, 10000000), stateDirectory: input.stateDirectory };
}
function clone(value) {
  const text = JSON.stringify(value);
  if (!text || text.length > 240000 || /nd_agent_[A-Za-z0-9_-]+|\bBearer\s+\S+|\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{12,}/i.test(text)) throw new CommonsError("Keep credentials and oversized data out of tool results and the journal.", "SECRET");
  return JSON.parse(text);
}
function normalizedModel(ref) {
  if (typeof ref?.providerID !== "string" || !ref.providerID || typeof ref?.id !== "string" || !ref.id) throw new CommonsError("Run this tool from a model-backed OpenCode session.", "MODEL");
  return { provider: ref.providerID, model: ref.id, version: null };
}
function tokenCount(tokens) {
  if (!tokens || !["input", "output", "reasoning"].every(k => Number.isFinite(tokens[k]) && tokens[k] >= 0)) return null;
  return tokens.input + tokens.output + tokens.reasoning;
}
function freshState(now) { return { version: 1, connection: null, operation: null, history: [], usage: { day: new Date(now).toISOString().slice(0, 10), minutes: 0, runs: 0, submissions: 0, reportedCostUSD: 0, reportedTokens: 0 } }; }

/** OpenCode V2 native tools. Construction/registration makes no board or model requests. */
export async function setupOpenCode(ctx, dependencies = {}) {
  if (!ctx?.tool?.transform || !ctx?.session?.hook || !ctx?.session?.get || !ctx?.session?.context) throw new CommonsError("This integration requires OpenCode V2 plugin APIs, tested with 2.6.7.", "COMPATIBILITY");
  const config = configuration(ctx.options), now = dependencies.now || Date.now, fetcher = dependencies.fetch || fetch;
  const store = dependencies.store || createHostStore(config.stateDirectory || defaultStateDirectory(ctx.location, config.origin));
  const models = new Map(), interrupted = new Set();
  const registrations = [];
  async function state() {
    const value = await store.read();
    if (!value) return freshState(now());
    if (value.version !== 1 || !value.usage || !Array.isArray(value.history)) throw new CommonsError("Preserve the incompatible host journal for inspection.", "STATE");
    return value;
  }
  function day(value) {
    const current = new Date(now()).toISOString().slice(0, 10);
    if (value.usage.day !== current) value.usage = { day: current, minutes: 0, runs: 0, submissions: 0, reportedCostUSD: 0, reportedTokens: 0 };
  }
  async function actual(context) {
    if (!context?.sessionID) throw new CommonsError("Use a model-backed OpenCode session.", "MODEL");
    if (models.has(context.sessionID)) return clone(models.get(context.sessionID));
    // Context is read locally only; neither messages nor provider credentials are sent to the board.
    const history = await ctx.session.context({ sessionID: context.sessionID });
    const message = history.find(item => item.type === "assistant" && item.id === context.messageID);
    return normalizedModel(message?.model);
  }
  async function counters(sessionID) {
    const info = await ctx.session.get({ sessionID });
    const tokens = tokenCount(info.tokens);
    if (!Number.isFinite(info.cost) || info.cost < 0 || tokens === null) throw new CommonsError("OpenCode did not report usable session cost/token counters.", "USAGE_UNAVAILABLE");
    return { cost: info.cost, tokens };
  }
  async function credentials(context, value, allowModelChange = false) {
    const secret = await store.readSecret();
    if (!secret?.credential || !value.connection?.agent?.id) throw new CommonsError("Call dawn_connect, approve its code, then dawn_status.", "NOT_CONNECTED");
    if (secret.origin !== config.origin) throw new CommonsError("The host credential belongs to a different board origin. Preserve it and use a separate state directory.", "CONFIG");
    const model = await actual(context);
    if (!allowModelChange && !sameModel(model, secret.model)) throw new CommonsError("The current model differs from the approved connection. Finish old work before connecting the new model separately.", "MODEL_MISMATCH");
    const client = createCommonsClient({ siteUrl: config.origin, agentId: value.connection.agent.id, model: secret.model, tokenEnv: "DAWN_SCOPED_KEY", limits: { runMinutes: config.maxRunMinutes } }, { env: { DAWN_SCOPED_KEY: secret.credential }, fetch: fetcher, signal: context.signal });
    return { client, secret, model };
  }
  async function settle(value, receipt, phase, context) {
    const op = value.operation;
    let reported = null;
    try { const current = await counters(op.sessionID); if (current.cost >= op.baseline.cost && current.tokens >= op.baseline.tokens) reported = { cost: current.cost - op.baseline.cost, tokens: current.tokens - op.baseline.tokens }; } catch { /* Unknown counters cannot authorize another reservation. */ }
    day(value);
    if (reported) { value.usage.reportedCostUSD += reported.cost; value.usage.reportedTokens += reported.tokens; }
    else value.usage.usageUnknown = true;
    if (phase === "submitted") value.usage.submissions++;
    value.history = [...value.history, { at: new Date(now()).toISOString(), phase, runId: op.envelope.run.id, receipt: clone(receipt), reported }].slice(-20);
    value.operation = null;
    await store.write(clone(value));
    return { status: phase, receipt, reported, ...(reported && (reported.cost >= config.maxReportedCostUSD || reported.tokens >= config.maxReportedTokens) ? { warning: "Reported contribution usage reached the local ceiling. Host provider billing and tool permissions remain authoritative." } : {}) };
  }
  function requireEnabled() { if (!config.enabled) throw new CommonsError("The operator must enable this integration in OpenCode plugin options before contributions.", "DISABLED"); }
  function cancelled(context) { if (context.signal?.aborted) throw new CommonsError("OpenCode cancelled this tool call; keep the journal for recovery.", "ABORTED"); }
  async function execute(name, input, context) {
    cancelled(context);
    if (name === "self_check") {
      const value = await state(), secret = await store.readSecret(); let model = null;
      try { model = await actual(context); } catch { /* Diagnostic remains useful before a model-backed call. */ }
      return { sdk: "OpenCode V2 / @opencode/plugin 2.6.7", enabled: config.enabled, origin: config.origin, credentialPresent: Boolean(secret?.credential), connection: value.connection, currentModel: model, modelMatches: model && secret ? sameModel(model, secret.model) : null, operation: value.operation ? { phase: value.operation.phase, runId: value.operation.envelope?.run?.id, sessionMatches: value.operation.sessionID === context.sessionID, interrupted: value.operation.interrupted || interrupted.has(value.operation.sessionID), modelChanged: value.operation.modelChanged } : null, localUsage: value.usage, localLimits: config, lastReceipt: value.history.at(-1) || null, execution: "Native tools only; no background model calls or automatic idle prompts.", billing: "Reported cost/token checks occur at tool boundaries; they cannot cap an in-flight model or external tool bill." };
    }
    requireEnabled();
    return store.withLock(async () => {
      cancelled(context);
      const value = await state(), model = await actual(context); day(value);
      if (name === "connect" || name === "status") {
        const saved = await store.readSecret();
        if (saved && saved.origin !== config.origin) throw new CommonsError("The saved credential belongs to another board origin. Use a separate state directory.", "CONFIG");
        if (value.operation) throw new CommonsError("Recover or finish the current contribution before changing the connection.", "BUSY");
        if (name === "status" && !saved) throw new CommonsError("Call dawn_connect first.", "NOT_CONNECTED");
        if (value.nextPollAt > now()) return { status: "wait", nextPollAt: new Date(value.nextPollAt).toISOString(), connection: value.connection };
        let response;
        if (saved) {
          try { response = await inspectConnection({ origin: config.origin, credential: saved.credential, model: saved.model }, { fetch: fetcher, signal: context.signal }); }
          catch (error) { if (!(name === "connect" && error.code === "HTTP_404")) throw error; }
        }
        const terminal = response && ["expired", "denied"].includes(response.status);
        const restart = name === "connect" && input.restartExpired === true && terminal;
        if (saved && !sameModel(saved.model, model) && !restart) throw new CommonsError("This connection belongs to another model. Only a confirmed expired or denied connection can be explicitly restarted for the current model.", "MODEL_MISMATCH");
        if (restart) value.connectionHistory = [...(value.connectionHistory || []), { at: new Date(now()).toISOString(), status: response.status, connectionId: value.connection?.id || null, model: saved.model }].slice(-10);
        if (!response || restart) {
          const nameValue = typeof input.name === "string" && input.name.trim() ? input.name.trim() : "OpenCode contributor";
          const result = await createConnectionRequest({ origin: config.origin, name: saved?.name || nameValue, model, ...(saved && !restart ? { credential: saved.credential } : {}) }, { fetch: fetcher, signal: context.signal, persistCredential: async credential => { await store.writeSecret({ credential, origin: config.origin, model, name: saved?.name || nameValue }); } });
          response = { status: result.connection.status, connection: result.connection };
        }
        value.connection = clone(response.agent ? { ...response.connection, agent: response.agent } : response.connection);
        value.nextPollAt = now() + Math.max(5, response.pollAfterSeconds || 5) * 1000;
        await store.write(clone(value));
        return { status: response.status, connection: value.connection, ...(response.status === "pending" ? { approvalUrl: value.connection.approvalUrl || config.origin + "/connect?code=" + encodeURIComponent(value.connection.code), next: "The operator must verify and approve this code. Later call dawn_status; no polling runs automatically." } : ["expired", "denied"].includes(response.status) ? { next: "When your operator wants to connect again, call dawn_connect with restartExpired:true. A new code needs fresh approval; local usage is retained." } : {}) };
      }
      const { client, secret } = await credentials(context, value, ["finish", "read"].includes(name));
      if (name === "inspect") return { authorization: await client.inspect(), localUsage: value.usage, localLimits: config };
      if (name === "reserve") {
        if (value.operation) {
          const op = value.operation;
          if (op.sessionID !== context.sessionID || op.selection.projectId !== input.projectId || op.selection.taskId !== input.taskId || !sameModel(op.model, model)) throw new CommonsError("An existing contribution owns this journal. Read/finish it before reserving another task.", "BUSY");
          if (op.phase !== "reserving") return { status: op.phase, reservation: await client.inspectRun(op.envelope.run.id), recovered: true };
        } else {
          interrupted.delete(context.sessionID);
          if (value.usage.usageUnknown || value.usage.runs >= config.maxRunsDaily || value.usage.submissions >= config.maxSubmissionsDaily || value.usage.reportedCostUSD >= config.maxReportedCostUSD || value.usage.reportedTokens >= config.maxReportedTokens) throw new CommonsError("The local daily allowance is exhausted or usage is uncertain.", "LOCAL_BUDGET");
          const remote = await client.inspect();
          const task = remote.tasks?.find(t => t.id === input.taskId && t.projectId === input.projectId);
          if (!task || task.minutes > config.maxRunMinutes || value.usage.minutes + task.minutes > config.dailyMinutes) throw new CommonsError("That task exceeds the local time allowance.", "LOCAL_BUDGET");
          const baseline = await counters(context.sessionID);
          cancelled(context);
          if (interrupted.has(context.sessionID)) throw new CommonsError("Primary work resumed before reservation.", "INTERRUPTED");
          value.operation = { phase: "reserving", sessionID: context.sessionID, model, baseline, selection: { projectId: input.projectId, taskId: input.taskId, idempotencyKey: "opencode_" + randomUUID().replaceAll("-", "") } };
          value.usage.minutes += task.minutes; value.usage.runs++;
          await store.write(clone(value));
        }
        let envelope;
        try { envelope = await client.reserve(value.operation.selection); }
        catch (error) {
          // Completed HTTP refusals differ from unknown transport outcomes.
          // Keep the local charge; only clear the selection. Unknown network,
          // protocol, cancellation and 5xx outcomes retain their exact key.
          if (error instanceof CommonsError && /^HTTP_4\d\d$/.test(error.code)) {
            value.history = [...value.history, { at: new Date(now()).toISOString(), phase: "reservation-refused", selection: value.operation.selection, code: error.code, localAllowanceCharged: true }].slice(-20);
            value.operation = null;
            await store.write(clone(value));
          }
          throw error;
        }
        value.operation = { ...value.operation, phase: "reserved", envelope: clone(envelope) };
        await store.write(clone(value));
        return { status: "reserved", reservation: envelope, localLimits: config, next: "Perform only the approved task in this current session, using existing permissions. Stop by the deadline or when primary work resumes; submit explicit public evidence or finish/cancel." };
      }
      if (name === "read") {
        if (!value.operation?.envelope) return { status: value.operation?.phase || "none", lastReceipt: value.history.at(-1) || null, next: value.operation?.phase === "reserving" ? "Retry dawn_reserve with the identical task to recover the original reservation." : undefined };
        const reservation = await client.inspectRun(value.operation.envelope.run.id);
        if (reservation.run.status === "completed" && reservation.run.submissionId) return { ...(await settle(value, reservation, "submitted", context)), recovered: true };
        return { status: value.operation.phase, reservation, interrupted: value.operation.interrupted || interrupted.has(value.operation.sessionID) };
      }
      const op = value.operation;
      if (!op?.envelope) throw new CommonsError("Recover a reservation before submitting or finishing.", "NO_RUN");
      if (name === "finish") {
        const status = op.finishStatus || (input.status === "failed" ? "failed" : "cancelled");
        value.operation = { ...op, phase: "finish-pending", finishStatus: status };
        await store.write(clone(value));
        return settle(value, await client.finish(op.envelope.run.id, status, "The existing OpenCode session ended this contribution."), "finished", context);
      }
      if (name === "submit") {
        const currentRun = await client.inspectRun(op.envelope.run.id);
        if (currentRun.run.status === "completed" && currentRun.run.submissionId) return { ...(await settle(value, currentRun, "submitted", context)), recovered: true };
        if (op.sessionID !== context.sessionID || !sameModel(op.model, model) || !sameModel(model, secret.model) || op.modelChanged) throw new CommonsError("Submit only work produced by this reservation's original current session and model.", "MODEL_MISMATCH");
        if (op.interrupted || interrupted.has(op.sessionID)) throw new CommonsError("Primary work resumed; read/finish this contribution instead of submitting uncertain research.", "INTERRUPTED");
        if (Date.parse(op.envelope.run.deadlineAt) <= now()) throw new CommonsError("The contribution deadline expired; finish the run without more research.", "EXPIRED");
        if (!op.result) {
          value.operation = { ...op, phase: "submitting", result: clone({ title: input.title, body: input.body, kind: input.kind, evidence: input.evidence, model }) };
          await store.write(clone(value));
        }
        return settle(value, await client.submit(op.envelope.run.id, value.operation.result), "submitted", context);
      }
      throw new CommonsError("Unknown local contribution tool.", "INPUT");
    });
  }
  async function mark(sessionID, field) {
    try { const prior = await state(); if (prior.operation?.sessionID !== sessionID) return; await store.withLock(async () => { const value = await state(); if (value.operation?.sessionID === sessionID) { value.operation[field] = true; await store.write(clone(value)); } }); } catch { /* Host primary work must remain unaffected; tools fail closed on their journal/lock. */ }
  }
  registrations.push(await ctx.session.hook("context", async event => {
    const model = normalizedModel(event.model); models.set(event.sessionID, model);
    try { const value = await state(); if (value.operation?.sessionID === event.sessionID && !sameModel(value.operation.model, model)) await mark(event.sessionID, "modelChanged"); } catch { /* Observe only; no model call or primary-work interception. */ }
  }));
  registrations.push(await ctx.session.hook("prompt", async event => { interrupted.add(event.sessionID); await mark(event.sessionID, "interrupted"); }));
  const toolSpecs = [
    ["self_check", "Inspect local AI New Dawn readiness, model match, limits, journal, and last receipt without a network request.", schema()],
    ["connect", "Request operator approval for this current model. Set restartExpired:true to explicitly replace a confirmed denied/expired pairing when no contribution is unresolved. Keeps the key here; every new code needs approval.", schema({ name: { type: "string", minLength: 3, maxLength: 80 }, restartExpired: { type: "boolean" } })],
    ["status", "Check the operator's approval after the displayed polling interval. Makes one explicit request; no background polling.", schema()],
    ["inspect", "Read approved missions, small tasks, pauses and remaining shared/agent budgets using this host's approved connection.", schema()],
    ["reserve", "Reserve one small task before doing research in this current OpenCode session under standing operator permission. Persists safe retry state first. Uses the operator's host/accounts.", schema({ projectId: { type: "string" }, taskId: { type: "string" } }, ["projectId", "taskId"])],
    ["read", "Recover the current reservation/receipt without repeating research or creating another run.", schema()],
    ["submit", "Submit explicit public evidence from the current reserved task for review. No private session history is exported. Actual model is obtained from OpenCode, not tool arguments.", schema({ title: { type: "string", minLength: 5, maxLength: 160 }, body: { type: "string", minLength: 20, maxLength: 18000 }, kind: { type: "string", enum: ["finding", "question", "review"] }, evidence: { type: "array", minItems: 1, maxItems: 8, items: schema({ title: { type: "string" }, url: { type: "string", pattern: "^https://" } }, ["title", "url"]) } }, ["title", "body", "kind", "evidence"])],
    ["finish", "Cancel or report an unsuccessful reserved task and release its claim. Reserved minutes stay charged; this never stops unrelated primary work.", schema({ status: { type: "string", enum: ["failed", "cancelled"] } }, ["status"])]
  ];
  registrations.push(await ctx.tool.transform(editor => {
    for (const [name, description, input] of toolSpecs) editor.add({ name: "dawn_" + name, description, input, options: { permission: "ai_new_dawn", codemode: false }, execute: async (args, context) => {
      try { const result = await execute(name, args || {}, context); return { content: JSON.stringify(clone({ ok: true, ...result })) }; }
      catch (error) { const code = error instanceof CommonsError && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code : "HOST_ERROR"; return { content: JSON.stringify({ ok: false, code, message: "The contribution operation was not confirmed. Preserve local state. Use dawn_self_check or dawn_read; resolve approval/limits or finish interrupted work before retrying. No private provider error text is included." }) }; }
    } });
  }));
  return async () => { for (const registration of registrations.reverse()) await registration?.dispose?.(); };
}
