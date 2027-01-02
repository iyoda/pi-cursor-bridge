import { existsSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import extension from "../src/index.js";
import {
  range,
  sorted,
  stubSdk,
  tokens,
  usageEntries,
  type Script,
  type fakeSdk,
} from "./kit.js";
import { withOfflinePiSession } from "./offline-session.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

type Options = {
  maxCalls?: string;
  deny?: boolean;
  textOnly?: boolean;
  during?(session: AgentSession): unknown;
};

async function withExtension(
  script: Script,
  { maxCalls, deny, textOnly, during }: Options,
  check: (pi: {
    session: AgentSession;
    sdk: ReturnType<typeof fakeSdk>;
    executed: number[];
  }) => Promise<void> | void,
) {
  for (const [name, value] of Object.entries({
    PARK_TOOL: "multi",
    REUSE_TEXT_AGENT: "1",
    SPLIT_USAGE: undefined,
    MAX_CALLS: maxCalls,
    MAX_ROLLOVERS: undefined,
    ROLLOVER_AT: undefined,
  }))
    vi.stubEnv(`PI_CURSOR_SDK_${name}`, value);
  const sdk = stubSdk({ store: (stored) => stored, ...script });
  const executed: number[] = [];
  await withOfflinePiSession(
    "pi-lifetime-",
    {
      complete: async () => {
        throw Error("unexpected fallback");
      },
      login: vi.fn(),
      listModels: async () => [],
    },
    async ({ runtime, start }) => {
      const { session } = await start({
        model: runtime.getModel("cursor-sdk", "auto")!,
        thinkingLevel: "off",
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
        extension(pi) {
          extension(pi);
          if (deny)
            pi.on("tool_call", () => ({ block: true, reason: "denied" }));
        },
        customTools: textOnly
          ? undefined
          : ["observe", "other"].map((name) => ({
              name,
              label: name,
              description: name,
              parameters: Type.Object({ n: Type.Integer() }),
              async execute(_, args) {
                const { n } = args as { n: number };
                sdk.log.push("execute");
                executed.push(n);
                return {
                  content: [{ type: "text", text: `seen-${n}.` }],
                  details: {},
                  terminate: (await during?.(session)) === true,
                };
              },
            })),
      });
      await session.prompt("Observe");
      await check({ session, sdk, executed });
      for (const { local } of sdk.agents)
        expect(existsSync(local!.cwd!)).toBe(false);
    },
  );
}

const retiredTokens = 103;
const once: Script = {
  async wait(turn) {
    if (!turn.n) await turn.play("usage/start/call");
  },
};
const failsAgain: Script = {
  ...once,
  send(turn) {
    if (turn.n) throw Error("connection reset by peer");
  },
};
const ignoresCancel: Script = { ...once, cancel() {} };
const steer = (session: AgentSession) => session.steer("adjust course");
const stopped = "send execute cancel dispose";
const replaced = `${stopped} send dispose`;
const lost = (errorMessage = "") => ({
  stopReason: "error",
  errorMessage: expect.stringContaining(errorMessage),
  usage: { totalTokens: retiredTokens },
});

it.each<
  [label: string, log: string, options: Options, last?: object, script?: Script]
>([
  ["a result", "send execute dispose", {}, { stopReason: "stop" }],
  ["a denied call", "send dispose", { deny: true }, { stopReason: "stop" }],
  [
    "a follow-up",
    "send execute dispose send dispose",
    { during: (session) => session.followUp("next task") },
    { stopReason: "stop" },
  ],
  ["an abort", stopped, { during: (session) => void session.abort() }],
  ["a result that ends the turn", stopped, { during: () => true }],
  ["an unconfirmed steer", stopped, { during: steer }, lost(), ignoresCancel],
  [
    "an unconfirmed rollover",
    stopped,
    { maxCalls: "1" },
    lost(),
    ignoresCancel,
  ],
  [
    "a failed steer",
    replaced,
    { during: steer },
    lost("steer / dispatch / transport"),
    failsAgain,
  ],
  [
    "a failed rollover",
    replaced,
    { maxCalls: "1" },
    lost("rollover / dispatch / transport"),
    failsAgain,
  ],
])("handles %s", (_, log, options, last = {}, script = once) =>
  withExtension(script, options, ({ session, sdk }) => {
    expect(sdk.log.join(" ")).toBe(log);
    expect(session.messages.at(-1)).toMatchObject(last);
  }),
);

it.each<[label: string, options: Options, prompt?: string, tools?: string[]]>([
  ["a rollover", { maxCalls: "1" }],
  ["a steer", { during: steer }, "adjust course"],
  [
    "losing all tools",
    { during: (session) => session.setActiveToolsByName([]) },
    ,
    [],
  ],
  [
    "getting other tools",
    { during: (session) => session.setActiveToolsByName(["other"]) },
    ,
    ["other"],
  ],
])(
  "sends the results to a new Run after %s",
  (_, options, prompt = "", tools = ["observe", "other"]) =>
    withExtension(
      {
        async wait(turn) {
          if (!turn.n) return turn.play("usage/start/call");
          for (const id of ["usage", "final"])
            await turn.usage(id, tokens(18000, 400, 17000, 30));
          return { usage: tokens(36000, 800, 34000, 60) };
        },
      },
      options,
      ({ session, sdk }) => {
        expect(sdk.log.join(" ")).toBe(replaced);
        const second = sdk.turns[1]!;
        expect(second.prompt).toContain("seen-0.");
        expect(second.prompt).toContain(prompt);
        expect(Object.keys(second.options.local!.customTools!)).toEqual(tools);
        expect(session.messages.at(-1)).toMatchObject({
          stopReason: "stop",
          usage: { totalTokens: 18400 },
        });
        expect(usageEntries(session.sessionManager)).toMatchObject([
          {
            kind: "cursor-sdk-prior",
            usage: { totalTokens: retiredTokens + 18400 },
          },
        ]);
        expect(session.getSessionStats().tokens.total).toBe(
          retiredTokens + 36800,
        );
      },
    ),
);

it("survives 50 steered turns", () =>
  withExtension(
    {
      async wait(turn) {
        if (turn.n % 2 === 0) await turn.play("usage/start/call");
      },
    },
    { during: steer },
    async ({ session, sdk }) => {
      for (let turn = 1; ; turn++) {
        expect(sdk.log.splice(0).join(" ")).toBe(replaced);
        expect(session.messages.at(-1)).toMatchObject({ stopReason: "stop" });
        if (turn === 50) break;
        await session.prompt(`Observe ${turn}`);
      }
      const paths = sdk.agents.map(({ local }) => local!.cwd);
      expect(new Set(paths).size).toBe(100);
      expect(usageEntries(session.sessionManager)).toHaveLength(50);
      expect(session.getSessionStats().tokens.total).toBe(50 * retiredTokens);
    },
  ));

const shutdown = { type: "session_shutdown", reason: "quit" } as const;
it.each([
  shutdown,
  { type: "reload" } as const,
  { type: "session_before_fork", entryId: "leaf", position: "at" } as const,
  { type: "session_before_switch", reason: "new" } as const,
])("disposes a kept Agent once on $type", (event) =>
  withExtension({}, { textOnly: true }, async ({ session, sdk }) => {
    expect(sdk.log).toEqual(["send"]);
    if (event.type === "reload") await session.reload();
    else await session.extensionRunner.emit(event);
    expect(sdk.log).toEqual(["send", "dispose"]);
    await session.extensionRunner.emit(shutdown);
    expect(sdk.log).toEqual(["send", "dispose"]);
  }),
);
it("starts a new Agent on another branch", () =>
  withExtension({}, { textOnly: true }, async ({ session, sdk }) => {
    const first = session.sessionManager.getLeafId()!;
    await session.prompt("side branch");
    expect(sdk.turns[1]!.prompt).toBe("side branch");
    await session.navigateTree(first);
    expect(sdk.log.join(" ")).toBe("send send dispose");
    await session.prompt("new branch");
    const { prompt } = sdk.turns[2]!;
    expect(prompt).toContain("Observe");
    expect(prompt).not.toContain("side branch");
    await session.extensionRunner.emit(shutdown);
    expect(sdk.log.join(" ")).toBe("send send dispose send dispose");
  }));

const batches = (...widths: number[]) =>
  widths
    .map((width) => "start/".repeat(width) + "call/".repeat(width) + "&/")
    .join("");
it.each<
  [
    label: string,
    trails: string[],
    resent: number,
    executed: number,
    returned: number[],
  ]
>([
  [
    "rolls over between batches",
    [
      batches(2, 6, 6, 12, 10),
      range(15, 36)
        .map((n) => `start:${n}/call:${n}/`)
        .join(""),
    ],
    36,
    51,
    [...range(26), ...range(15, 36)],
  ],
  [
    "collects 64 calls over many event-loop turns",
    ["start/".repeat(64) + "tick/tick/call/".repeat(64), ""],
    64,
    64,
    [],
  ],
  [
    "withholds a batch over the call limit",
    [batches(2, 6, 6, 51)],
    0,
    14,
    range(14),
  ],
])("%s", (_, trails, resent, count, returned) =>
  withExtension(
    { wait: (turn) => turn.play(trails[turn.n]!, { tick: nextTurn }) },
    {},
    ({ session, sdk, executed }) => {
      expect(session.messages.at(-1)).toMatchObject(
        resent
          ? { stopReason: "stop" }
          : {
              stopReason: "error",
              errorMessage: expect.stringContaining("PI_CURSOR_SDK_MAX_CALLS"),
            },
      );
      expect(sorted(executed)).toEqual(range(count));
      expect(sorted(sdk.returned())).toEqual(returned);
      expect(sdk.log.filter((e) => e !== "execute").join(" ")).toBe(
        `send cancel dispose${resent ? " send dispose" : ""}`,
      );
      for (const n of range(resent))
        expect(sdk.turns[1]!.prompt.split(`seen-${n}.`)).toHaveLength(2);
    },
  ),
);
