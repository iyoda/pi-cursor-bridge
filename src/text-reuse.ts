import type { TranscriptContext } from "@earendil-works/pi-ai";
import { answerText, remembers } from "./agent-memory.js";
import { abortAfter, untilAborted } from "./async.js";
import { DEFAULT_CONFIG } from "./config.js";
import { hash, openTranscript, type Replay } from "./prompt.js";
import type { AgentOwner } from "./run-contract.js";

const CHECK_WAIT_MS = 1000;
const INVALIDATED = "Cursor text continuation was invalidated before sending.";

type Entry = {
  owner: AgentOwner;
  key: string;
  history: string;
  /** What this Agent answered, one text per send. */
  answers: string[];
  /** Whether the SDK stored all of it. Unset while it is being read. */
  complete?: boolean;
  checked?: Promise<void>;
};

function singleText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const part = content[0];
  return part?.type === "text" && typeof part.text === "string"
    ? part.text
    : undefined;
}

export function createTextReuse(idleMs = DEFAULT_CONFIG.textAgentIdleMs) {
  let idle: Entry | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const disposing = new Set<Promise<void>>();
  let generation = 0;
  let events = 0;
  let active = 0;
  let retireReservation: (() => void) | undefined;
  /** Only a session event waits for this. The owner reports its own failures. */
  function discard(owner?: AgentOwner) {
    if (!owner) return;
    const disposal = Promise.resolve()
      .then(() => owner.dispose())
      .catch(() => {})
      .finally(() => disposing.delete(disposal));
    disposing.add(disposal);
  }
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
      if (idle === entry) discard(takeIdle()?.owner);
    }, idleMs);
    timer.unref();
    entry.checked = remembers(entry.owner, entry.answers).then((complete) => {
      entry.complete = complete;
      if (!complete && idle === entry) discard(takeIdle()?.owner);
    });
  }

  function invalidate() {
    generation++;
    discard(takeIdle()?.owner);
    retireReservation?.();
  }

  /** For session events. */
  async function clear() {
    events++;
    invalidate();
    await Promise.all(disposing);
  }

  function replayOnly() {
    active++;
    invalidate();
    return {
      checking: undefined,
      delta: undefined,
      transport: undefined,
      async finish() {
        active--;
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
      let reuse = matches && !!previous.complete;
      transcript.append(replay.transcript.slice(-1));
      active++;
      const epoch = generation;
      const eventsBefore = events;
      let available = previous?.owner;
      let retained: AgentOwner | undefined;
      const retire = () => {
        discard(available);
        available = undefined;
      };
      if (!matches) retire();
      retireReservation = retire;
      const release = () => {
        retireReservation = undefined;
        active--;
      };
      return {
        /** Set if `delta` depends on a check that has not ended yet. */
        checking:
          matches && !reuse
            ? async (signal: AbortSignal) => {
                const wait = abortAfter(CHECK_WAIT_MS, "Too slow.", signal);
                try {
                  await untilAborted(previous.checked!, wait.signal);
                } catch {
                  signal.throwIfAborted();
                } finally {
                  wait.clear();
                }
                if (events !== eventsBefore) throw new Error(INVALIDATED);
                reuse = !!previous.complete && epoch === generation;
                if (!reuse) retire();
              }
            : undefined,
        get delta() {
          return reuse ? text : undefined;
        },
        transport: {
          take() {
            if (reuse && epoch !== generation) throw new Error(INVALIDATED);
            if (!reuse) return undefined;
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
            retire();
            if (!retained || !assistantContent || epoch !== generation) return;
            const history = transcript
              .append([{ role: "assistant", content: assistantContent }])
              .digest();
            const answers = [
              ...(reuse ? previous!.answers : []),
              answerText(assistantContent),
            ];
            const entry: Entry = { key, owner: retained, history, answers };
            ready = true;
            return (signal: AbortSignal) => {
              if (signal.aborted || epoch !== generation) discard(entry.owner);
              else publishIdle(entry);
              release();
            };
          } finally {
            if (!ready) {
              discard(retained);
              release();
            }
          }
        },
      };
    },
  };
}

export type TextReuse = ReturnType<typeof createTextReuse>;
