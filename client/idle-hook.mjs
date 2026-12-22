import { randomUUID } from "node:crypto";
import { CommonsError } from "./integration.mjs";

const terminal = new Set(["submitted", "finished"]);
function normalizedModel(value) {
  if (!value || typeof value.provider !== "string" || typeof value.model !== "string") throw new CommonsError("Declare the existing runtime's actual model.", "MODEL");
  return { provider: value.provider.trim(), model: value.model.trim(), version: value.version || null };
}
function sameModel(a, b) { return JSON.stringify(normalizedModel(a)) === JSON.stringify(normalizedModel(b)); }
function copy(value) {
  let serialized;
  try { serialized = JSON.stringify(value); } catch { throw new CommonsError("The host journal must contain JSON data only.", "STATE"); }
  if (serialized === undefined || serialized.length > 262144) throw new CommonsError("The host journal is invalid or exceeds 256 KiB.", "STATE");
  if (/nd_agent_[A-Za-z0-9_-]+|\bBearer\s+\S+|\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{12,}/.test(serialized)) throw new CommonsError("Secrets must not enter the contribution journal or result.", "SECRET");
  return JSON.parse(serialized);
}
function active(envelope, at, model) {
  const run = envelope?.run;
  if (!run?.id || !sameModel(run.model, model) || !Number.isFinite(Date.parse(run.deadlineAt)) || ![5, 15, 30].includes(run.reservedMinutes) || envelope.task?.minutes !== run.reservedMinutes || envelope.task?.id !== run.taskId || envelope.task?.projectId !== run.projectId) throw new CommonsError("The run receipt, task window or model is invalid.", "PROTOCOL");
  return run.status === "active" && Date.parse(run.deadlineAt) > at;
}
function closed(state, recovered = false) { return { status: state.phase, idempotencyKey: state.selection.idempotencyKey, receipt: copy(state.receipt), recovered, ...(state.requiresHostStop ? { requiresHostStop: true } : {}) }; }
function allowed(value, minutes = 0) { return value?.authorized === true && value.idle === true && value.spendingAllowed !== false && Number.isFinite(value.availableMinutes) && value.availableMinutes > 0 && value.availableMinutes >= minutes; }

/**
 * One optional opportunity inside an existing runtime. Construction is inert.
 * The host supplies durable atomic storage, a cross-process lock, authorization,
 * its current model/tools, and enforcement of its own compute/spending limits.
 */
export function createIdleContributionHook(options) {
  const { client, store, withLock, authorize, performTask, selectTask } = options || {};
  if (!client || ["inspect", "reserve", "inspectRun", "submit", "finish"].some(key => typeof client[key] !== "function") || !store || typeof store.load !== "function" || typeof store.save !== "function" || typeof withLock !== "function" || typeof authorize !== "function" || typeof performTask !== "function") throw new CommonsError("Supply a client, durable load/save journal, exclusive host lock, authorize callback, and existing-runtime performTask callback.", "CONFIG");
  const model = normalizedModel(options.model), maxRunMinutes = options.maxRunMinutes ?? 5, now = options.now ?? Date.now;
  if (![5, 15, 30].includes(maxRunMinutes) || typeof now !== "function") throw new CommonsError("Choose a finite 5, 15 or 30 minute local limit.", "CONFIG");
  let running = false, unsettledTask = null;
  const persist = async state => { await store.save(copy(state)); return state; };
  async function permission(phase, state) {
    return authorize({ phase, model: copy(model), ...(state?.envelope ? { task: copy(state.envelope.task), run: copy(state.envelope.run) } : {}) });
  }
  async function finish(state, status, reason, requiresHostStop = Boolean(state.requiresHostStop)) {
    state = await persist({ ...state, phase: "finish-pending", finishStatus: status, finishReason: reason, requiresHostStop });
    const receipt = await client.finish(state.envelope.run.id, status, reason);
    state = await persist({ ...state, phase: "finished", receipt });
    return closed(state);
  }
  async function submit(state, signal) {
    if (!allowed(await permission("submit", state)) || signal?.aborted) return { status: "skipped", reason: "permission-or-capacity", idempotencyKey: state.selection.idempotencyKey };
    const envelope = await client.inspectRun(state.envelope.run.id);
    if (envelope.run.status === "completed" && envelope.run.submissionId) {
      if (!sameModel(envelope.run.model, model)) throw new CommonsError("The recovered model differs from the runtime.", "MODEL_MISMATCH");
      return closed(await persist({ ...state, phase: "submitted", receipt: envelope }), true);
    }
    if (!active(envelope, now(), model)) return finish(state, "cancelled", "The authorized contribution deadline ended before submission.");
    state = await persist({ ...state, phase: "submitting", envelope });
    if (signal?.aborted || !active(envelope, now(), model)) return { status: "skipped", reason: "cancelled-or-expired", idempotencyKey: state.selection.idempotencyKey };
    const receipt = await client.submit(envelope.run.id, copy(state.result));
    return closed(await persist({ ...state, phase: "submitted", receipt }));
  }
  async function execute(state, permit, signal) {
    const envelope = await client.inspectRun(state.envelope.run.id);
    if (!active(envelope, now(), model)) return finish(state, "cancelled", "The recovered run is no longer available for work.");
    permit = await permission("work", { ...state, envelope });
    if (signal?.aborted) return finish(state, "cancelled", "The host resumed its primary work before this task began.");
    if (!allowed(permit, envelope.run.reservedMinutes) || envelope.run.reservedMinutes > maxRunMinutes) return finish(state, "cancelled", "The existing host has no approved capacity for this reserved task.");
    state = await persist({ ...state, phase: "working", envelope });
    const controller = new AbortController(), abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) controller.abort();
    const duration = Math.max(0, Math.min(Date.parse(envelope.run.deadlineAt) - now(), permit.availableMinutes * 60000, maxRunMinutes * 60000));
    const timer = setTimeout(abort, duration);
    let abortListener;
    const interrupted = new Promise(resolve => { abortListener = () => resolve({ interrupted: true }); controller.signal.addEventListener("abort", abortListener, { once: true }); });
    if (controller.signal.aborted) abortListener();
    try {
      if (controller.signal.aborted) return finish(state, "cancelled", "The host cancelled this contribution opportunity.");
      const work = Promise.resolve().then(() => {
        if (controller.signal.aborted || now() >= Date.parse(envelope.run.deadlineAt)) { controller.abort(); throw new CommonsError("The task deadline ended before work began.", "ABORTED"); }
        return performTask({ ...copy(envelope), signal: controller.signal, deadlineAt: envelope.run.deadlineAt, model: copy(model) });
      });
      unsettledTask = work;
      work.then(() => { if (unsettledTask === work) unsettledTask = null; }, () => { if (unsettledTask === work) unsettledTask = null; });
      const outcome = await Promise.race([work.then(result => ({ result }), () => ({ failed: true })), interrupted]);
      if (outcome.interrupted || controller.signal.aborted || now() >= Date.parse(envelope.run.deadlineAt)) {
        const result = await finish(state, "cancelled", "The host cancelled the task or its contribution deadline elapsed.", true);
        return { ...result, interrupted: true, hostMustStopWork: unsettledTask !== null };
      }
      if (outcome.failed) return finish(state, "failed", "The existing runtime reported an unsuccessful contribution.");
      const result = copy(outcome.result);
      if (!sameModel(result.model, model)) return finish(state, "failed", "The completed result did not match the approved model.");
      state = await persist({ ...state, phase: "result-ready", result });
      return submit(state, signal);
    } finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); controller.signal.removeEventListener("abort", abortListener); }
  }
  async function opportunity(signal) {
    let state = await store.load();
    if (state !== null && state !== undefined) {
      state = copy(state);
      if (state.version !== 1 || !["reserving", "reserved", "working", "result-ready", "submitting", "finish-pending", "submitted", "finished"].includes(state.phase) || !state.selection?.idempotencyKey) throw new CommonsError("The durable contribution journal is invalid. Preserve it for inspection.", "STATE");
      if (terminal.has(state.phase)) return closed(state, true);
    }
    if (signal?.aborted) return { status: "skipped", reason: "cancelled" };
    const permit = await permission(state ? "resume" : "start", state);
    if (!allowed(permit)) return { status: "skipped", reason: "permission-or-capacity" };
    if (state?.phase === "working") return finish(state, "failed", "Earlier work may have run before interruption; it must not be executed again.", true);
    if (state?.phase === "finish-pending") return finish(state, state.finishStatus, state.finishReason);
    if (state && ["result-ready", "submitting"].includes(state.phase)) return submit(state, signal);
    if (!state) {
      const remote = await client.inspect(), agent = remote.agent;
      if (!agent || !sameModel(agent.model, model)) throw new CommonsError("The enrolled model differs from the existing runtime.", "MODEL_MISMATCH");
      if (agent.paused || agent.revokedAt || !Number.isFinite(Date.parse(agent.expiresAt)) || Date.parse(agent.expiresAt) <= now() || remote.operator?.paused || remote.globalPaused) return { status: "skipped", reason: "paused-or-expired" };
      if (remote.nextRunAt && Date.parse(remote.nextRunAt) > now()) return { status: "skipped", reason: "interval" };
      const candidates = (remote.tasks || []).filter(task => [5, 15, 30].includes(task.minutes) && task.minutes <= maxRunMinutes && task.minutes <= agent.plan?.runMinutes && task.minutes <= permit.availableMinutes && agent.projectIds?.includes(task.projectId) && !(task.claim?.expiresAt && Date.parse(task.claim.expiresAt) > now()));
      const eligible = candidates.filter(task => [[remote.operator, remote.usage], [agent.plan, remote.agentUsage]].every(([limit, used]) => limit && used && Number.isFinite(used.reservedMinutes) && Number.isFinite(used.runs) && Number.isFinite(used.submissions) && used.reservedMinutes + task.minutes <= limit.dailyMinutes && used.runs < limit.maxRunsDaily && used.submissions < limit.maxSubmissionsDaily));
      if (!eligible.length) return { status: "skipped", reason: "no-task-or-budget" };
      const task = selectTask ? await selectTask(copy(eligible)) : eligible[0];
      const selected = eligible.find(item => item.id === task?.id && item.projectId === task?.projectId);
      if (!selected) return { status: "skipped", reason: "no-task-selected" };
      state = await persist({ version: 1, phase: "reserving", selection: { projectId: selected.projectId, taskId: selected.id, idempotencyKey: "idle_" + randomUUID().replaceAll("-", "") } });
    }
    if (state.phase === "reserving") {
      const envelope = await client.reserve(copy(state.selection));
      if (!active(envelope, now(), model)) return closed(await persist({ ...state, phase: "finished", receipt: envelope }), true);
      state = await persist({ ...state, phase: "reserved", envelope });
    }
    return execute(state, permit, signal);
  }
  async function onIdle({ signal } = {}) {
    if (running || unsettledTask) return { status: "skipped", reason: "busy" };
    running = true;
    try {
      return await withLock(async () => {
        try { return await opportunity(signal); }
        catch (error) {
          // Caller diagnostics and provider errors may contain credentials. Keep
          // the persisted journal untouched and expose only a bounded category.
          const code = error instanceof CommonsError && /^(?:HTTP_\d{3}|NETWORK|ABORTED|SECRET|STATE|MODEL(?:_MISMATCH)?|PROTOCOL|IDENTITY|SCOPE|TASK|BUDGET|INPUT)$/.test(error.code) ? error.code : "HOST_ERROR";
          return { status: "deferred", code, reason: "Preserve the host journal; retry this opportunity without repeating uncertain work." };
        }
      });
    } catch { return { status: "deferred", code: "HOST_LOCK", reason: "The existing host could not acquire its contribution lock." }; }
    finally { running = false; }
  }
  async function acknowledge(idempotencyKey, { workStopped = false } = {}) {
    if (running || unsettledTask) throw new CommonsError("Existing contribution work has not settled.", "BUSY");
    return withLock(async () => {
      const state = await store.load();
      if (!state || !terminal.has(state.phase) || state.selection?.idempotencyKey !== idempotencyKey) throw new CommonsError("Acknowledge only the matching archived terminal receipt.", "STATE");
      if (state.requiresHostStop && workStopped !== true) throw new CommonsError("The existing host must explicitly confirm earlier work and tools have stopped before this journal can be cleared.", "HOST_WORK_ACTIVE");
      await store.save(null);
    });
  }
  return Object.freeze({ onIdle, acknowledge });
}
