import { setImmediate as nextTurn } from "node:timers/promises";
import type { RunResult } from "@cursor/sdk";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import {
  model,
  never,
  observeWithPi,
  piRetries,
  range,
  tokens,
  type Turn,
  skipWaits,
} from "./kit.js";

skipWaits();

const secret = "PRIVATE 503 ECONNRESET id-";
const fails =
  (message = "") =>
  () =>
    Promise.reject(Error(`${message} ${secret}`));
const ends =
  (code: string, message = "") =>
  async (): Promise<Partial<RunResult>> => ({
    status: "error",
    error: { code, message: `${message} ${secret}` },
  });
const exhausted = (message: string) => ends("RESOURCE_EXHAUSTED", message);
const expectSafe = (errorMessage: string | undefined) => {
  expect(errorMessage).not.toMatch(/private|503|ECONNRESET|id-/i);
  expect(piRetries(errorMessage)).toBe(false);
};
async function say(turn: Turn) {
  await turn.think("synthetic");
  await turn.text("progress");
}
const batch = (id: string, width: number) =>
  `usage:${id}${"/start".repeat(width)}${"/call".repeat(width)}`;

it.each<
  [
    loss: string,
    during?: (turn: Turn) => unknown,
    end?: () => Promise<Partial<RunResult> | void>,
  ]
>([
  ["healthy"],
  ["ended", , async () => {}],
  ["ended/context", , ends("context_length_exceeded")],
  ["ended/high-load", , exhausted("High Load")],
  [
    "wait-rejected/provider-connection",
    ,
    fails("[Resource_Exhausted] Unable to reach the model provider"),
  ],
  ["wait-rejected/transport", , fails()],
  ["summary", () => ({ type: "summary", status: "completed" })],
  ["late-marker", (turn) => turn.play("start:19/finish")],
  ["late-call", (turn) => turn.play("call:18")],
  ["observer", fails()],
])("accounts for 6/6/6/1 when parked: %s", async (loss, during, end) => {
  const lost = loss !== "healthy";
  const interrupted = Promise.withResolvers<void>(),
    disposed = Promise.withResolvers<void>();
  await observeWithPi(
    {
      dispose: disposed.resolve,
      async *stream(turn) {
        if (turn.n) return;
        await interrupted.promise;
        const message = await during?.(turn);
        if (message) yield message;
      },
      async wait(turn) {
        if (turn.n) return { result: "fresh answer" };
        await turn.play(
          `say/say/${batch("a", 6)}/&/${batch("b", 6)}/&/say/${batch("c", 6)}/&/${batch("d", 1)}${end ? "/finish" : ""}`,
          { say: () => say(turn) },
        );
        if (!end) return { usage: tokens(400, 12, 40, 20, 8) };
        await interrupted.promise;
        return end();
      },
    },
    {
      async execute(n) {
        if (n !== 18) return "x".repeat(4200);
        interrupted.resolve();
        if (lost) await disposed.promise;
        await nextTurn();
        return "x".repeat(265);
      },
    },
    async ({ session, sdk, last, executed }) => {
      const replies = session.messages.filter((m) => m.role === "assistant");
      expect(sdk.count("send")).toBe(1);
      expect(executed).toEqual(range(19));
      expect(sdk.returned()).toEqual(range(lost ? 18 : 19));
      expect(last).toMatchObject({
        stopReason: lost ? "error" : "stop",
        usage: {
          totalTokens: 412,
          output: 12,
          cacheRead: 40,
          cacheWrite: 20,
          reasoning: 8,
        },
      });
      expect(replies.reduce((n, m) => n + m.usage.totalTokens, 0)).toBe(412);
      if (!lost) return;
      expect(last.errorMessage).toContain(`parked/${loss}`);
      expectSafe(last.errorMessage);
      await session.prompt("Summarize completed observations");
      expect(session.messages.at(-1)).toMatchObject({
        stopReason: "stop",
        content: [{ type: "text", text: "fresh answer" }],
      });
      expect(sdk.turns[1]!.prompt).toContain(
        "Summarize completed observations",
      );
      expect(sdk.count("send")).toBe(2);
      expect(executed).toHaveLength(19);
      expect(sdk.returned()).toEqual(range(18));
    },
  );
});

async function* summaries(events: string): AsyncGenerator<object> {
  for (const event of events.split("/")) {
    if (event === "tick") await nextTurn();
    else if (event === "hang") await never();
    else if (event === "fail") await fails()();
    else
      yield {
        type: "summary",
        agent_id: secret,
        run_id: secret,
        status: event === "fallback" ? "completed" : event,
        fallback: event === "fallback",
      };
  }
}
it.each<
  [
    label: string,
    failure?: string,
    options?: {
      trail?: string;
      summary?: string;
      end?: () => Promise<Partial<RunResult>>;
      total?: number;
      replaced?: boolean;
    },
  ]
>([
  ["a summary", , { summary: "completed" }],
  ["a summary in a new Run", , { replaced: true }],
  ["an open summary", "summary", { summary: "running" }],
  ["a fallback summary", "summary", { summary: "running/fallback" }],
  ["a failed summary", "summary", { summary: "running/error" }],
  ["a start", "summary", { trail: "say/summary/mcp:48" }],
  ["a start before the summary", "summary", { trail: "say/mcp:48/summary" }],
  ["a call", "summary", { trail: "say/summary/call:48" }],
  [
    "a call in a new Run",
    "summary",
    { trail: "say/summary/call:48", replaced: true },
  ],
  ["a listing", "summary", { trail: "say/summary/list:1" }],
  ["a partial call", "summary", { trail: "say/summary/part" }],
  ["an empty answer", "summary", { end: async () => ({ result: "" }) }],
  ["an observer failure", "observer", { summary: "fail" }],
  [
    "a late observer failure",
    "observer",
    { summary: "running/completed/tick/fail" },
  ],
  [
    "a stalled observer",
    "observer",
    {
      summary: "running/completed/hang",
      end: async () => ({ usage: tokens(200, 6) }),
      total: 206,
    },
  ],
  ["a transport failure", "transport", { trail: "say", end: fails() }],
  [
    "an access failure",
    "access",
    { trail: "say", end: ends("permission_denied") },
  ],
  ...[
    ["high-load", "High Load We're experiencing high demand right now."],
    ["provider-connection", "Unable to reach the model provider"],
    ["quota", "You've hit your usage limit."],
    ["resource-exhausted", "Error"],
  ].map(([category, message]): [string, string, object] => [
    category!,
    `continuation / awaiting-output / ${category}`,
    { trail: "", end: exhausted(message!) },
  ]),
])(
  "after Pi's results the SDK sends %s",
  async (
    _,
    failure,
    {
      trail = "say/summary",
      summary = "running/completed",
      end,
      total = 103,
      replaced = false,
    } = {},
  ) => {
    const summarizing = Promise.withResolvers<void>();
    const earlier = Number(replaced);
    await observeWithPi(
      {
        async *stream(turn) {
          if (turn.n < earlier) return;
          await summarizing.promise;
          yield* summaries(summary);
        },
        async wait(turn) {
          if (turn.n < earlier) return turn.play("usage/start:7/call:7");
          await turn.play(`${batch("a", 3)}/&/${trail}`, {
            say: () => say(turn),
            summary() {
              summarizing.resolve();
              return nextTurn();
            },
            part: () => turn.delta({ type: "partial-tool-call" }),
          });
          return {
            result: "progress done",
            usage: tokens(100, 3),
            ...(await end?.()),
          };
        },
      },
      {
        env: replaced
          ? {
              PI_CURSOR_SDK_ROLLOVER_AT: "1",
              PI_CURSOR_SDK_MAX_ROLLOVERS: "1",
            }
          : {},
      },
      ({ session, sdk, last, executed, usages, traces }) => {
        expect(executed).toEqual([...range(earlier, 7), ...range(3)]);
        expect(sdk.returned()).toEqual(range(3));
        expect(sdk.count("send")).toBe(1 + earlier);
        expect(sdk.count("dispose")).toBe(1 + earlier);
        expect(session.getSessionStats().tokens.total).toBe(
          total + 103 * earlier,
        );
        expect(last.stopReason).toBe(failure ? "error" : "stop");
        if (!failure) {
          expect(sdk.count("cancel")).toBe(earlier);
          expect(last.content).toContainEqual({
            type: "text",
            text: "progress done",
          });
          return;
        }
        expect(last.errorMessage).toContain(`${failure})`);
        expectSafe(last.errorMessage);
        const category = failure.split(" / ").at(-1);
        const [usage, attempt] = usages.at(-1)!;
        if (total !== 103) expect(usage.source).toBe("sdk-run");
        expect(attempt.failure!.category).toBe(category);
        expect(traces.at(-1)![0]).toMatchObject({ failure: { category } });
      },
    );
  },
);

it("answers when the user selects a Cursor model while another provider's tool runs", async () => {
  const other = { ...model, provider: "other", api: "other-api", id: "other" };
  let select: (() => Promise<unknown>) | undefined;
  await observeWithPi(
    { wait: (turn) => turn.play("start:7/call:7/&/finish") },
    {
      session: {
        model: other,
        customTools: [
          {
            name: "observe",
            label: "observe",
            description: "synthetic",
            parameters: Type.Object({ n: Type.Integer() }),
            async execute() {
              await select?.();
              select = undefined;
              return { content: [{ type: "text", text: "ok" }], details: {} };
            },
          },
        ],
      },
      extend(pi) {
        pi.registerProvider("other", {
          name: "Other",
          api: "other-api",
          baseUrl: "https://other.invalid",
          apiKey: "offline",
          models: [other],
          streamSimple() {
            const stream = createAssistantMessageEventStream();
            const message: AssistantMessage = {
              role: "assistant",
              api: other.api,
              provider: other.provider,
              model: other.id,
              content: [
                {
                  type: "toolCall",
                  id: "other-1",
                  name: "observe",
                  arguments: { n: 1 },
                },
              ],
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0,
                },
              },
              stopReason: "toolUse",
              timestamp: 1,
            };
            stream.push({ type: "done", reason: "toolUse", message });
            stream.end();
            return stream;
          },
        });
      },
      prepare(session) {
        select = () => session.setModel(model);
      },
    },
    ({ last, sdk, session }) => {
      expect(last.errorMessage).toBeUndefined();
      expect(last).toMatchObject({
        provider: "cursor-sdk",
        stopReason: "stop",
      });
      expect(
        session.messages.filter((m) => m.role === "toolResult"),
      ).toHaveLength(2);
      expect(sdk.returned()).toEqual([7]);
      expect(sdk.log).toEqual(["send", "dispose"]);
    },
  );
});

it("answers the next prompt after a tool ends the turn and the Run cannot be stopped", async () => {
  await observeWithPi(
    {
      cancel() {},
      wait: (turn) =>
        turn.n ? Promise.resolve() : turn.play("start:0/call:0/&/finish"),
    },
    {
      session: {
        customTools: [
          {
            name: "observe",
            label: "observe",
            description: "synthetic",
            parameters: Type.Object({ n: Type.Integer() }),
            execute: async () => ({
              content: [{ type: "text", text: "ok" }],
              details: {},
              terminate: true,
            }),
          },
        ],
      },
    },
    async ({ session, sdk }) => {
      expect(session.messages.at(-1)!.role).toBe("toolResult");
      expect(sdk.log).toEqual(["send", "cancel", "dispose"]);
      await session.prompt("Continue");
      expect(session.messages.at(-1)).toMatchObject({ stopReason: "stop" });
      expect(sdk.count("send")).toBe(2);
    },
  );
});
