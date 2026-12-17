import { subscribeTaskDrainChanges, subscribeTaskDrainExpiry } from "../task-admission.js";
import type { RunDispatchScope } from "../run-dispatch-notifications.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { registerDeadlineWork } from "../deadline-work.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import { createQueuedRunRedriveSchedule, type QueuedRunRedrivePlan, type UndispatchedQueuedRun } from "../queued-run-dispatch-liveness.js";
import { nextAutomaticRunWakeAt, takeDueAutomaticRunWakes } from "../recovery/automatic-run-brake.js";

export function registerRunDispatchWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  owner: {
    promoteDueScheduledRetries(): Promise<unknown>;
    nextScheduledRetryAt(): Promise<number | null>;
    resumeQueuedRunsAfterDrain(scope?: RunDispatchScope): Promise<unknown>;
    listUndispatchedQueuedRuns?(scope?: RunDispatchScope): Promise<UndispatchedQueuedRun[]>;
    nextHeldQueuedRunAt?(): Promise<{ nextAt: number | null; companyIds: string[] }>;
    schedulingSuppressed(): Promise<boolean>;
  },
  canRun: () => boolean,
) {
  let suppressed = false;
  const retries = registerDeadlineWork(coordinator, DELIVERY_QUEUES.scheduledRetryDispatch, {
    retryMs: 30_000,
    continuationMs: 1_000,
    notificationCoalesceMs: 1_000,
    canRun,
    run: async signal => {
      suppressed = await owner.schedulingSuppressed();
      if (!signal.aborted && !suppressed && canRun()) await owner.promoteDueScheduledRetries();
    },
    next: () => suppressed ? Promise.resolve(null) : owner.nextScheduledRetryAt(),
  });
  const scopes = new Set<string>(["*"]);
  const redrive = createQueuedRunRedriveSchedule();
  let dispatched: "all" | Set<string> = new Set();
  let heldWake: { at: number; companyIds: string[] } | null = null;
  let unsubscribeRefresh: (() => void) | undefined;
  const queue = registerDeadlineWork(coordinator, DELIVERY_QUEUES.queuedRunDispatch, {
    retryMs: 30_000,
    notificationCoalesceMs: 1_000,
    canRun,
    onSettled: hints => { for (const hint of hints ?? ["*"]) scopes.add(hint); },
    onStop: () => { unsubscribeRefresh?.(); unsubscribeRefresh = undefined; },
    run: async signal => {
      const dueWakes = takeDueAutomaticRunWakes();
      if (dueWakes.all) scopes.add("*");
      for (const companyId of dueWakes.companyIds) scopes.add(JSON.stringify({ companyId }));
      if (heldWake && Date.now() >= heldWake.at) {
        for (const companyId of heldWake.companyIds) scopes.add(JSON.stringify({ companyId }));
        heldWake = null;
      }
      const requested = scopes.has("*") ? ["*"] : [...scopes];
      if (requested[0] === "*") scopes.clear();
      else for (const hint of requested) scopes.delete(hint);
      for (let index = 0; index < requested.length; index++) {
        if (signal.aborted || !canRun()) {
          for (const hint of requested.slice(index)) scopes.add(hint);
          return;
        }
        try {
          const scope = requested[index] === "*" ? undefined : JSON.parse(requested[index]) as RunDispatchScope;
          await owner.resumeQueuedRunsAfterDrain(scope);
          if (!scope) dispatched = "all";
          else if (dispatched !== "all") dispatched.add(scope.companyId);
        } catch (error) {
          for (const hint of requested.slice(index)) scopes.add(hint);
          throw error;
        }
      }
    },
    next: async () => {
      if (!owner.listUndispatchedQueuedRuns && !owner.nextHeldQueuedRunAt) return null;
      if (await owner.schedulingSuppressed()) return null;
      let plan: QueuedRunRedrivePlan = { companyIds: [], nextAt: null };
      if (owner.listUndispatchedQueuedRuns) {
        const list = owner.listUndispatchedQueuedRuns;
        const refreshed = dispatched;
        dispatched = new Set();
        const keep = () => {
          if (refreshed === "all" || dispatched === "all") dispatched = "all";
          else for (const companyId of refreshed) dispatched.add(companyId);
        };
        try {
          const runs = refreshed === "all" ? await list()
            : (await Promise.all([...refreshed].map(companyId => list({ companyId })))).flat();
          plan = redrive.refresh(refreshed, runs);
        } catch (error) {
          keep();
          throw error;
        }
        for (const companyId of plan.companyIds) scopes.add(JSON.stringify({ companyId }));
      }
      const wakeAt = owner.listUndispatchedQueuedRuns ? nextAutomaticRunWakeAt() : null;
      const held = owner.nextHeldQueuedRunAt ? await owner.nextHeldQueuedRunAt() : null;
      heldWake = held && held.nextAt !== null && held.companyIds.length > 0
        ? { at: held.nextAt, companyIds: held.companyIds }
        : null;
      const candidates = [plan.nextAt, wakeAt, held?.nextAt ?? null].filter((at): at is number => at !== null);
      return candidates.length > 0 ? Math.min(...candidates) : null;
    },
  });
  const refresh = () => {
    if (canRun() && !queue.reconciliationSnapshot().reconciled) queue.wake();
  };
  const unsubscribe = [subscribeTaskDrainChanges(refresh), subscribeTaskDrainExpiry(refresh)];
  unsubscribeRefresh = () => { for (const stop of unsubscribe) stop(); };
  return {
    retries,
    ready: Promise.all([retries.ready, queue.ready]),
    wake() { scopes.add("*"); retries.wake(); queue.wake(); },
    async stop() { await Promise.all([retries.stop(), queue.stop()]); },
  };
}
