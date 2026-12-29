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

export type RunLoss =
  | "idle"
  | "ended"
  | "cancelled"
  | `ended/${RecoveryDiagnostic["category"]}`
  | `wait-rejected/${RecoveryDiagnostic["category"]}`;

export type RunEnding =
  | { by: "bridge"; reason: Invalidation; parked: Error }
  | { by: "limit"; reason: "capacity"; parked: Error; limitError: Error }
  | { by: "run"; reason: RunLoss; parked: Error };

export type Complete = (
  request: CompletionRequest,
) => Promise<CompletionResult>;
export interface CursorRun {
  readonly first: Promise<CompletionResult>;
  readonly failure?: Error;
  readonly loss?: Error;
  readonly open: boolean;
  readonly closed: boolean;
  readonly unstopped: boolean;
  resume(
    results: SDKCustomToolResult[],
    next: CompletionRequest,
  ): Promise<CompletionResult>;
  takeUsage(): TokenUsage | undefined;
  stop(): Promise<boolean>;
}

export interface ParkClient {
  multi: boolean;
  pause(
    calls: readonly CapturedCall[],
    text: string,
    rolloverDue: boolean,
  ): Promise<SDKCustomToolResult[]>;
  readonly ending?: RunEnding;
  invalidate(
    limit?: CapacityLimit,
    reason?: Invalidation,
    detail?: string,
  ): void;
  failPending(reason: RunLoss, usage?: TokenUsage): void;
  recordUsage(usage: TokenUsage): void;
  confirmCancellation(): void;
  recordUnstopped(): void;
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
  rolloverDue?: boolean;
  text?: string;
  usage?: TokenUsage;
  lastCall?: Omit<TokenUsage, "totalTokens">;
}
