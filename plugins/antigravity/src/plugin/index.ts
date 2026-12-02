import { statSync } from "node:fs";
import { homedir } from "node:os";
import { createPlugin } from "./setup.js";

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export default createPlugin({
  env: process.env,
  platform: process.platform,
  homedir: homedir(),
  isFile,
  warn: (message) => console.warn(message),
});
