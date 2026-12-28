// Type-only boundary shared by the provider, SDK adapter and continuation
// loop. No dependency on a Run implementation or Pi extension lifecycle.
import type {
  ModelSelection,
  Run,
  SDKAgent,
  SDKCustomToolResult,
  SDKJsonValue,
  TokenUsage,
} from "@cursor/sdk";
import type { Tool } from "@earendil-works/pi-ai";
import type { CapacityLimit, RunCapacity } from "./run-capacity.js";

export interface PromptBreakdown {
  instructionsBytes: number;
  historyBytes: number;
  toolResultsBytes: number;
  promptToolsBytes: number;
  harnessNotesBytes: number;
  framingBytes: number;
}

export type RecoveryReason =
  "steer" | "tool-change" | "compaction" | "rollover";

type Invalidation =
  "summary" | "observer" | "late-marker" | "late-call" | "late-batch";

export interface RecoveryDiagnostic {
  /** Only supplied by the bridge's own rejected-batch path, never an SDK error. */
  batch?: string;
  stage: "dispatch" | "awaiting-output" | "streaming" | "tool-handoff";
  category:
    | Invalidation
    | "access"
    | "high-load"
    | "provider-connection"
    | "resource-exhausted"
    | "quota"
    | "transport"
    | "run-budget"
    | "context"
    | "sdk"
    | "idle"
    | "incomplete-batch"
    | "ambiguous-handoff"
    | "stream-hook";
}

// One SDK send, bounded Pi-owned batches, one final answer. The SDK
// callback is never an executor. Only a matching Pi turn may settle it.
export type LossReason =
  | Invalidation
  | "capacity"
  | "idle"
  | "ended"
  | "cancelled"
  | `ended/${RecoveryDiagnostic["category"]}`
  | `wait-rejected/${RecoveryDiagnostic["category"]}`
  | "run-changed";
export interface ParkClient {
  multi: boolean;
  pause(
    calls: readonly CapturedCall[],
    text: string,
    rolloverDue: boolean,
  ): Promise<SDKCustomToolResult[]>;
  invalidation?: Invalidation;
  invalidate(limit?: CapacityLimit, reason?: Invalidation): void;
  failPending(reason: LossReason, usage?: TokenUsage): void;
  readonly limitExceeded: boolean;
  recordUsage(usage: TokenUsage): void;
  confirmCancellation(): void;
}

type DeltaHandler = NonNullable<Parameters<SDKAgent["send"]>[1]>["onDelta"];

export interface CompletionRequest {
  park?: ParkClient;
  recovery?: RecoveryReason;
  apiKey: string;
  maxOutputTokens?: number;
  model: ModelSelection;
  prompt: string;
  summary?: "compaction" | "branch";
  promptStartedAt?: number;
  promptMs?: number;
  promptBreakdown?: PromptBreakdown | null;
  tools: Tool[];
  signal?: AbortSignal;
  timeoutMs?: number;
  cleanupTimeoutMs?: number;
  captureLimits?: RunCapacity & { preambleQuietMs: number; mcpWaitMs?: number };
  onDelta?: (
    event: Parameters<NonNullable<DeltaHandler>>[0],
    sdkSignal?: AbortSignal,
  ) => void | Promise<void>;
  /** Observed on a failed or retired Run, once per owning Pi reply. */
  onRunUsage?: (usage: TokenUsage) => void;
  textReuse?: { take(): AgentOwner | undefined; hold(owner: AgentOwner): void };
}
export type BridgeRun = Pick<
  Run,
  "wait" | "cancel" | "status" | "usage" | "stream"
>;
export interface AgentOwner {
  agent: BridgeAgent;
  workspace: string;
  dispose(): Promise<void>;
}
export interface BridgeAgent {
  send(
    message: string,
    options?: Parameters<SDKAgent["send"]>[1],
  ): Promise<BridgeRun>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface CapturedCall {
  id: string;
  name: string;
  arguments: Record<string, SDKJsonValue>;
}
export interface CompletionResult {
  calls: CapturedCall[];
  stopReason?: "length";
  text?: string;
  usage?: TokenUsage;
  lastCall?: Omit<TokenUsage, "totalTokens">;
}
