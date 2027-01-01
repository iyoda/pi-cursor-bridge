import type { TokenUsage } from "@cursor/sdk";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { registerContextUsage } from "../src/context-usage.js";
import { addUsage, emptyUsage } from "../src/usage.js";
import { observeWithPi, tokens, usageEntries } from "./kit.js";

const contextWindow = 256000;
const keepRecentTokens = 4000;
const earlier = (input = 110000) => tokens(input, 3000, 82000, 4000, 1800);
const latest = (input = 69000) => tokens(input, 123, 60000, 400, 45);
const inPi = (usage: TokenUsage) => ({
  input: usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens,
  output: usage.outputTokens,
  cacheRead: usage.cacheReadTokens,
  cacheWrite: usage.cacheWriteTokens,
  reasoning: usage.reasoningTokens,
  totalTokens: usage.totalTokens,
});

it.each<
  [
    label: string,
    split: boolean,
    reasons: string[],
    options?: {
      first?: TokenUsage;
      last?: TokenUsage;
      calls?: TokenUsage[];
      reported?: false;
      threshold?: number;
    } & Parameters<typeof observeWithPi>[1],
  ]
>([
  ["a Run over the threshold", true, []],
  ["a Run over the window", true, [], { first: earlier(200000) }],
  ["a last call at the threshold", true, [], { threshold: 69123 }],
  [
    "a last call over the threshold",
    true,
    ["threshold"],
    { last: latest(199000) },
  ],
  ["a last call over the window", true, ["overflow"], { last: latest(269000) }],
  [
    "a listener that throws after another append",
    true,
    [],
    {
      prepare: (session) =>
        session.subscribe((event) => {
          if (event.type !== "entry_appended" || event.entry.type !== "usage")
            return;
          session.sessionManager.appendCustomEntry("listener", {});
          throw Error("listener failed");
        }),
    },
  ],
  ["splitting off", false, ["threshold"], { splitUsage: false }],
  ["no Run usage", false, [], { reported: false }],
  ["an unreported call", false, ["threshold"], { calls: [latest()] }],
  [
    "a call reported twice",
    false,
    ["threshold"],
    { calls: [earlier(), latest(), latest()] },
  ],
  ...(["cacheReadTokens", "outputTokens", "reasoningTokens"] as const).map(
    (bucket) =>
      [
        `other ${bucket} than the Run`,
        false,
        ["threshold"],
        {
          calls: [earlier(), { ...latest(), [bucket]: latest()[bucket]! - 1 }],
        },
      ] as [string, boolean, string[], object],
  ),
])(
  "reports usage to Pi with %s",
  async (
    _,
    split,
    reasons,
    {
      first = earlier(),
      last = latest(),
      calls = [first, last],
      reported = true,
      threshold = 180719,
      ...options
    } = {},
  ) => {
    const run = tokens(
      first.inputTokens + last.inputTokens,
      3123,
      142000,
      4400,
      1845,
    );
    const current = split ? last : run;
    const compactions: string[] = [];
    await observeWithPi(
      {
        async wait(turn) {
          for (const [i, call] of calls.entries())
            await turn.usage(i ? "last" : "first", call);
          return {
            result: "x".repeat(4 * (keepRecentTokens + 100)),
            usage: reported ? run : undefined,
          };
        },
      },
      {
        grok: true,
        splitUsage: true,
        session: {
          customTools: undefined,
          compaction: {
            enabled: true,
            reserveTokens: contextWindow - threshold,
            keepRecentTokens,
          },
        },
        extend: (pi) =>
          pi.on("session_before_compact", ({ reason }) => {
            compactions.push(reason);
            return { cancel: true };
          }),
        ...options,
      },
      ({ session, manager, sdk, usages }) => {
        const { model } = session;
        expect(model!.contextWindow).toBe(contextWindow);
        expect(sdk.count("send")).toBe(1);
        expect(compactions).toEqual(reasons);
        expect(usageEntries(manager)).toMatchObject(
          split
            ? [
                {
                  kind: "cursor-sdk-prior",
                  model: model!.id,
                  provider: model!.provider,
                  usage: inPi(first),
                },
              ]
            : [],
        );
        const { messages } = manager.buildSessionProjection();
        expect(messages.at(-1)).toMatchObject({
          role: "assistant",
          stopReason: "stop",
          usage: reported ? inPi(current) : { totalTokens: 0 },
        });
        if (!reported) return;
        expect(session.getContextUsage()!.tokens).toBe(current.totalTokens);
        const { reasoning, totalTokens: total, ...buckets } = inPi(run);
        expect(session.getSessionStats().tokens).toEqual({ ...buckets, total });
        const { inputTokens, outputTokens } = run;
        expect(usages[0]![0]).toMatchObject({
          source: "sdk-run",
          inputTokens,
          outputTokens,
        });
      },
    );
  },
);

type Receipt = { message: AssistantMessage; session?: string };
it.each<
  [
    label: string,
    appends: number,
    staged?: (receipt: Receipt) => void,
    ended?: (receipt: Receipt) => void,
  ]
>([
  ["a match", 1],
  ["a failed append", 1],
  ["no session", 0, (receipt) => delete receipt.session],
  ["a cost", 0, ({ message }) => (message.usage.cost.total = 1)],
  ...(["length", "aborted", "error"] as const).map(
    (reason): [string, number, (receipt: Receipt) => void] => [
      reason,
      0,
      ({ message }) => (message.stopReason = reason),
    ],
  ),
  ["another session", 0, , (receipt) => (receipt.session = "other")],
  ["another model", 0, , ({ message }) => (message.model = "other")],
  [
    "a cloned message",
    0,
    ,
    (receipt) => (receipt.message = structuredClone(receipt.message)),
  ],
  ["changed usage", 0, , ({ message }) => message.usage.output++],
])("requires one matching Pi receipt: %s", (label, appends, staged, ended) => {
  const usage = emptyUsage();
  addUsage(usage, tokens(179000, 3123, 142000, 4400, 1845));
  const receipt: Receipt = {
    message: {
      role: "assistant",
      api: "cursor-sdk-api",
      provider: "cursor-sdk",
      model: "auto",
      timestamp: 1,
      stopReason: "stop",
      usage,
      content: [],
    },
    session: "owner",
  };
  const on = vi.fn();
  const failed = label === "a failed append";
  const appendUsage = vi.fn(() => {
    if (failed) throw Error("not written");
  });
  const stage = registerContextUsage({
    on,
    appendUsage,
  } as unknown as ExtensionAPI)!;
  staged?.(receipt);
  stage(receipt.message, receipt.session, latest());
  expect(appendUsage).not.toHaveBeenCalled();
  expect(receipt.message.usage.totalTokens).toBe(182123);
  ended?.(receipt);
  const end = () =>
    on.mock.calls[0]![1](receipt, {
      sessionManager: {
        getSessionId: () => receipt.session,
        getEntries: () => [],
      },
    });
  const replaced = end();
  if (appends && !failed)
    expect(replaced.message.usage.totalTokens).toBe(69123);
  else expect(replaced).toBeUndefined();
  expect(end()).toBeUndefined();
  expect(appendUsage).toHaveBeenCalledTimes(appends);
});

it("does not split without Pi's usage API", () => {
  expect(registerContextUsage({} as ExtensionAPI)).toBeUndefined();
});
