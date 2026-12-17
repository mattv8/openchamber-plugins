import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { PermissionRule } from "./permission/policy.js";

export interface Registration {
  dispose(): Promise<void>;
}

export interface ProviderInfo {
  readonly settings?: Record<string, unknown>;
  readonly id: string;
  readonly name: string;
  readonly activation: "auto" | "enabled" | "disabled";
  readonly package: string;
}

export interface ModelInfo {
  readonly id: string;
  readonly modelID: string;
  readonly providerID: string;
  readonly name: string;
  readonly capabilities: { readonly tools: boolean; readonly input: readonly string[]; readonly output: readonly string[] };
  readonly variants: readonly { readonly id: string; readonly settings?: Record<string, unknown> }[];
  readonly time: { readonly released: number };
  readonly cost: readonly { readonly input: number; readonly output: number; readonly cache: { readonly read: number; readonly write: number } }[];
  readonly status: "alpha" | "beta" | "deprecated" | "active";
  readonly enabled: boolean;
  readonly limit: { readonly context: number; readonly input?: number; readonly output: number };
}

export interface ProviderEditor {
  get(providerID: string): { readonly provider: ProviderInfo; readonly models: ReadonlyMap<string, ModelInfo> } | undefined;
  add(input: { info: ProviderInfo; models: readonly ModelInfo[] }): void;
  remove(providerID: string): void;
  readonly models: { set(providerID: string, models: readonly ModelInfo[]): void };
}

export interface ToolEditor {
  update(id: string, update: (tool: { execute(input: unknown, context: { readonly bridged?: boolean; readonly signal?: AbortSignal }): Promise<unknown> }) => void): void;
}

type ModelRef = { readonly id: string; readonly providerID: string };
export type Message = { readonly id?: string; readonly role: "system" | "user" | "assistant" | "tool"; readonly content: readonly { readonly type: string; readonly text?: string; readonly id?: string; readonly name?: string; readonly input?: unknown; readonly providerExecuted?: boolean; readonly result?: unknown; readonly cache?: unknown }[]; readonly metadata?: Record<string, unknown> };
type SessionRequest = {
  readonly sessionID: string;
  readonly model: ModelRef;
  system: { type: "text"; text: string; metadata?: Record<string, unknown> }[];
  messages: Message[];
  options: Record<string, unknown>;
};
type SessionContext = SessionRequest & {
  readonly agent: string;
  tools: Record<string, { description: string; input: unknown }>;
};
type SessionHooks = {
  /** Fired when a user submits a message; never for synthetic messages, subagent results, shell output or compaction. */
  prompt: { readonly sessionID: string; readonly messageID: string };
  "model.request": {
    readonly sessionID: string;
    readonly agent: string;
    readonly model: ModelRef;
    readonly kind: "primary" | "title" | "compaction" | "generate";
    baseURL?: string;
    headers: Record<string, string>;
  };
  title: SessionRequest & { result?: string };
  context: SessionContext;
  generate: SessionContext;
  compaction: SessionContext & { result?: { summary: string; native?: unknown; metadata?: Record<string, unknown>; tokens?: unknown } };
  retry: {
    readonly sessionID: string;
    readonly agent: string;
    readonly model: ModelRef;
    readonly error: unknown;
    readonly attempt: number;
    decision: { retry: false } | { retry: true; delay: number };
  };
};
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Cleanup = () => Promise<void> | void;

export type ConnectionStatus = { readonly status: "needs_auth"; readonly message: string; readonly url?: string };
export type ConnectionInfo =
  | { readonly type: "credential"; readonly id: string; readonly label: string; readonly method: "key" | "oauth" | "external"; readonly status?: ConnectionStatus }
  | { readonly type: "env"; readonly name: string; readonly status?: ConnectionStatus };

export interface IntegrationEditor {
  update(id: string, update: (integration: { id: string; name: string }) => void): void;
  readonly method: {
    update(input: { readonly integrationID: string; readonly method: { readonly id: string; readonly type: "external"; readonly label: string } }): void;
  };
}

export interface PluginContext {
  readonly location: { readonly directory: string; readonly project: { readonly directory: string }; readonly workspaceID?: string };
  readonly agent: { get(input: { agentID: string; location: { directory: string } }): Promise<{ data: { permissions: readonly PermissionRule[] } }> };
  readonly tool: { transform(callback: (editor: ToolEditor) => void): Promise<Registration> };
  readonly provider: {
    transform(callback: (editor: ProviderEditor) => void): Promise<Registration>;
    reload(): Promise<void>;
  };
  readonly integration?: {
    transform(callback: (editor: IntegrationEditor) => void): Promise<Registration>;
    reload(): Promise<void>;
    readonly connect: { external(input: { readonly integrationID: string; readonly methodID: string }): Promise<void> };
    readonly connection: {
      active(integrationID: string): Promise<ConnectionInfo | undefined>;
      status(input: { readonly integrationID: string; readonly connection: ConnectionInfo; readonly status: ConnectionStatus | undefined }): Promise<void>;
    };
  };
  readonly aisdk: {
    hook(name: "sdk", callback: (input: { readonly model: ModelInfo; readonly package: string; readonly options: Record<string, unknown>; sdk?: { languageModel(id: string): LanguageModelV3 } }) => Promise<void> | void, options?: { readonly providerID?: string }): Promise<Registration>;
  };
  readonly session: {
    get(input: { readonly sessionID: string }): Promise<{ readonly permissions?: readonly PermissionRule[] }>;
    // As the host types it: only hooks whose input carries a model accept a provider scope.
    hook<Name extends keyof SessionHooks>(name: Name, callback: (input: SessionHooks[Name]) => Promise<void> | void, options?: SessionHooks[Name] extends { readonly model: unknown } ? { readonly providerID?: string } : never): Promise<Registration>;
    /** The session's stored records; the shape is parsed by `user-input.ts`, so it is not trusted here. */
    context(input: { readonly sessionID: string }): Promise<unknown>;
  };
  readonly permission: {
    assert(input: { sessionID: string; agent?: string; action: string; resources: readonly string[]; save?: readonly string[]; metadata?: Record<string, unknown>; source?: { type: "tool"; messageID: string; id: string } }): Promise<void>;
    list(input: { readonly sessionID: string }): Promise<{ readonly id: string; readonly sessionID: string; readonly action: string; readonly resources: readonly string[]; readonly metadata?: Record<string, unknown> }[]>;
    reply(input: { readonly sessionID: string; readonly requestID: string; readonly decision: "once" | "always" | "reject" }): Promise<void>;
  };
  readonly storage: {
    get(key: string): Promise<Json | undefined>;
    set(key: string, value: Json): Promise<void>;
    remove(key: string): Promise<void>;
  };
  readonly event: {
    subscribe(options?: { readonly types?: readonly string[] }): AsyncIterable<{ readonly type: string; readonly data: unknown }>;
  };
}

export interface Plugin {
  readonly id: string;
  setup(ctx: PluginContext): Promise<Cleanup | void> | Cleanup | void;
}
