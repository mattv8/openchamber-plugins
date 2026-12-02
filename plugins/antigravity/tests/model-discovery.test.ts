import { describe, expect, test } from "bun:test";
import { LOG_PREFIX, UNKNOWN_FAILURE_MESSAGE, startModelDiscovery } from "../src/plugin/model-discovery.js";
import { AgentFailure, type AgentModel } from "../src/plugin/types.js";

const MODEL: AgentModel = { slug: "m", name: "Model" };

type Outcome = readonly AgentModel[] | Error;

function scriptedModels(outcomes: readonly Outcome[]) {
  let calls = 0;
  const listModels = async (): Promise<readonly AgentModel[]> => {
    const outcome = outcomes[calls] ?? [];
    calls += 1;
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  return { listModels, calls: () => calls };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function manualScheduler() {
  const timers: { readonly delayMs: number; readonly callback: () => void; live: boolean }[] = [];
  return {
    schedule: (callback: () => void, delayMs: number) => {
      const timer = { delayMs, callback, live: true };
      timers.push(timer);
      return { cancel: () => { timer.live = false; } };
    },
    delays: () => timers.map((timer) => timer.delayMs),
    pending: () => timers.filter((timer) => timer.live).length,
    fireNext: async () => {
      const timer = timers.find((candidate) => candidate.live);
      if (!timer) throw new Error("no live timer");
      timer.live = false;
      timer.callback();
      await flushMicrotasks();
    },
  };
}

describe("startModelDiscovery", () => {
  test("schedules the first attempt with the first delay without calling listModels", () => {
    const scheduler = manualScheduler();
    const models = scriptedModels([]);
    startModelDiscovery({ listModels: models.listModels, warn: () => undefined, schedule: scheduler.schedule });
    expect(scheduler.delays()).toEqual([0]);
    expect(models.calls()).toBe(0);
  });

  test("a successful first attempt stops discovery", async () => {
    const scheduler = manualScheduler();
    const models = scriptedModels([[MODEL]]);
    startModelDiscovery({ listModels: models.listModels, warn: () => undefined, schedule: scheduler.schedule });
    await scheduler.fireNext();
    expect(models.calls()).toBe(1);
    expect(scheduler.pending()).toBe(0);
  });

  test("an empty list schedules the second delay and a later success stops", async () => {
    const scheduler = manualScheduler();
    const warnings: string[] = [];
    const models = scriptedModels([[], [MODEL]]);
    startModelDiscovery({ listModels: models.listModels, warn: (message) => { warnings.push(message); }, schedule: scheduler.schedule });
    await scheduler.fireNext();
    expect(scheduler.delays()).toEqual([0, 5_000]);
    await scheduler.fireNext();
    expect(models.calls()).toBe(2);
    expect(scheduler.pending()).toBe(0);
    expect(warnings).toEqual([]);
  });

  test("stops after delaysMs.length attempts when every attempt fails", async () => {
    const scheduler = manualScheduler();
    const models = scriptedModels([new AgentFailure("other", "a"), new AgentFailure("other", "b"), new AgentFailure("other", "c")]);
    startModelDiscovery({ listModels: models.listModels, warn: () => undefined, delaysMs: [0, 1_000, 2_000], schedule: scheduler.schedule });
    await scheduler.fireNext();
    await scheduler.fireNext();
    await scheduler.fireNext();
    expect(models.calls()).toBe(3);
    expect(scheduler.delays()).toEqual([0, 1_000, 2_000]);
    expect(scheduler.pending()).toBe(0);
  });

  test("warns once per distinct AgentFailure reason with the failure message", async () => {
    const scheduler = manualScheduler();
    const warnings: string[] = [];
    const models = scriptedModels([
      new AgentFailure("exited", "Agent exited."),
      new AgentFailure("exited", "Agent exited again."),
      new AgentFailure("not-found", "Agent not found."),
      new AgentFailure("auth-required", "Sign in first."),
    ]);
    startModelDiscovery({ listModels: models.listModels, warn: (message) => { warnings.push(message); }, schedule: scheduler.schedule });
    for (let i = 0; i < 4; i += 1) await scheduler.fireNext();
    expect(warnings).toEqual([
      `${LOG_PREFIX}Agent exited.`,
      `${LOG_PREFIX}Agent not found.`,
      `${LOG_PREFIX}Sign in first.`,
    ]);
  });

  test("warns the fixed sentence once for unknown errors and never leaks their text", async () => {
    const scheduler = manualScheduler();
    const warnings: string[] = [];
    const models = scriptedModels([new Error("secret token leak"), new Error("another leak")]);
    startModelDiscovery({ listModels: models.listModels, warn: (message) => { warnings.push(message); }, schedule: scheduler.schedule });
    await scheduler.fireNext();
    await scheduler.fireNext();
    expect(warnings).toEqual([`${LOG_PREFIX}${UNKNOWN_FAILURE_MESSAGE}`]);
    expect(warnings.join("\n")).not.toContain("secret");
  });

  test("an other-reason failure logs the fixed sentence once and never the agent's text", async () => {
    const scheduler = manualScheduler();
    const warnings: string[] = [];
    const models = scriptedModels([
      new AgentFailure("other", "The agent failed while reading /Users/private/agent.log"),
      new AgentFailure("other", "The agent failed again at /Users/private/agent.log"),
    ]);
    startModelDiscovery({ listModels: models.listModels, warn: (message) => { warnings.push(message); }, schedule: scheduler.schedule });
    await scheduler.fireNext();
    await scheduler.fireNext();
    expect(warnings).toEqual([`${LOG_PREFIX}${UNKNOWN_FAILURE_MESSAGE}`]);
    expect(warnings.join("\n")).not.toContain("/Users/private");
  });

  test("stop before the first timer fires cancels it", async () => {
    const scheduler = manualScheduler();
    const models = scriptedModels([[MODEL]]);
    const warnings: string[] = [];
    const discovery = startModelDiscovery({ listModels: models.listModels, warn: (message) => { warnings.push(message); }, schedule: scheduler.schedule });
    discovery.stop();
    expect(scheduler.pending()).toBe(0);
    await expect(scheduler.fireNext()).rejects.toThrow("no live timer");
    expect(models.calls()).toBe(0);
    expect(warnings).toEqual([]);
  });

  test("stop while an attempt is in flight suppresses its warning and any further schedule", async () => {
    const scheduler = manualScheduler();
    const warnings: string[] = [];
    let rejectAttempt: (error: unknown) => void = () => undefined;
    const listModels = () => new Promise<readonly AgentModel[]>((_resolve, reject) => {
      rejectAttempt = reject;
    });
    const discovery = startModelDiscovery({ listModels, warn: (message) => { warnings.push(message); }, schedule: scheduler.schedule });
    const inFlight = scheduler.fireNext();
    discovery.stop();
    rejectAttempt(new AgentFailure("other", "late failure"));
    await inFlight;
    expect(warnings).toEqual([]);
    expect(scheduler.pending()).toBe(0);
  });

  test("calling stop twice is harmless", () => {
    const scheduler = manualScheduler();
    const discovery = startModelDiscovery({ listModels: scriptedModels([]).listModels, warn: () => undefined, schedule: scheduler.schedule });
    discovery.stop();
    expect(() => discovery.stop()).not.toThrow();
    expect(scheduler.pending()).toBe(0);
  });

  test("the default scheduler returns a handle whose timer never runs once cancelled", async () => {
    const models = scriptedModels([[MODEL]]);
    const discovery = startModelDiscovery({ listModels: models.listModels, warn: () => undefined, delaysMs: [0] });
    discovery.stop();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(models.calls()).toBe(0);
  });
});
