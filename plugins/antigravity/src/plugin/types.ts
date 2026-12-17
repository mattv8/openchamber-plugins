import type { McpServerHttp, RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { LanguageModelV3FunctionTool, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { ToolGuidance } from "./bridge/guidance.js";

export interface AgentModel { readonly slug: string; readonly name: string }
export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed";
export interface ToolCallLocation { readonly path: string; readonly line?: number }
export type ToolCallContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "diff"; readonly path: string; readonly oldText: string | null; readonly newText: string };

export interface ToolCallReport {
  readonly toolCallId: string;
  readonly name?: string;
  readonly title?: string;
  readonly kind?: string;
  readonly status?: ToolCallStatus;
  readonly rawInput?: unknown;
  readonly content?: readonly ToolCallContent[];
  readonly locations?: readonly ToolCallLocation[];
}
export interface PlanEntry {
  readonly content: string;
  readonly status: "pending" | "in_progress" | "completed";
  readonly priority: "high" | "medium" | "low";
}
export type AgentUpdate =
  | { readonly kind: "message"; readonly text: string }
  | { readonly kind: "thought"; readonly text: string }
  | { readonly kind: "plan"; readonly entries: readonly PlanEntry[] }
  | { readonly kind: "tool-call"; readonly call: ToolCallReport }
  | { readonly kind: "tool-call-update"; readonly call: ToolCallReport };
export type PromptPart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "image"; readonly data: string; readonly mimeType: string };
export interface PageAnswer {
  readonly messageID: string;
  readonly callID: string;
  readonly sha256: string;
}
/** What the user submitted for one request: the parts to send and the stored ids of the messages they came from. */
export interface SubmittedInput {
  readonly guidance?: () => ToolGuidance | undefined;
  readonly continuity?: Continuity;
  readonly previousPlan?: string;
  readonly parts: readonly PromptPart[];
  readonly messageIDs: readonly string[];
  readonly pages?: readonly { readonly answer: PageAnswer; readonly partIndex: number }[];
}
/** The delivery of a message could not be recorded, so the message was not handed to the agent. */
export class DeliveryNotRecorded extends Error {
  constructor() {
    super("Antigravity could not record this message, so it was not sent. It goes out with your next message.");
    this.name = "DeliveryNotRecorded";
  }
}
export interface TurnUsage { readonly output: number; readonly thought: number }
export interface TurnResult {
  readonly stopReason: string;
  readonly usage: TurnUsage | undefined;
  readonly contextTokens: number | undefined;
  readonly contextWindow?: number;
}
export interface AgentSession {
  readonly sessionId: string;
  readonly models: readonly AgentModel[];
  readonly currentModel: string | undefined;
}
export type AgentFailureReason = "not-found" | "exited" | "auth-required" | "unresponsive" | "other";
export class AgentFailure extends Error {
  readonly reason: AgentFailureReason;

  constructor(reason: AgentFailureReason, message: string) {
    super(message);
    this.reason = reason;
  }
}
/**
 * Every call except `prompt` settles within a bounded time, rejecting with an `unresponsive` failure when the CLI
 * stays silent. `closed` resolves when the process exited or its transport ended; in the second case the connection
 * has already terminated the process group. `closeSession` also drops that session's update listener and rejects
 * its pending prompt, so an abandoned turn leaves nothing behind.
 */
export interface AgentConnection {
  readonly supportsEmbeddedContext?: boolean;
  readonly supportsHttp?: boolean;
  readonly supportsResume?: boolean;
  readonly canRebind?: boolean;
  advertisedMode?(sessionId: string): boolean;
  readonly closed: Promise<void>;
  newSession(cwd: string, server?: McpServerHttp & { type: "http" }): Promise<AgentSession>;
  resumeSession(sessionId: string, cwd: string, server?: McpServerHttp & { type: "http" }): Promise<AgentSession>;
  selectMode?(sessionId: string, agent: string, readOnly: boolean): Promise<void>;
  setModel(sessionId: string, modelId: string): Promise<void>;
  closeSession(sessionId: string, reason?: "rebind"): Promise<void>;
  prompt(input: { sessionId: string; previousPlan?: string; history?: string; toolDirectory?: string; parts: readonly PromptPart[]; onUpdate: (update: AgentUpdate) => void; onSteer?: (send: (text: string) => boolean) => (() => void); signal: AbortSignal }): Promise<TurnResult>;
  close(): Promise<void>;
}
export interface PermissionCheck {
  readonly sessionID: string;
  readonly agent: string | undefined;
  readonly action: string;
  readonly resources: readonly string[];
  readonly save?: readonly string[];
  readonly metadata: Record<string, unknown>;
}
/** The user declined a permission request without feedback: the turn ends quietly instead of failing. */
export class TurnDeclined extends Error {
  constructor() {
    super("The permission request was declined.");
    this.name = "TurnDeclined";
  }
}
/** A rejected promise instead of an outcome means the turn must stop, and `run` rejects with that same error. */
export type PermissionOutcome = "allowed" | "denied" | { readonly feedback: string };
export interface ConversationStore {
  get(sessionID: string): Promise<string | undefined>;
  set(sessionID: string, acpSessionId: string): Promise<void>;
  remove(sessionID: string): Promise<void>;
  revision?(sessionID: string): Promise<string | undefined>;
  accountGeneration?(): Promise<string | undefined>;
  removeIfRevision?(sessionID: string, revision: string | undefined): Promise<boolean>;
  setIfRevision?(input: { sessionID: string; sessionId: string; revision: string | undefined; valid: () => boolean }): Promise<boolean>;
  setIfVacant?(input: { sessionID: string; sessionId: string; revision: string | undefined; valid: () => boolean }): Promise<boolean>;
}
export type ConversationState = "continued" | "resumed" | "fresh";
export interface Continuity {
  readonly marker: string;
  prepare(peer: { sessionId: string; generation: string | undefined; fresh: boolean; hasPlan: boolean; embedded?: boolean; verifiedPages?: boolean; held?: string }): Promise<{
    history: string | undefined;
    partial: boolean;
    omittedBackground?: boolean;
    omittedInstruction?: PromptPart;
    claimBackground?(): boolean;
    remaining: number;
    reserve(): Promise<() => Promise<void>>;
    recordSteer(messageID: string, text: string): Promise<void>;
  }>;
}
export interface TurnRequest {
  readonly continuity?: Continuity;
  readonly previousPlan?: string;
  readonly native?: {
    readonly guidance?: ToolGuidance;
    readonly tools: readonly LanguageModelV3FunctionTool[];
    readonly emit: (part: LanguageModelV3StreamPart) => void;
  };
  readonly sessionID: string;
  /** The OpenCode agent whose permission rules apply. A turn without one is refused before it gets here. */
  readonly agent: string;
  readonly slug: string;
  readonly prompt: readonly PromptPart[];
}
export interface TurnObserver {
  onConversation(state: ConversationState, includesPlan?: boolean, partial?: boolean): void;
  onUpdate(update: AgentUpdate): void;
  /**
   * Awaited once, after the model is set and immediately before the prompt is handed to the agent.
   * A rejection stops the turn. The returned function restores the outbox only if mode confirmation
   * fails before the first prompt is submitted.
   */
  beforePrompt(): Promise<void | (() => Promise<void>)>;
  onSteer?(send: (text: string) => boolean, eligible: () => boolean, verify: () => Promise<boolean>, record: (messageID: string, text: string) => Promise<void>, remaining: number): () => void;
  drainSteers?(): Promise<void>;
  claimPages?(signal: AbortSignal): Promise<readonly PromptPart[]>;
}
export interface SessionLayer {
  listModels(): Promise<readonly AgentModel[]>;
  run(request: TurnRequest, observer: TurnObserver, signal: AbortSignal): Promise<TurnResult>;
  remove(sessionID: string): Promise<void>;
  close(): Promise<void>;
}
export interface SessionLayerOptions {
  readonly warn?: (message: string) => void;
  readonly readOnly?: (agent: string, sessionID: string) => Promise<boolean>;
  readonly directory: string;
  /** `signal` aborts when the agent withdraws the request or its connection ends. */
  readonly connect: (handlers: { permission: (request: RequestPermissionRequest, signal: AbortSignal) => Promise<RequestPermissionResponse> }) => Promise<AgentConnection>;
  /**
   * After `signal` aborts, the promise settles only once the host's pending request was cleaned up or given up on.
   * The session layer waits for that (bounded) before the session's next turn, so a cleanup never touches a later turn.
   */
  readonly askPermission: (input: { readonly sessionID: string; readonly agent: string; readonly request: RequestPermissionRequest }, signal: AbortSignal) => Promise<PermissionOutcome>;
  readonly store: ConversationStore;
  readonly onModels: (models: readonly AgentModel[]) => void;
}
