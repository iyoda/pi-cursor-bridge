import type { TranscriptContext } from "@earendil-works/pi-ai";
import { DEFAULT_CONFIG } from "./config.js";
import { hash, openTranscript, type Replay } from "./prompt.js";
import type { AgentOwner } from "./run-contract.js";

type Entry = { owner: AgentOwner; key: string; history: string };

function singleText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const part = content[0];
  return part?.type === "text" && typeof part.text === "string"
    ? part.text
    : undefined;
}

async function discard(owner?: AgentOwner) {
  try {
    await owner?.dispose();
  } catch {}
}

export function createTextReuse(idleMs = DEFAULT_CONFIG.textAgentIdleMs) {
  let idle: Entry | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let active = 0;
  let retireReservation: (() => Promise<void>) | undefined;
  function takeIdle() {
    clearTimeout(timer);
    timer = undefined;
    const entry = idle;
    idle = undefined;
    return entry;
  }
  // Embedded hosts may dispose a session without a session_shutdown hook.
  function publishIdle(entry: Entry) {
    idle = entry;
    timer = setTimeout(() => {
      if (idle === entry) void discard(takeIdle()?.owner);
    }, idleMs);
    timer.unref();
  }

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
    begin({
      sessionId,
      replay,
      context,
      model,
      identity,
    }: {
      sessionId?: string;
      replay: Replay;
      context: TranscriptContext;
      model: { provider: string; id: string };
      identity: unknown;
    }) {
      if (active || replay.tools.length) return replayOnly();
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
        prior.length % 2 !== 0 ||
        !prior.every((message, i) =>
          i % 2 === 0
            ? message.role === "user" &&
              singleText(message.content) !== undefined
            : message.role === "assistant" &&
              message.stopReason === "stop" &&
              message.provider === model.provider &&
              message.model === model.id &&
              message.content.some((part) => part.type === "text") &&
              message.content.every(
                (part) => part.type === "text" || part.type === "thinking",
              ),
        )
      )
        return replayOnly();
      const key = hash([sessionId, identity, replay.instructions]);
      const transcript = openTranscript(replay.transcript.slice(0, -1));
      const previous = takeIdle();
      const matches =
        previous?.key === key && previous.history === transcript.digest();
      transcript.append(replay.transcript.slice(-1));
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
      if (!matches) void retire();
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
            const history = transcript
              .append([{ role: "assistant", content: assistantContent }])
              .digest();
            const entry: Entry = { key, owner: retained, history };
            ready = true;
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
