import { AgentFailure, type AgentFailureReason, type AgentModel } from "./types.js";

export const DISCOVERY_DELAYS_MS: readonly number[] = [0, 5_000, 30_000, 120_000, 300_000];
export const LOG_PREFIX = "[openchamber-antigravity] ";
export const UNKNOWN_FAILURE_MESSAGE = "Could not list Antigravity models.";

export interface ScheduledTask { cancel(): void }
export interface ModelDiscoveryOptions {
  /** Resolves with the agent's model list; an empty list counts as "not yet". */
  readonly listModels: () => Promise<readonly AgentModel[]>;
  readonly warn: (message: string) => void;
  readonly delaysMs?: readonly number[];
  readonly schedule?: (callback: () => void, delayMs: number) => ScheduledTask;
}
export interface ModelDiscovery { stop(): void }

function scheduleWithTimer(callback: () => void, delayMs: number): ScheduledTask {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
}

export function startModelDiscovery(options: ModelDiscoveryOptions): ModelDiscovery {
  const delays = options.delaysMs ?? DISCOVERY_DELAYS_MS;
  const schedule = options.schedule ?? scheduleWithTimer;
  const seenReasons = new Set<AgentFailureReason>();
  let unknownWarned = false;
  let stopped = false;
  let pending: ScheduledTask | undefined;

  const warnFailure = (error: unknown): void => {
    // An "other" failure carries the agent's own error text, which can name a private path, so it gets the fixed sentence.
    if (error instanceof AgentFailure && error.reason !== "other") {
      if (seenReasons.has(error.reason)) return;
      seenReasons.add(error.reason);
      options.warn(LOG_PREFIX + error.message);
      return;
    }
    if (unknownWarned) return;
    unknownWarned = true;
    options.warn(LOG_PREFIX + UNKNOWN_FAILURE_MESSAGE);
  };

  const scheduleAttempt = (index: number): void => {
    const delay = delays[index];
    if (delay === undefined) return;
    pending = schedule(() => {
      pending = undefined;
      // A throwing `warn` must not become an unhandled rejection.
      runAttempt(index).catch(() => undefined);
    }, delay);
  };

  const runAttempt = async (index: number): Promise<void> => {
    try {
      const models = await options.listModels();
      if (stopped) return;
      if (models.length > 0) {
        stopped = true;
        return;
      }
    } catch (error: unknown) {
      if (stopped) return;
      warnFailure(error);
    }
    scheduleAttempt(index + 1);
  };

  scheduleAttempt(0);

  return {
    stop(): void {
      if (stopped) return;
      stopped = true;
      pending?.cancel();
      pending = undefined;
    },
  };
}
