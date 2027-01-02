import {
  Agent,
  InteractionUpdateSchema,
  type AgentOptions,
  type InteractionUpdate,
  type ModelListItem,
  type RunResult,
  type SDKCustomToolResult,
  type TokenUsage,
} from "@cursor/sdk";
import {
  isRetryableAssistantError,
  normalizeContext,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
  type Tool,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ProviderConfig,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { saveCheckpoint } from "../scripts/fake-checkpoint.mjs";
import { runCompletion, type CompletionDependencies } from "../src/bridge.js";
import { readConfig } from "../src/config.js";
import { registerContextUsage } from "../src/context-usage.js";
import extension from "../src/index.js";
import { createParkLoop } from "../src/park-loop.js";
import type { ProviderDependencies } from "../src/provider.js";
import { createCursorSdkRegistration } from "../src/registration.js";
import type {
  BridgeRun,
  CompletionRequest,
  CompletionResult,
} from "../src/run-contract.js";
import type { StageUsage } from "../src/usage.js";
import { withOfflinePiSession } from "./offline-session.js";

export const model: Model<"cursor-sdk-api"> = {
  type: "chat",
  id: "auto",
  name: "Auto",
  api: "cursor-sdk-api",
  provider: "cursor-sdk",
  baseUrl: "https://api2.cursor.sh",
  reasoning: false,
  input: ["text"],
  contextWindow: 64000,
  maxTokens: 8192,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
export const tool = (name: string) => ({
  name,
  description: name,
  parameters: { type: "object" },
});
export const tokens = (
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  reasoningTokens?: number,
): TokenUsage => ({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
  ...(reasoningTokens !== undefined && { reasoningTokens }),
  totalTokens: inputTokens + outputTokens,
});
export const user = (content: string) => ({
  role: "user" as const,
  content,
  timestamp: 1,
});
export const never = () => new Promise<never>(() => {});
export const range = (length: number, start = 0) =>
  Array.from({ length }, (_, i) => i + start);
export const sorted = (numbers: number[]) => numbers.toSorted((a, b) => a - b);
export const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export function skipWaits() {
  let skipping: Promise<void> | undefined;
  let stopped = false;
  async function skip() {
    for (let idle = 0; !stopped; idle++) {
      await nextTurn();
      const busy = process
        .getActiveResourcesInfo()
        .some((name) => name === "Immediate" || name.startsWith("FS"));
      if (busy) idle = 0;
      else if (idle >= 40) {
        vi.advanceTimersToNextTimer();
        idle = 0;
      }
    }
  }
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    stopped = false;
    skipping = skip();
  });
  afterEach(async () => {
    stopped = true;
    await skipping;
    vi.useRealTimers();
  });
}
export const piRetries = (errorMessage?: string) =>
  isRetryableAssistantError({
    stopReason: "error",
    errorMessage,
  } as AssistantMessage);

export function* trail(
  text: string,
  usage = tokens(100, 3, 10, 5, 2),
): Generator<{
  update?: InteractionUpdate;
  call?: { id?: string; n: number };
  token?: string;
}> {
  let stepId = -1;
  const numbers = { start: 0, call: 0 };
  const update = (value: object) => ({ update: value as InteractionUpdate });
  for (const token of text.split("/").filter(Boolean)) {
    const [
      ,
      event,
      unknown,
      id,
      provider = "custom-user-tools",
      model = "tools",
      arg,
    ] =
      /^(\w+)(\*)?(?::([^!@=]*))?(?:!(\w+))?(?:@(\w*))?(?:=(\d+))?$/.exec(
        token,
      ) ?? [];
    const number = event === "call" ? "call" : "start";
    const completed = event === "done" || event === "failed";
    const n = Number(arg ?? id ?? numbers[number] - (completed ? 1 : 0)) || 0;
    const callId = id && isNaN(Number(id)) ? id : `id-${id ?? n}`;
    if (event === "step")
      yield update({
        type: "step-started",
        stepId: (stepId = Number(id ?? stepId + 1)),
      });
    else if (event === "end")
      yield update({ type: "step-completed", stepId, stepDurationMs: 1 });
    else if (event === "usage")
      yield update({
        type: "model-call-completed",
        modelCallId: id ?? "usage",
        usage,
      });
    else if (event === "list")
      yield update({ type: "tool-requests-listed", callCount: Number(id) });
    else if (event === "partial") yield update({ type: "partial-tool-call" });
    else if (event === "call") {
      numbers.call++;
      yield { call: { id: id === "?" ? undefined : callId, n } };
    } else if (event && ["mcp", "start", "done", "failed"].includes(event)) {
      if (!completed) numbers.start++;
      yield update({
        type: completed ? "tool-call-completed" : "tool-call-started",
        callId,
        modelCallId: model,
        toolCall:
          event === "start"
            ? { type: "shell", args: { command: "true" } }
            : {
                type: "mcp",
                args: {
                  providerIdentifier: provider,
                  toolName: unknown ? "unknown" : "observe",
                  args: { n },
                },
                ...(event === "failed" && {
                  result: {
                    status: "error",
                    error: { message: "Tool execution error" },
                  },
                }),
              },
      });
    } else yield { token };
  }
}

type SendOptions = Parameters<
  Awaited<ReturnType<CompletionDependencies["createAgent"]>>["send"]
>[1];

export class Turn {
  status: BridgeRun["status"] = "running";
  readonly returned: number[] = [];
  batchComplete = true;
  readonly n: number;
  readonly prompt: string;
  readonly options: AgentOptions;
  readonly sent: SendOptions;
  constructor(
    n: number,
    prompt: string,
    options: AgentOptions,
    sent: SendOptions,
  ) {
    this.n = n;
    this.prompt = prompt;
    this.options = options;
    this.sent = sent;
  }
  async delta(update: object) {
    await this.sent?.onDelta?.({ update: update as InteractionUpdate });
  }
  text(text: string) {
    return this.delta({ type: "text-delta", text });
  }
  think(text: string) {
    return this.delta({ type: "thinking-delta", text });
  }
  usage(modelCallId: string, usage: Omit<TokenUsage, "totalTokens">) {
    return this.delta({ type: "model-call-completed", modelCallId, usage });
  }
  start(callId: string, modelCallId = "tools") {
    return this.delta({
      type: "tool-call-started",
      callId,
      modelCallId,
      toolCall: { type: "shell", args: { command: "true" } },
    });
  }
  call(name: string, args: Record<string, unknown> = {}, toolCallId?: string) {
    const result = Promise.resolve(
      this.options.local!.customTools![name]!.execute(args as never, {
        toolCallId,
      }) as Promise<SDKCustomToolResult>,
    );
    result.catch(() => {});
    return result;
  }
  async play(text: string, hooks: Record<string, () => unknown> = {}) {
    let calls: Promise<unknown>[] = [];
    this.batchComplete = false;
    for (const { update, call, token = "" } of trail(text)) {
      if (update) await this.delta(InteractionUpdateSchema.parse(update));
      else if (call) {
        const { id, n } = call;
        const result = this.call("observe", { n }, id).then(() => {
          this.returned.push(n);
        });
        result.catch(() => {});
        calls.push(result);
      } else if (token === "finish") {
        this.batchComplete = true;
        return;
      } else if (token === "&") {
        this.batchComplete = true;
        await Promise.all(calls);
        calls = [];
        this.batchComplete = false;
      } else if (token.startsWith("~")) await delay(Number(token.slice(1)));
      else await hooks[token]!();
    }
    this.batchComplete = true;
    await Promise.all(calls);
  }
}

export type Script = {
  send?(turn: Turn): unknown;
  wait?(turn: Turn): Promise<Partial<RunResult> | void>;
  stream?(turn: Turn): AsyncGenerator<object>;
  cancel?(turn: Turn): unknown;
  dispose?(): unknown;
  /** What Cursor stores after a Run without tools. Reuse needs it. */
  store?(stored: Stored[], turn: Turn): Stored[] | Promise<Stored[]>;
};
type Stored = { prompt: string; answers: string[] };

export function fakeSdk(script: Script = {}) {
  const log: string[] = [];
  const turns: Turn[] = [];
  const agents: AgentOptions[] = [];
  async function createAgent(options: AgentOptions) {
    agents.push(options);
    const agentId = `agent-${agents.length}`;
    const stored: Stored[] = [];
    return {
      agentId,
      async [Symbol.asyncDispose]() {
        log.push("dispose");
        await script.dispose?.();
      },
      async send(prompt: string, sent: SendOptions) {
        log.push("send");
        const turn = new Turn(turns.length, prompt, options, sent);
        turns.push(turn);
        await script.send?.(turn);
        return {
          usage: undefined,
          get status() {
            return turn.status;
          },
          async cancel() {
            log.push("cancel");
            if (script.cancel) await script.cancel(turn);
            else turn.status = "cancelled";
          },
          stream: () =>
            (script.stream?.(turn) ?? (async function* () {})()) as ReturnType<
              BridgeRun["stream"]
            >,
          async wait() {
            const result = (await script.wait?.(turn)) ?? {};
            if (turn.status === "running")
              turn.status = result.status ?? "finished";
            if (
              script.store &&
              turn.status === "finished" &&
              !options.tools!.length
            ) {
              stored.push({ prompt, answers: [result.result ?? "done"] });
              const kept = await script.store(stored, turn);
              if (kept.length) await saveCheckpoint(options, agentId, kept);
            }
            return {
              id: "run",
              status: "finished",
              result: "done",
              ...result,
            } as RunResult;
          },
        };
      },
    };
  }
  return {
    log,
    turns,
    agents,
    createAgent,
    returned: () => turns.flatMap((turn) => turn.returned),
    count: (event: string) => log.filter((entry) => entry === event).length,
  };
}

export function stubSdk(script?: Script) {
  const sdk = fakeSdk(script);
  vi.spyOn(Agent, "create").mockImplementation(sdk.createAgent as never);
  return sdk;
}

type Handler = (event: object, ctx: object) => unknown;

export function loadExtension(
  settings: Record<string, string | undefined> = {},
) {
  for (const [name, value] of Object.entries(settings))
    vi.stubEnv(`PI_CURSOR_SDK_${name}`, value);
  const providers = new Map<string, ProviderConfig>();
  const commands = new Map<
    string,
    Parameters<ExtensionAPI["registerCommand"]>[1]
  >();
  const handlers = new Map<string, Handler[]>();
  extension({
    appendUsage() {},
    on: (event: string, handler: Handler) =>
      handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerProvider: providers.set.bind(providers),
    registerCommand: commands.set.bind(commands),
  } as unknown as ExtensionAPI);
  return {
    providers,
    commands,
    handlers,
    provider: providers.get("cursor-sdk")!,
    async fire(event: string, payload: object = {}, ctx: object = {}) {
      for (const handler of handlers.get(event) ?? [])
        await handler(payload, ctx);
    },
  };
}

type OfflinePi = Parameters<Parameters<typeof withOfflinePiSession>[2]>[0];

export function withReplies(
  reply: (
    request: CompletionRequest,
    turn: number,
  ) => Partial<CompletionResult>,
  run: (pi: OfflinePi & { requests: CompletionRequest[] }) => Promise<void>,
  deps?: Partial<ProviderDependencies>,
) {
  const requests: CompletionRequest[] = [];
  return withOfflinePiSession(
    "pi-replies-",
    {
      login: vi.fn(),
      listModels: async () => [],
      async complete(request) {
        const turn = requests.push(request);
        return { calls: [], ...reply(request, turn) };
      },
      ...deps,
    },
    (pi) => run({ ...pi, requests }),
  );
}

export const usageEntries = (manager: Pick<SessionManager, "getEntries">) =>
  manager.getEntries().filter((entry) => entry.type === "usage");

const grokListing: ModelListItem = {
  id: "grok-4.7",
  displayName: "Synthetic Grok",
  variants: [
    {
      displayName: "Default",
      isDefault: true,
      params: [
        { id: "context", value: "256k" },
        { id: "effort", value: "high" },
      ],
    },
  ],
};

type Noted<K extends keyof CompletionDependencies> = Parameters<
  Extract<CompletionDependencies[K], (...args: never) => unknown>
>[];
type Start = OfflinePi["start"];

export async function observeWithPi(
  script: Script,
  {
    env = {},
    execute,
    deps,
    session: options,
    prepare,
    grok = false,
    splitUsage = false,
    extend,
    parkLoop = createParkLoop(readConfig(env).maxRollovers),
  }: {
    env?: Record<string, string | undefined>;
    execute?(n: number): unknown;
    deps?: Partial<ProviderDependencies>;
    session?: Partial<Parameters<Start>[0]>;
    prepare?(session: Awaited<ReturnType<Start>>["session"]): void;
    grok?: boolean;
    splitUsage?: boolean;
    extend?(pi: ExtensionAPI): void;
    parkLoop?: ReturnType<typeof createParkLoop>;
  },
  check: (
    pi: Awaited<ReturnType<Start>> & {
      sdk: ReturnType<typeof fakeSdk>;
      last: AssistantMessage;
      executed: number[];
      usages: Noted<"noteUsage">;
      traces: Noted<"noteTrace">;
    },
  ) => Promise<void> | void,
) {
  const sdk = fakeSdk(script);
  const usages: Noted<"noteUsage"> = [],
    traces: Noted<"noteTrace"> = [];
  const executed: number[] = [],
    premature: number[] = [];
  let stage: StageUsage | undefined;
  await withOfflinePiSession(
    "pi-observe-",
    {
      parkLoop,
      login: vi.fn(),
      listModels: async () => (grok ? [grokListing] : []),
      stageUsage: (...args) => stage?.(...args),
      complete: (request: CompletionRequest) =>
        runCompletion(
          { ...request, captureLimits: readConfig(env) },
          {
            createAgent: sdk.createAgent,
            noteUsage: (...note) => usages.push(note),
            noteTrace: (...note) => traces.push(note),
          },
        ),
      ...deps,
    },
    async ({ runtime, start }) => {
      if (grok)
        await runtime.refresh({
          providers: ["cursor-sdk"],
          allowNetwork: true,
        });
      const started = await start({
        model: runtime.getModel("cursor-sdk", grok ? "grok-4.7-256k" : "auto")!,
        thinkingLevel: "off",
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
        extension: (pi) => {
          if (splitUsage) stage = registerContextUsage(pi);
          extend?.(pi);
          pi.on("before_agent_start", parkLoop.beginPrompt);
          pi.on("agent_end", parkLoop.clear);
        },
        customTools: [
          {
            name: "observe",
            label: "observe",
            description: "synthetic",
            parameters: Type.Object({ n: Type.Integer() }),
            async execute(_, args) {
              const { n } = args as { n: number };
              executed.push(n);
              if (!sdk.turns.at(-1)!.batchComplete) premature.push(n);
              const text = (await execute?.(n)) ?? "ok";
              return {
                content: [{ type: "text", text: String(text) }],
                details: {},
              };
            },
          },
        ],
        ...options,
      });
      const { session } = started;
      prepare?.(session);
      await session.prompt("Observe");
      expect(premature).toEqual([]);
      const last = session.messages.findLast((m) => m.role === "assistant");
      if (last?.role !== "assistant") throw Error("Missing Pi response");
      await check({ ...started, sdk, last, executed, usages, traces });
    },
  );
}

export function gate() {
  const reached = Promise.withResolvers<void>(),
    opened = Promise.withResolvers<void>();
  return {
    reached: reached.promise,
    open: opened.resolve,
    pass() {
      reached.resolve();
      return opened.promise;
    },
  };
}

type Message = TranscriptContext["messages"][number];

export function openChat(
  sdk: ReturnType<typeof fakeSdk>,
  settings: Record<string, string | number> = {},
  { tools, ...deps }: Partial<ProviderDependencies> & { tools?: Tool[] } = {},
) {
  const config = readConfig(
    Object.fromEntries(
      Object.entries(settings).map(([name, value]) => [
        `PI_CURSOR_SDK_${name}`,
        String(value),
      ]),
    ),
  );
  const parkLoop = createParkLoop(config.maxRollovers);
  const usages: Noted<"noteUsage"> = [];
  const provider = createCursorSdkRegistration({
    parkLoop,
    login: vi.fn(),
    listModels: async () => [],
    complete: (request) =>
      runCompletion(
        { ...request, captureLimits: config },
        {
          createAgent: sdk.createAgent,
          noteUsage: (...note) => usages.push(note),
        },
      ),
    ...deps,
  });
  const messages: Message[] = [user("run the fixture")];
  const ask = (
    history: Message[],
    options: SimpleStreamOptions = {},
    context: { tools?: Tool[]; systemPrompt?: string } = {},
  ) =>
    provider.streamSimple!(
      model,
      normalizeContext({ messages: history, tools, ...context }),
      { apiKey: "fake", sessionId: "session", timeoutMs: 2000, ...options },
    ).result();
  return {
    parkLoop,
    usages,
    messages,
    ask,
    async step(...added: Message[]) {
      messages.push(...added);
      const reply = await ask(messages);
      messages.push(reply);
      return reply;
    },
  };
}
