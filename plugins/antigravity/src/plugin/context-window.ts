export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
const FILL_FRACTION = 0.8;
const SUMMARY_RESERVE = 60_000;

export function isUsableWindow(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function parseStoredWindows(value: unknown): Map<string, number> {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return new Map();
    return new Map(Object.entries(value).filter((entry): entry is [string, number] => isUsableWindow(entry[1])));
  } catch {
    return new Map();
  }
}

// OpenCode compacts at the window minus max(15%, 16,000 tokens) and starts a background summary 60,000 tokens earlier.
export function fillLimit(window: number): number {
  return Math.max(0, Math.floor(window * FILL_FRACTION) - SUMMARY_RESERVE);
}

export function capWindow(offered: Iterable<number>, reported: number | undefined): number {
  let smallest: number | undefined;
  for (const window of offered) if (isUsableWindow(window)) smallest = Math.min(smallest ?? window, window);
  if (isUsableWindow(reported)) smallest = Math.min(smallest ?? reported, reported);
  return smallest ?? DEFAULT_CONTEXT_WINDOW;
}

export function reportedContextTokens(input: { used: number | undefined; output: number; thought: number; window: number }): number {
  // The floor marks a finished turn as measured, so only the turn's own output can exceed the limit.
  return Math.max(1, Math.min(input.used ?? 0, fillLimit(input.window) - input.output - input.thought));
}

export function createContextTracker() {
  const readings = new Map<string, number>();
  return {
    note: (sessionID: string, used: number) => { readings.set(sessionID, used); },
    last: (sessionID: string) => readings.get(sessionID),
    forget: (sessionID: string) => { readings.delete(sessionID); },
  };
}
