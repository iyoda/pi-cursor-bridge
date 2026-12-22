import {
  getCurrentSystemPrompt,
  getCurrentTools,
  type TranscriptContext,
} from "@earendil-works/pi-ai";

import { DEFAULT_CONFIG } from "./config.js";
const OMISSION =
  "\n[... historical tool output omitted from this request ...]\n";

// One UTF-16 unit takes at least one UTF-8 byte on average, so a
// bounded window covers the entire retained edge, even for ASCII.
function resultEdge(
  parts: readonly { text: string }[],
  fromEnd: boolean,
  limit: number,
) {
  let edge = "";
  for (let i = 0; i < parts.length; i++) {
    if (i) edge = fromEnd ? "\n" + edge : edge + "\n";
    const remaining = limit + 1 - edge.length;
    if (!remaining) break;
    const text = parts[fromEnd ? parts.length - 1 - i : i]!.text;
    edge = fromEnd
      ? text.slice(-remaining) + edge
      : edge + text.slice(0, remaining);
    if (edge.length > limit) break;
  }
  return edge;
}

function clipToolResult(
  parts: readonly { text: string }[],
  limit: number,
): string | undefined {
  const start = resultEdge(parts, false, limit);
  if (start.length <= limit && Buffer.byteLength(start) <= limit)
    return undefined;
  const first = Buffer.from(start);
  const last =
    start.length <= limit ? first : Buffer.from(resultEdge(parts, true, limit));
  const half = Math.floor((limit - Buffer.byteLength(OMISSION)) / 2);
  let head = half;
  let tail = last.length - half;
  // Never cut a UTF-8 code point in half.
  while ((first[head]! & 0xc0) === 0x80) head--;
  while ((last[tail]! & 0xc0) === 0x80) tail++;
  return (
    first.toString("utf8", 0, head) + OMISSION + last.toString("utf8", tail)
  );
}

export function buildPrompt(
  context: TranscriptContext,
  trimToolResults = false,
  toolResultLimit = DEFAULT_CONFIG.toolResultLimit,
) {
  const latestUser = trimToolResults
    ? context.messages.findLastIndex((message) => message.role === "user")
    : -1;
  // Steering can insert a user message before the model has seen a tool result.
  const completedTurn =
    latestUser < 0
      ? -1
      : context.messages.findLastIndex(
          (message, index) =>
            index < latestUser &&
            message.role === "assistant" &&
            message.stopReason === "stop",
        );
  for (const message of context.messages) {
    if (
      Array.isArray(message.content) &&
      message.content.some((part) => part.type === "image")
    ) {
      throw new Error(
        "This provider is text-only; image input and image tool results are not supported yet.",
      );
    }
  }
  return {
    instructions: getCurrentSystemPrompt(context.messages),
    transcript: context.messages.flatMap((message, index): unknown[] => {
      switch (message.role) {
        case "system":
          return [];
        case "user":
          return [{ role: message.role, content: message.content }];
        case "assistant":
          if (
            message.stopReason === "error" ||
            message.stopReason === "aborted"
          )
            return [];
          return [
            {
              role: message.role,
              content: message.content.flatMap((part): unknown[] => {
                if (part.type === "text")
                  return [{ type: "text", text: part.text }];
                if (part.type === "toolCall")
                  return [
                    {
                      type: "toolCall",
                      id: part.id,
                      name: part.name,
                      arguments: part.arguments,
                    },
                  ];
                return [];
              }),
            },
          ];
        case "toolResult": {
          const content = message.content;
          const clipped =
            index < completedTurn &&
            !message.isError &&
            content.every((part) => part.type === "text")
              ? clipToolResult(content, toolResultLimit)
              : undefined;
          return [
            {
              role: message.role,
              toolCallId: message.toolCallId,
              toolName: message.toolName,
              content:
                clipped === undefined
                  ? content
                  : [{ type: "text", text: clipped }],
              isError: message.isError,
            },
          ];
        }
      }
    }),
    tools: getCurrentTools(context.messages),
  };
}
