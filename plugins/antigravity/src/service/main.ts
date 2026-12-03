import { statSync } from "node:fs";
import { homedir } from "node:os";
import { startQuotaService } from "./server.js";
import { readUsageReport } from "./usage.js";

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";

if (!Number.isInteger(port) || port <= 0 || !token) {
  console.error("OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
  process.exitCode = 1;
} else {
  const running = await startQuotaService({
    port,
    token,
    readUsage: () => readUsageReport({ env: process.env, platform: process.platform, homedir: homedir(), isFile }),
  });
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    const timer = setTimeout(() => { process.exit(1); }, 2_000);
    timer.unref?.();
    running.close(() => { clearTimeout(timer); process.exit(0); });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
