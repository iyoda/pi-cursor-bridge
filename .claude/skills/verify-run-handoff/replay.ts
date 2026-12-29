// Replays paths of RunHandoff.tla on the real provider, parked loop, Run and
// SDK bridge. Only the Cursor SDK and Pi's side of the conversation are fake.
import { Agent, type AgentOptions, type RunResult } from "@cursor/sdk";
import {
  isRetryableAssistantError,
  normalizeContext,
  type AssistantMessage,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";
import { setImmediate as nextTurn } from "node:timers/promises";
import type {
  ExtensionAPI,
  ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import extension from "../../../src/index.js";
import type { BridgeAgent, BridgeRun } from "../../../src/run-contract.js";

type Phase = "unused" | "working" | "parked" | "cleaning" | "closed";
export type ModelState = {
  last: (string | number | boolean)[];
  run: { phase: Phase; sdk: string; resumed: boolean }[];
  slot: { st: string }[];
  batches: { run: number; delivered: number }[];
  retry: { kind: string };
};

const ROLLOVER_AT = 8;
Object.assign(process.env, {
  PI_CURSOR_SDK_ROLLOVER_AT: String(ROLLOVER_AT),
  PI_CURSOR_SDK_MAX_ROLLOVERS: "1",
  PI_CURSOR_SDK_CLEANUP_TIMEOUT_MS: "30000",
});
// Every Pi event that clears the loop, as index.ts wires it.
const SESSION_EVENTS = [
  "agent_end",
  "session_compact_failed",
  "session_start",
  "session_shutdown",
  "session_before_switch",
  "session_before_fork",
  "session_before_tree",
  "session_tree",
  "model_select",
  "thinking_level_select",
];
let sessionEvents = 0;
const model: Model<"cursor-sdk-api"> = {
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
const tools = [
  { name: "read", description: "read", parameters: { type: "object" } },
];
const user = (content: string): Message => ({
  role: "user",
  content,
  timestamp: 1,
});

/** Let every callback of the latest event finish, including file system work. */
async function settle() {
  for (let quiet = 0; quiet < 4; quiet++) {
    await nextTurn();
    if (
      process
        .getActiveResourcesInfo()
        .some((name) => name === "Immediate" || name.startsWith("FS"))
    )
      quiet = -1;
  }
}

const callName = (batch: number, i: number) => `batch-${batch}-${i}`;

function openWorld() {
  const runs: ReturnType<typeof openRun>[] = [];
  const agents: { dispose(): Promise<void> }[] = [];
  const batches: { messages: Message[]; delivered: number[] }[] = [];

  function openRun(options: AgentOptions, sent: { onDelta?: Function }) {
    const terminal = Promise.withResolvers<Partial<RunResult>>();
    const cleanup = Promise.withResolvers<string>();
    terminal.promise.catch(() => {});
    const self = {
      status: "running" as BridgeRun["status"],
      cancelled: false,
      disposing: false,
      disposed: false,
      terminal,
      cleanup,
      calls: [] as string[],
      controller: new AbortController(),
      call(id: string) {
        const result = options.local!.customTools!.read!.execute(
          { id },
          { toolCallId: id },
        ) as Promise<unknown>;
        return result;
      },
      start: (callId: string) =>
        sent.onDelta!({
          update: {
            type: "tool-call-started",
            callId,
            modelCallId: "tools",
            toolCall: { type: "shell", args: { command: "true" } },
          },
        }),
      handle: {
        usage: undefined,
        get status() {
          return self.status;
        },
        async cancel() {
          self.cancelled = true;
          if ((await cleanup.promise) === "unconfirmed")
            throw new Error("cancel failed");
          if (self.status === "running") self.status = "cancelled";
        },
        stream: async function* () {},
        async wait() {
          const result = { id: "run", ...(await terminal.promise) };
          self.status = result.status!;
          return result as RunResult;
        },
      } as unknown as BridgeRun,
    };
    return self;
  }

  async function createAgent(options: AgentOptions): Promise<BridgeAgent> {
    let run: ReturnType<typeof openRun> | undefined;
    return {
      async send(_prompt, sent) {
        run = openRun(options, sent as { onDelta?: Function });
        runs.push(run);
        return run.handle;
      },
      async [Symbol.asyncDispose]() {
        if (!run) return;
        run.disposing = true;
        const outcome = await run.cleanup.promise;
        run.disposed = true;
        if (outcome === "disposal failed") throw new Error("disposal failed");
      },
    };
  }

  Agent.create = createAgent as unknown as typeof Agent.create;
  type Handler = (event: object, context: object) => unknown;
  const handlers = new Map<string, Handler[]>();
  let provider: ProviderConfig | undefined;
  extension({
    on: (event: string, handler: Handler) =>
      handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerProvider: (_name: string, config: ProviderConfig) => {
      provider = config;
    },
    registerCommand() {},
  } as unknown as ExtensionAPI);
  async function fire(event: string) {
    const payload = {
      reason: "threshold",
      signal: new AbortController().signal,
    };
    for (const handler of handlers.get(event) ?? [])
      await handler(payload, { hasUI: false });
  }

  type Request = {
    messages: Message[];
    controller: AbortController;
    hook: PromiseWithResolvers<undefined>;
    reply?: AssistantMessage;
  };
  const slots: (Request | undefined)[] = [];
  const lifecycle: Promise<void>[] = [];
  const track = (work: Promise<void>) => {
    work.catch(() => {});
    lifecycle.push(work);
  };

  function ask(slot: number, kind: string, b: number) {
    const batch = batches[b - 1];
    const messages: Message[] = batch
      ? [
          ...batch.messages,
          ...batch.delivered.map((_, i): Message => ({
            role: "toolResult",
            toolCallId: callName(b, i),
            toolName: "read",
            content: [{ type: "text", text: `result of ${callName(b, i)}` }],
            isError: false,
            timestamp: 2,
          })),
        ]
      : [];
    if (kind === "tools")
      messages.push({
        role: "system",
        content: "",
        timestamp: 3,
        toolsAdded: [{ ...tools[0]!, name: `extra_${b}` }],
      });
    else if (kind !== "results") messages.push(user(`${kind} ${b}`));
    const request: Request = {
      messages,
      controller: new AbortController(),
      hook: Promise.withResolvers(),
    };
    request.hook.promise.catch(() => {});
    slots[slot] = request;
    void provider!.streamSimple!(model, normalizeContext({ messages, tools }), {
      apiKey: "fake",
      sessionId: "session",
      timeoutMs: 600_000,
      signal: request.controller.signal,
      onPayload: () => request.hook.promise,
    })
      .result()
      .then((reply) => {
        request.reply = reply;
      });
  }

  let served = new Map<number, number>();
  async function perform([event, id, detail, b]: ModelState["last"]) {
    const run = runs[Number(id) - 1];
    switch (event) {
      case "Ask":
        if (detail === "user") await fire("before_agent_start");
        return ask(Number(id), String(detail), Number(b));
      case "Retry":
        return ask(Number(id), String(detail), Number(b));
      case "HookPasses":
        return slots[Number(id)]!.hook.resolve(undefined);
      case "HookFails":
        return slots[Number(id)]!.hook.reject(
          new Error("Cursor completion timed out."),
        );
      case "RunParks": {
        const delivered = Array<number>(detail ? ROLLOVER_AT : 1).fill(0);
        const batch = batches.push({ messages: [], delivered });
        for (const i of delivered.keys()) {
          const callId = callName(batch, i);
          void run!.start(callId);
          run!.calls.push(callId);
          run!.call(callId).then(
            (result) => {
              const text = JSON.stringify(result);
              if (!text.includes(`result of ${callId}"`))
                throw new Error(`${callId} received ${text}`);
              delivered[i]!++;
            },
            () => {},
          );
        }
        return;
      }
      case "RunFinishes":
        run!.cleanup.resolve("confirmed");
        return run!.terminal.resolve({ status: "finished", result: "done" });
      case "RunFails":
        if (detail === "running")
          return run!.terminal.reject(new Error("Premature close"));
        return run!.terminal.resolve({
          status: "error",
          error: { message: "Premature close" },
        });
      case "LateCall":
        return void run!.call(run!.calls.at(-1)!).catch(() => {});
      case "CleanupEnds":
        return run!.cleanup.resolve(String(detail));
      case "AbortRequest":
        return slots[Number(id)]!.controller.abort();
      case "AbortTools":
        return run!.controller.abort();
      case "SessionEvent":
        return track(
          fire(SESSION_EVENTS[sessionEvents++ % SESSION_EVENTS.length]!),
        );
      case "CompactionStarts":
        return track(fire("session_before_compact"));
      case "CompactionEnds":
        return track(fire("session_compact"));
      case "Launch":
      case "Init":
        return;
    }
    throw new Error(`Unknown event ${event}`);
  }

  function differences(before: ModelState, now: ModelState) {
    const found: string[] = [];
    const retryable: (string | undefined)[] = [];
    const expect = (what: string, model: unknown, code: unknown) => {
      if (String(model) !== String(code))
        found.push(`${what}: model ${model}, code ${code}`);
    };
    const opened = now.run.filter(({ phase }) => phase !== "unused");
    const outside = now.slot.filter(({ st }) => st === "outside").length;
    expect("Runs started", opened.length + outside, runs.length);
    opened.forEach(({ phase, sdk }, i) => {
      const run = runs[i];
      if (!run) return;
      const name = `Run ${i + 1}`;
      expect(
        `${name} being stopped`,
        phase === "cleaning",
        (run.cancelled || run.disposing) && !run.disposed,
      );
      expect(`${name} closed`, phase === "closed", run.disposed);
      if (phase !== "cleaning")
        expect(
          `${name} still runs in the SDK`,
          sdk === "running",
          run.status === "running",
        );
    });
    now.batches.forEach(({ run, delivered }, i) => {
      if (run)
        expect(
          `batch ${i + 1} returned to its Run`,
          delivered,
          [...new Set(batches[i]?.delivered)].join(" or "),
        );
    });
    now.slot.forEach(({ st }, i) => {
      const request = slots[i + 1];
      if (!request)
        return expect(`request ${i + 1} open`, st !== "idle", false);
      const { reply } = request;
      expect(`request ${i + 1} answered`, st === "idle", reply !== undefined);
      const [event] = now.last;
      const asked = event === "Ask" || event === "Retry";
      if (!reply || (before.slot[i]!.st === "idle" && !asked)) return;
      expect(
        `request ${i + 1} ends with`,
        event === "RunParks"
          ? "toolUse"
          : event === "RunFinishes"
            ? "stop"
            : "error",
        reply.stopReason === "aborted" ? "error" : reply.stopReason,
      );
      if (reply.stopReason === "toolUse")
        batches.at(-1)!.messages = [...request.messages, reply];
      if (isRetryableAssistantError(reply)) retryable.push(reply.errorMessage);
      slots[i + 1] = undefined;
    });
    const { kind } = now.retry;
    if (
      retryable.length
        ? kind === "none"
        : kind !== "none" && kind !== before.retry.kind
    )
      found.push(
        `Pi can retry: model ${kind}, code ${retryable.join() || "none"}`,
      );
    return found;
  }

  return {
    async step(before: ModelState, now: ModelState) {
      // The signal of the request that a Run serves also covers Pi's tools.
      for (const [i, { st, run }] of (
        before.slot as { st: string; run: number }[]
      ).entries())
        if (st === "running" && slots[i + 1])
          runs[run - 1]!.controller = slots[i + 1]!.controller;
      await perform(now.last);
      await settle();
    },
    differences,
    async close() {
      for (const run of runs) {
        run.terminal.resolve({ status: "finished", result: "done" });
        run.cleanup.resolve("confirmed");
      }
      for (const request of slots) {
        request?.controller.abort();
        request?.hook.resolve(undefined);
      }
      track(fire("session_shutdown"));
      await settle();
      for (const run of runs) run.cleanup.resolve("confirmed");
      await Promise.all(lifecycle);
      await settle();
    },
  };
}

/** Replay one path; return the first step where the code and the model differ. */
export async function replay(path: ModelState[]) {
  const world = openWorld();
  try {
    let before = path[0]!;
    for (const [i, now] of path.entries()) {
      if (i === 0) continue;
      await world.step(before, now);
      const urgent = now.slot.some(({ st }) => st === "ready");
      if (urgent) continue;
      // A Launch belongs to the event before it.
      const origin = now.last[0] === "Launch" ? path[i - 2]! : before;
      const found = world.differences(origin, now);
      if (found.length)
        return {
          steps: path.slice(1, i + 1).map(({ last }) => last.join(" ")),
          found,
        };
      before = now;
    }
  } finally {
    await world.close();
  }
}
