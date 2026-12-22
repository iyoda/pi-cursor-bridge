import { createHash } from "node:crypto";
import type { SDKCustomToolResult } from "@cursor/sdk";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import type {
  CapturedCall,
  CompletionRequest,
  CompletionResult,
} from "./bridge.js";
import type { buildPrompt } from "./prompt.js";

// One SDK send, bounded Pi-owned batches, one final answer. The SDK
// callback is never an executor. Only a matching Pi turn may settle it.
export interface ParkClient {
  multi: boolean;
  pause(
    calls: readonly CapturedCall[],
    text: string,
  ): Promise<SDKCustomToolResult[]>;
  invalidate(): void;
}
type Input = {
  note?: string;
  sessionId?: string;
  identity: unknown;
  context: TranscriptContext;
  replay: ReturnType<typeof buildPrompt>;
  model: { provider: string; id: string };
  enabled: boolean;
};
type Complete = (request: CompletionRequest) => Promise<CompletionResult>;
function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
// Pi can split visible text around thinking blocks. Capture stores one
// preamble, so join only the leading text, never text after a tool call.
function handoffHash(
  message: Extract<
    TranscriptContext["messages"][number],
    { role: "assistant" }
  >,
) {
  const content: unknown[] = [];
  let text = "";
  for (const part of message.content) {
    if (part.type === "thinking") continue;
    if (part.type === "text" && !content.length) {
      text += part.text;
      continue;
    }
    if (part.type !== "toolCall") return undefined;
    content.push({
      type: "toolCall",
      id: part.id,
      name: part.name,
      arguments: part.arguments,
    });
  }
  if (text) content.unshift({ type: "text", text });
  return hash({ role: "assistant", content });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const interrupted = () =>
  new Error(
    "Cursor tool continuation invalidated; automatic replay suppressed.",
  );

function start(
  key: string,
  history: string,
  multi: boolean,
  request: CompletionRequest,
  complete: Complete,
  release: () => void,
) {
  const controller = new AbortController();
  let turn = deferred<CompletionResult>();
  let result = deferred<SDKCustomToolResult[]>();
  let target = request;
  let expected: string | undefined;
  let pending: Pick<CapturedCall, "id" | "name">[] | undefined;
  let reserved = false;
  const invalidate = () => controller.abort(interrupted());
  const abort = () => controller.abort(target.signal?.reason);
  target.signal?.addEventListener("abort", abort, { once: true });
  const park: ParkClient = {
    invalidate,
    multi,
    pause(calls, text) {
      controller.signal.throwIfAborted();
      pending = calls.map(({ id, name }) => ({ id, name }));
      reserved = false;
      const content: unknown[] = text ? [{ type: "text", text }] : [];
      for (const call of calls)
        content.push({
          type: "toolCall",
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        });
      expected = hash({ role: "assistant", content });
      target.releaseIdle?.();
      turn.resolve({ calls: [...calls], text });
      return result.promise;
    },
  };
  // Keep the SDK deadline alive independently of either Pi stream. A timeout
  // or lifecycle event still reaches runCompletion's single cleanup owner.
  const final = Promise.resolve()
    .then(() =>
      complete({
        ...request,
        signal: controller.signal,
        park,
        onDelta: (event) => target.onDelta?.(event),
        refreshIdle: () => target.refreshIdle?.(),
        releaseIdle: () => target.releaseIdle?.(),
      }),
    )
    .finally(() => {
      pending = undefined;
      target.signal?.removeEventListener("abort", abort);
      release();
    });
  const initial = Promise.race([turn.promise, final]);
  async function stop() {
    invalidate();
    await final.catch(() => {});
  }
  return {
    initial,
    stop,
    match(input: Input, nextKey: string) {
      const { messages } = input.context;
      if (
        reserved ||
        controller.signal.aborted ||
        !pending ||
        key !== nextKey ||
        !input.enabled
      )
        return;
      const offset = -(pending.length + 1);
      const assistant = messages.at(offset);
      const transcript = input.replay.transcript;
      if (
        assistant?.role !== "assistant" ||
        assistant.provider !== input.model.provider ||
        assistant.model !== input.model.id ||
        assistant.stopReason !== "toolUse" ||
        hash(transcript.slice(0, offset)) !== history ||
        handoffHash(assistant) !== expected
      )
        return;
      // Results can arrive in completion order. Validate the whole set before
      // releasing any callback, and resolve in SDK capture order, never by position.
      const byId = new Map<
        string,
        { content: { type: "text"; text: string }[]; isError: boolean }
      >();
      for (const tool of messages.slice(-pending.length)) {
        if (
          tool.role !== "toolResult" ||
          byId.has(tool.toolCallId) ||
          !pending.some(
            (c) => c.id === tool.toolCallId && c.name === tool.toolName,
          ) ||
          !tool.content.every((p) => p.type === "text")
        )
          return;
        byId.set(tool.toolCallId, {
          content: tool.content.map((p) => ({
            type: "text" as const,
            text: p.text,
          })),
          isError: tool.isError,
        });
      }
      const batch = pending.map(({ id }) => ({ id, result: byId.get(id)! }));
      // Parked turns have no new prompt. Annotate a copy only after the
      // entire batch matches, before onPayload inspects the actual callback data.
      if (input.note) {
        const last = batch[batch.length - 1]!.result;
        last.content.push({ type: "text", text: input.note });
      }
      const delta = JSON.stringify(
        batch.length === 1 ? batch[0]!.result : batch,
      );
      const nextHistory = hash(transcript);
      reserved = true;
      return {
        delta,
        stop,
        async run(next: CompletionRequest) {
          if (
            controller.signal.aborted ||
            next.signal?.aborted ||
            next.prompt !== delta ||
            !pending
          )
            throw interrupted();
          pending = undefined;
          target.signal?.removeEventListener("abort", abort);
          target = next;
          target.signal?.addEventListener("abort", abort, { once: true });
          // Install the next consumer before waking the SDK. It can invoke
          // another tool synchronously in the first callback continuation.
          history = nextHistory;
          const previous = result;
          result = deferred<SDKCustomToolResult[]>();
          turn = deferred<CompletionResult>();
          const reply = Promise.race([turn.promise, final]);
          previous.resolve(batch.map((e) => e.result));
          try {
            return await reply;
          } catch (error) {
            throw new Error(
              "Cursor tool continuation failed; automatic replay suppressed.",
              { cause: error },
            );
          }
        },
      };
    },
  };
}

export function createParkLoop(multi = false) {
  let active: ReturnType<typeof start> | undefined;
  let epoch = 0;
  async function clear() {
    epoch++;
    await active?.stop();
  }
  return {
    multi,
    clear,
    prepare(input: Input) {
      const { sessionId, replay, identity, model } = input;
      if (!active && (!sessionId || !input.enabled || !replay.tools.length))
        return;
      const key = hash([
        sessionId,
        model.provider,
        model.id,
        identity,
        replay.instructions,
        replay.tools,
      ]);
      if (active) {
        const ticket = active.match(input, key);
        if (ticket) return ticket;
        // The provider awaits clear() before emitting its terminal error.
        throw interrupted();
      }
      const last = input.context.messages.at(-1);
      if (last?.role === "toolResult") throw interrupted();
      if (last?.role !== "user") return;
      const history = hash(replay.transcript);
      const generation = epoch;
      let owner: ReturnType<typeof start> | undefined;
      return {
        delta: undefined,
        stop: async () => {
          await owner?.stop();
        },
        run(request: CompletionRequest, complete: Complete) {
          if (active || generation !== epoch || request.signal?.aborted)
            throw interrupted();
          epoch++;
          owner = start(key, history, multi, request, complete, () => {
            if (active === owner) active = undefined;
          });
          active = owner;
          return owner.initial;
        },
      };
    },
  };
}
export type ParkLoop = ReturnType<typeof createParkLoop>;
