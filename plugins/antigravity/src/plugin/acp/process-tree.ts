import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

export const TERMINATION_GRACE_MS = 2_000;
export const STOP_FAILED_MESSAGE = "The Antigravity CLI process could not be stopped.";
const terminations = new WeakMap<ChildProcess, Promise<void>>();

export interface TerminationOptions {
  readonly graceMs?: number;
  /** Test seam: the platform picks the branch, as `process.platform` does by default. */
  readonly platform?: NodeJS.Platform;
  /** Test seam: runs the Windows kill command for a process id and settles when it has finished. */
  readonly taskkill?: (pid: number) => Promise<void>;
}

export function processSpawnOptions(): Pick<SpawnOptions, "detached"> {
  return { detached: process.platform !== "win32" };
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* The process has already exited. */ }
  }
}

function groupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

// Resolves true when the child exits within `ms`, and false when it is still running then.
function exitWithin(child: ChildProcess, ms: number): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const finish = (exited: boolean): void => {
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve(exited);
    };
    const onExit = (): void => { finish(true); };
    const timer = setTimeout(() => { finish(false); }, ms);
    child.on("exit", onExit);
  });
}

function runTaskkill(pid: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", shell: false });
    // Neither a spawn failure nor a non-zero exit is trusted: the child's own exit decides.
    killer.once("error", () => resolve());
    killer.once("close", () => resolve());
  });
}

async function terminateWindows(child: ChildProcess, pid: number, graceMs: number, taskkill: (pid: number) => Promise<void>): Promise<void> {
  await taskkill(pid);
  if (hasExited(child)) return;
  child.kill();
  if (!(await exitWithin(child, graceMs))) throw new Error(STOP_FAILED_MESSAGE);
}

async function terminatePosix(child: ChildProcess, pid: number, graceMs: number): Promise<void> {
  const deadline = Date.now() + graceMs;
  signalGroup(child, "SIGTERM");
  await exitWithin(child, graceMs);
  if (groupExists(pid)) {
    await new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())));
    if (groupExists(pid)) signalGroup(child, "SIGKILL");
  }
  if (!(await exitWithin(child, graceMs))) throw new Error(STOP_FAILED_MESSAGE);
}

async function terminate(child: ChildProcess, options: TerminationOptions, graceMs: number): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  if ((options.platform ?? process.platform) === "win32") {
    await terminateWindows(child, pid, graceMs, options.taskkill ?? runTaskkill);
    return;
  }
  await terminatePosix(child, pid, graceMs);
}

export function terminateTree(child: ChildProcess, options: TerminationOptions = {}): Promise<void> {
  const existing = terminations.get(child);
  if (existing) return existing;
  const result = terminate(child, options, options.graceMs ?? TERMINATION_GRACE_MS);
  terminations.set(child, result);
  return result;
}
