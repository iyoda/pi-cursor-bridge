import { createHash } from "node:crypto";
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  type TextContent,
  type ToolResultMessage,
  type TranscriptContext,
  type UserMessage,
} from "@earendil-works/pi-ai";

export const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function openTranscript(entries: readonly unknown[]) {
  const open = createHash("sha256").update("[");
  let separator = "";
  const transcript = {
    append(more: readonly unknown[]) {
      for (const entry of more) {
        open.update(separator + JSON.stringify(entry));
        separator = ",";
      }
      return transcript;
    },
    digest: () => open.copy().update("]").digest("hex"),
  };
  return transcript.append(entries);
}

export type Replay = ReturnType<typeof buildPrompt>;

const RECENT_RESULTS = 10;
const RECENT_BYTES = 65_536;
const OLD_OMISSION =
  "\n[... older tool output omitted from this request; if you need it and may call tools, fetch it again with a read-only call ...]\n";
const CURSOR_RESULT_BYTES = 40_000;
const CLIPPED_RESULT_BYTES = 52_000;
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

function clipEdges(
  parts: readonly { text: string }[],
  limit: number,
  omissionBytes: number,
) {
  const start = resultEdge(parts, false, limit);
  if (start.length <= limit && Buffer.byteLength(start) <= limit)
    return undefined;
  const first = Buffer.from(start);
  const last =
    start.length <= limit ? first : Buffer.from(resultEdge(parts, true, limit));
  const half = Math.floor((limit - omissionBytes) / 2);
  let head = half;
  let tail = last.length - half;
  while ((first[head]! & 0xc0) === 0x80) head--;
  while ((last[tail]! & 0xc0) === 0x80) tail++;
  return {
    start: first.toString("utf8", 0, head),
    end: last.toString("utf8", tail),
  };
}

const newlines = (text: string) => text.split("\n").length - 1;

function cursorOmission(bytes: number, from: number, to: number) {
  return `\n[... ${bytes} bytes omitted here to stay within 40,000 bytes: lines ${from}-${to}, counting from the first line of this output, not of a file; if you need them, fetch only that part with a read-only call, by byte range if a line is long ...]\n`;
}

export function fitCursorResult(
  content: TextContent[],
  reserved = 0,
): TextContent[] {
  const text = content.map((part) => part.text).join("\n\n");
  const bytes = Buffer.byteLength(text);
  if (bytes > CLIPPED_RESULT_BYTES) return content;
  const lines = newlines(text) + 1;
  const edges = clipEdges(
    [{ text }],
    CURSOR_RESULT_BYTES - reserved,
    Buffer.byteLength(cursorOmission(bytes, lines, lines)),
  );
  if (!edges) return content;
  const { start, end } = edges;
  const omission = cursorOmission(
    bytes - Buffer.byteLength(start) - Buffer.byteLength(end),
    newlines(start) + 1,
    lines - newlines(end),
  );
  return [{ type: "text", text: start + omission + end }];
}

export function shortenOldResults(
  transcript: Replay["transcript"],
  limit: number,
): Replay["transcript"] {
  const [answered = -1] = transcript
    .flatMap(({ role }, i) => (role === "assistant" ? [i] : []))
    .slice(-2);
  let results = 0;
  let bytes = 0;
  return transcript
    .toReversed()
    .map((entry, fromEnd) => {
      if (entry.role !== "toolResult") return entry;
      const recent = transcript.length - 1 - fromEnd > answered;
      if (recent || results < RECENT_RESULTS || bytes < RECENT_BYTES) {
        results++;
        for (const { text } of entry.content) bytes += Buffer.byteLength(text);
        return entry;
      }
      const edges = entry.isError
        ? undefined
        : clipEdges(entry.content, limit, Buffer.byteLength(OLD_OMISSION));
      if (!edges) return entry;
      const text = edges.start + OLD_OMISSION + edges.end;
      return { ...entry, content: [{ type: "text" as const, text }] };
    })
    .toReversed();
}

type Entry =
  | { role: "user"; content: UserMessage["content"] }
  | { role: "assistant"; content: unknown[] }
  | (Pick<ToolResultMessage, "role" | "toolCallId" | "toolName" | "isError"> & {
      content: TextContent[];
    });

export function buildPrompt(context: TranscriptContext) {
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
    transcript: context.messages.flatMap((message): Entry[] => {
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
        case "toolResult":
          return [
            {
              role: message.role,
              toolCallId: message.toolCallId,
              toolName: message.toolName,
              content: message.content.filter((part) => part.type === "text"),
              isError: message.isError,
            },
          ];
      }
    }),
    tools: getCurrentTools(context.messages),
  };
}
