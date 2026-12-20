import { isDeepStrictEqual } from "node:util";
import type { TranscriptContext } from "@earendil-works/pi-ai";

type Message = TranscriptContext["messages"][number];
type Result = Extract<Message, { role: "toolResult" }>;

// Walk only the active branch's contiguous suffix. Parallel results can arrive
// out of order; compare in call order, not by transient IDs or timestamps.
function recentBatches(
  messages: readonly Message[],
  provider: string,
  model: string,
) {
  const batches = [];
  let i = messages.length;
  while (batches.length < 5 && i > 0) {
    const results = new Map<string, Result>();
    let turn = messages[--i];
    while (turn) {
      // Replay omits failed replies. In particular, a previous pause must not
      // itself unlock another request on the same branch.
      if (
        !results.size &&
        turn.role === "assistant" &&
        turn.provider === provider &&
        turn.model === model &&
        (turn.stopReason === "error" || turn.stopReason === "aborted")
      ) {
        turn = messages[--i];
        continue;
      }
      if (turn.role !== "toolResult" && turn.role !== "system") break;
      if (turn.role === "system") {
        // Pi can attach a prompt section patch even when content is empty.
        const hasText =
          typeof turn.content === "string"
            ? turn.content.length > 0
            : turn.content.some((part) => part.text.length > 0);
        // Hidden tool declarations can leave an empty system message.
        if (hasText || Object.keys(turn.sections ?? {}).length) return batches;
      } else {
        if (results.has(turn.toolCallId)) return batches;
        results.set(turn.toolCallId, turn);
      }
      turn = messages[--i];
    }
    if (
      !results.size ||
      turn?.role !== "assistant" ||
      turn.stopReason !== "toolUse" ||
      turn.provider !== provider ||
      turn.model !== model
    )
      break;
    const batch = [];
    for (const call of turn.content) {
      if (call.type !== "toolCall") continue;
      const result = results.get(call.id);
      if (!result || result.toolName !== call.name) return batches;
      results.delete(call.id);
      batch.push({
        name: call.name,
        arguments: call.arguments,
        content: result.content,
        isError: result.isError,
      });
    }
    if (results.size) break;
    batches.push(batch);
  }
  return batches;
}

export function checkToolLoop(
  context: TranscriptContext,
  provider: string,
  model: string,
) {
  const batches = recentBatches(context.messages, provider, model);
  if (
    batches.length === 5 &&
    batches.every((batch) => isDeepStrictEqual(batch, batches[0]))
  ) {
    throw new Error(
      "Identical tool calls and results for 5 consecutive turns. Paused before the next Cursor request. Send a new instruction to continue.",
    );
  }
  const [latest, previous, earlier] = batches;
  if (
    latest &&
    previous &&
    earlier &&
    latest.some(
      (call) =>
        previous.some((other) => isDeepStrictEqual(call, other)) &&
        earlier.some((other) => isDeepStrictEqual(call, other)),
    )
  ) {
    return "A tool call returned the same result in three consecutive turns. Change approach: use the existing observation, or explain what blocks progress.\n";
  }
  return "";
}
