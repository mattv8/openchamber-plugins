import { AgentFailure } from "../types.js";

export const NOT_FOUND_HINT = "Antigravity CLI (agy) not found. Install it and restart OpenChamber. If agy is installed elsewhere, set OPENCODE_ANTIGRAVITY_PATH to its full path.";
export const EXITED_HINT = "The Antigravity CLI exited before it answered. Run agy in a terminal to see why.";
export const AUTH_REQUIRED_HINT = "Antigravity is not signed in. Run agy in a terminal and sign in.";
export const UNRESPONSIVE_HINT = "The Antigravity CLI did not answer. Run agy in a terminal to check it.";
export const GENERIC_HINT = "Antigravity returned an error. Run agy in a terminal to check the CLI and your account.";
const MAX_ERROR_LENGTH = 500;

export function classifyFailure(error: unknown): AgentFailure {
  if (error instanceof AgentFailure) return error;
  if (typeof error === "object" && error !== null && "code" in error) {
    if (error.code === "ENOENT") return new AgentFailure("not-found", NOT_FOUND_HINT);
    if (error.code === -32000) return new AgentFailure("auth-required", AUTH_REQUIRED_HINT);
    if (typeof error.code === "number" && "message" in error && typeof error.message === "string" && error.message.length > 0) {
      return new AgentFailure("other", error.message.slice(0, MAX_ERROR_LENGTH));
    }
  }
  return new AgentFailure("other", GENERIC_HINT);
}
