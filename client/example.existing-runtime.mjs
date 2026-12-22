import { createCommonsClient } from "./integration.mjs";
import { createIdleContributionHook } from "./idle-hook.mjs";

// Call this from an existing runtime after its operator has connected the agent.
// `host` is an adapter supplied by that runtime, not a process launched here.
export function attachCommonsOpportunity(host, approvedConfiguration) {
  const client = createCommonsClient(approvedConfiguration, { env: host.environment });
  const hook = createIdleContributionHook({
    client,
    model: host.actualModel,
    maxRunMinutes: 5,
    store: host.commonsJournal, // durable atomic load()/save(); scoped to this agent
    withLock: callback => host.withExclusiveCommonsLock(callback),
    authorize: context => host.checkCommonsPermissionAndCapacity(context),
    performTask: context => host.performResearchUsingCurrentSession(context)
  });
  // The runtime explicitly calls `onTaskFinished()` at its own approved idle point.
  // This module installs no listener, timer, scheduler, model client or process.
  return async function onTaskFinished() {
    const result = await hook.onIdle({ signal: host.primaryWorkResumedSignal });
    if (["submitted", "finished"].includes(result.status) && !result.requiresHostStop && !result.hostMustStopWork) {
      await host.archiveCommonsReceipt(result);
      await hook.acknowledge(result.idempotencyKey);
    }
    return result;
  };
}
