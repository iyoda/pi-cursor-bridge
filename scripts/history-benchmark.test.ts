// Offline, synthetic Pi messages only. No SDK Agent, credentials, model lookup or I/O.
import {
  normalizeContext,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { it, expect } from "vitest";
import { createAttemptObserver } from "../src/attempt-observer.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { createParkLoop } from "../src/park-loop.js";
import { createCursorSdkRegistration } from "../src/registration.js";
import { createTextReuse } from "../src/text-reuse.js";
import { createToolCapture } from "../src/tool-capture.js";
import { emptyUsage } from "../src/usage.js";

const model = {
  id: "auto",
  api: "cursor-sdk-api",
  provider: "cursor-sdk",
} as Model<"cursor-sdk-api">;
const tools = Array.from({ length: 16 }, (_, i) => ({
  name: `mock_${i}`,
  description: "synthetic",
  parameters: {
    type: "object",
    properties: {
      index: { type: "integer", description: "field ".repeat(64) },
    },
  },
}));
const call = (index: number) => ({
  name: "mock_0",
  id: `call-${index}`,
  arguments: { index },
});
const result = (index: number, text: string) => ({
  role: "toolResult" as const,
  toolName: "mock_0",
  toolCallId: call(index).id,
  isError: false,
  timestamp: 0,
  content: [{ type: "text" as const, text }],
});
const user = { role: "user" as const, content: "synthetic task", timestamp: 0 };
function history(count: number) {
  const messages: TranscriptContext["messages"] = [];
  const assistant = {
    role: "assistant" as const,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    timestamp: 0,
  };
  for (let i = -count; i < 0; i++)
    messages.push(
      user,
      {
        ...assistant,
        stopReason: "toolUse",
        content: [{ type: "toolCall", ...call(i) }],
      },
      result(i, `historical ${i}:` + "履歴🙂\n".repeat(2048)),
      {
        ...assistant,
        stopReason: "stop",
        content: [{ type: "text", text: "done" }],
      },
    );
  messages.push(user);
  return messages;
}
function meter() {
  const times: number[] = [];
  let cpuUs = 0,
    peakHeap = 0;
  return {
    start() {
      const cpu = process.cpuUsage();
      const start = performance.now();
      return () => {
        times.push(performance.now() - start);
        const delta = process.cpuUsage(cpu);
        cpuUs += delta.user + delta.system;
        peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
      };
    },
    report() {
      times.sort((a, b) => a - b);
      const at = (p: number) =>
        Number(times[Math.ceil(times.length * p) - 1]!.toFixed(3));
      return {
        n: times.length,
        p50Ms: at(0.5),
        p95Ms: at(0.95),
        cpuMs: cpuUs / 1000,
        peakHeapMiB: Number((peakHeap / 2 ** 20).toFixed(2)),
      };
    },
  };
}

it.each([0, 8, 64])(
  "measures park preparation with %i completed turns",
  async (count) => {
    const resume = meter();
    let sends = 0,
      delivered = 0;
    const provider = createCursorSdkRegistration({
      parkLoop: createParkLoop(true),
      textReuse: createTextReuse(),
      savings: DEFAULT_CONFIG,
      listModels: async () => [],
      login: async () => {
        throw Error("offline");
      },
      async complete(req) {
        sends++;
        for (let i = 0; i < 24; i++) {
          const batch = await req.park!.pause([call(i)], "", false);
          expect(batch).toMatchObject([
            { content: [{ type: "text", text: `value ${i}` }] },
          ]);
          delivered++;
        }
        return { text: "finished", calls: [] };
      },
    });
    for (let pass = 0; pass < 4; pass++) {
      const messages = history(count);
      for (let i = 0; i <= 24; i++) {
        const context = normalizeContext({ messages, tools });
        const stop = pass && i ? resume.start() : undefined;
        const answer = await provider.streamSimple!(model, context, {
          sessionId: "synthetic",
          apiKey: "offline",
          onPayload() {
            stop?.();
          },
        }).result();
        expect(answer.stopReason).toBe(i === 24 ? "stop" : "toolUse");
        if (i < 24) messages.push(answer, result(i, `value ${i}`));
      }
    }
    expect([sends, delivered]).toEqual([4, 96]);
    const report = resume.report();
    expect(report.n).toBe(72);
    console.log(
      JSON.stringify({ profile: "park", completedTurns: count, ...report }),
    );
  },
  30000,
);

it("measures SDK tool registration separately", () => {
  const capture = createToolCapture(
    { apiKey: "offline", model: { id: "auto" }, tools, prompt: "" },
    new AbortController().signal,
    createAttemptObserver({}),
    () => {},
  );
  const schema = meter();
  for (let i = 0; i < 600; i++) {
    const stop = i >= 100 ? schema.start() : undefined;
    const registered = capture.tools();
    stop?.();
    expect(Object.keys(registered)).toHaveLength(tools.length);
  }
  capture.close();
  console.log(JSON.stringify({ profile: "schema", ...schema.report() }));
});
