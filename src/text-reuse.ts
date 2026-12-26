import { createHash } from "node:crypto";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { DEFAULT_CONFIG } from "./config.js";
import type { AgentOwner } from "./run-contract.js";
import type { buildPrompt } from "./prompt.js";

type Replay = ReturnType<typeof buildPrompt>;
type Entry = { owner: AgentOwner; key: string; history: string };

function singleText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const part = content[0];
  return part?.type === "text" && typeof part.text === "string"
    ? part.text
    : undefined;
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function discard(owner?: AgentOwner) {
  try {
    await owner?.dispose();
  } catch {
    // The owner queues its own workspace sweeps. Cleanup must not change a reply.
  }
}

export function createTextReuse(idleMs = DEFAULT_CONFIG.textAgentIdleMs) {
  let idle: Entry | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function takeIdle() {
    clearTimeout(timer);
    timer = undefined;
    const entry = idle;
    idle = undefined;
    return entry;
  }
  // Embedded hosts may dispose a session without a session_shutdown hook.
  // Keep the timer outside the lease so it cannot retain the full transcript.
  function publishIdle(entry: Entry) {
    idle = entry;
    timer = setTimeout(() => {
      if (idle === entry) void discard(takeIdle()?.owner);
    }, idleMs);
    timer.unref();
  }
  let generation = 0;
  let active = 0;
  let retireReservation: (() => Promise<void>) | undefined;

  async function clear() {
    generation++;
    const previous = takeIdle();
    await Promise.all([discard(previous?.owner), retireReservation?.()]);
  }

  function replayOnly() {
    active++;
    const cleanup = clear();
    return {
      delta: undefined,
      transport: undefined,
      async finish() {
        try {
          await cleanup;
        } finally {
          active--;
        }
      },
    };
  }

  return {
    clear,
    begin(input: {
      sessionId?: string;
      replay: Replay;
      context: TranscriptContext;
      model: { provider: string; id: string };
      identity: unknown;
    }) {
      if (active) return replayOnly();
      const { sessionId, replay, context, model, identity } = input;
      const latest = context.messages.at(-1);
      const prior = context.messages
        .filter((message) => message.role !== "system")
        .slice(0, -1);
      const text =
        latest?.role === "user" ? singleText(latest.content) : undefined;
      if (
        !sessionId ||
        !text?.trim() ||
        text.trimStart().startsWith("/") ||
        replay.tools.length ||
        !prior.every((message, i) => {
          if (i % 2 === 0)
            return (
              message.role === "user" &&
              singleText(message.content) !== undefined
            );
          return (
            message.role === "assistant" &&
            message.stopReason === "stop" &&
            message.provider === model.provider &&
            message.model === model.id &&
            message.content.some((part) => part.type === "text") &&
            message.content.every(
              (part) => part.type === "text" || part.type === "thinking",
            )
          );
        }) ||
        prior.length % 2 !== 0
      )
        return replayOnly();
      const key = fingerprint([sessionId, identity, replay.instructions]);
      const previous = idle;
      // Serialize the prior messages only once, before onPayload can mutate them.
      const priorJson = JSON.stringify(replay.transcript.slice(0, -1));
      const matches =
        previous?.key === key &&
        previous.history ===
          createHash("sha256").update(priorJson).digest("hex");
      const openTranscript =
        priorJson.slice(0, -1) +
        (prior.length ? "," : "") +
        JSON.stringify(replay.transcript.at(-1));
      takeIdle();
      active++;
      const epoch = generation;
      let available = previous?.owner;
      let retained: AgentOwner | undefined;
      let retirement: Promise<void> | undefined;
      const retire = () => {
        if (available) {
          const owner = available;
          available = undefined;
          retirement = discard(owner);
        }
        return retirement ?? Promise.resolve();
      };
      retireReservation = retire;
      const release = () => {
        retireReservation = undefined;
        active--;
      };
      return {
        delta: matches ? text : undefined,
        transport: {
          take() {
            if (matches && epoch !== generation)
              throw new Error(
                "Cursor text continuation was invalidated before sending.",
              );
            if (!matches) return undefined;
            const owner = available;
            available = undefined;
            return owner;
          },
          hold(owner: AgentOwner) {
            retained = owner;
          },
        },
        async finish(assistantContent?: unknown) {
          let ready = false;
          try {
            await retire();
            if (!retained || !assistantContent || epoch !== generation) return;
            const entry: Entry = {
              key,
              owner: retained,
              history: createHash("sha256")
                .update(openTranscript)
                .update(
                  `,${JSON.stringify({ role: "assistant", content: assistantContent })}]`,
                )
                .digest("hex"),
            };
            ready = true;
            // Commit in the provider's terminal-event turn, without an await on success.
            return (signal: AbortSignal): Promise<void> | undefined => {
              if (signal.aborted || epoch !== generation) {
                return discard(entry.owner).finally(release);
              }
              publishIdle(entry);
              release();
            };
          } finally {
            if (!ready) {
              await discard(retained);
              release();
            }
          }
        },
      };
    },
  };
}

export type TextReuse = ReturnType<typeof createTextReuse>;
