import { expect, it, vi } from "vitest";
import { runCompletion, type SendMetrics } from "../src/bridge.js";
import type { ProviderDependencies } from "../src/provider.js";
import { fakeSdk, never, range } from "./kit.js";
import { withOfflinePiSession } from "./offline-session.js";

const turns = 13;
const errorTurn = 1;
const isFollowUp = ({ n }: { n: number }) => n % 2 === 1;
const callId = (turn: number) => `benchmark-call-${turn}`;
const content = (turn: number) => [
  {
    type: "text" as const,
    text: `先${turn}:` + '結果🙂"\\\n'.repeat(2400) + ":末",
  },
];
const description = "説明🙂: 合成データの項目と制約。".repeat(24);
const definitions = range(8).map((index) => ({
  name: `synthetic_${index}`,
  description,
  parameters: {
    type: "object",
    properties: {
      turn: { type: "integer", description },
      filter: { type: "string", description },
    },
    required: ["turn"],
  },
}));
const customTools = definitions.map((definition) => ({
  ...definition,
  label: definition.name,
  async execute(_id: string, { turn }: { turn: number }) {
    return {
      content: content(turn),
      details: null,
      isError: turn === errorTurn,
    };
  },
}));

type Message = {
  role: string;
  toolCallId?: string;
  toolName?: string;
  content: { text: string }[];
  isError?: boolean;
};
type Replay = {
  instructions?: string;
  transcript: Message[];
  tools: { name: string }[];
};
const utf8 = (value: string) => Buffer.byteLength(value, "utf8");
const jsonBytes = (value: unknown) => utf8(JSON.stringify(value) ?? "");
const total = (values: number[]) => values.reduce((sum, n) => sum + n, 0);
const reporting = process.env.P2_SAVINGS_REPORT === "1";

async function measure(
  mode: string,
  savings: NonNullable<ProviderDependencies["savings"]>,
) {
  const metrics: SendMetrics[] = [];
  const usages: object[] = [];
  const sdk = fakeSdk({
    async send(sent) {
      if (isFollowUp(sent)) return sent.text("完了🙂");
      const turn = sent.n / 2;
      void sent.call("synthetic_0", { turn }, callId(turn));
      await sent.start(callId(turn));
    },
    wait: async (sent) =>
      isFollowUp(sent) ? { result: "完了🙂".repeat(500) } : never(),
  });
  await withOfflinePiSession(
    "pi-cursor-p2-",
    {
      savings,
      measurePayload: true,
      listModels: async () => [],
      login: vi.fn(),
      complete: (request) =>
        runCompletion(request, {
          createAgent: sdk.createAgent,
          noteSend: (sent) => metrics.push(sent),
          noteUsage: (usage, attempt) =>
            usages.push({
              event: "cursor-sdk-usage",
              ...usage,
              ...attempt,
              mode,
            }),
        }),
    },
    async ({ runtime, start }) => {
      const { session } = await start({
        model: runtime.getModel("cursor-sdk", "auto")!,
        thinkingLevel: "off",
        customTools,
        systemPrompt: "合成ケース。",
      });
      for (const turn of range(turns)) {
        await session.prompt(`手順${turn}: ${"合成会話🙂".repeat(500)}`);
        expect(session.messages.at(-1)).toMatchObject({
          role: "assistant",
          stopReason: "stop",
        });
      }
      expect(
        session.messages.filter(({ role }) => role === "toolResult"),
      ).toEqual(
        range(turns).map((turn) =>
          expect.objectContaining({
            toolCallId: callId(turn),
            isError: turn === errorTurn,
            content: content(turn),
          }),
        ),
      );
    },
  );

  expect(metrics).toHaveLength(turns * 2);
  expect(usages).toHaveLength(turns * 2);
  let previous = Buffer.alloc(0);
  let commonPrefixBytes = 0;
  for (const { n, prompt, options } of sdk.turns) {
    const newline = prompt.indexOf("\n");
    const json = prompt.slice(0, newline);
    const { instructions, transcript, tools } = JSON.parse(json) as Replay;
    const registered = options.local!.customTools!;
    const results = transcript.filter(({ role }) => role === "toolResult");
    const history = transcript.filter(({ role }) => role !== "toolResult");
    const parts = {
      instructionsBytes: jsonBytes(instructions),
      historyBytes: total(history.map(jsonBytes)),
      toolResultsBytes: total(results.map(jsonBytes)),
      promptToolsBytes: jsonBytes(tools),
    };
    const label = `${mode}: send ${n}`;
    expect(metrics[n], label).toEqual({
      promptBytes: utf8(prompt),
      promptBreakdown: {
        ...parts,
        harnessNotesBytes: utf8(prompt.slice(newline + 1)),
        framingBytes: utf8(json) + 1 - total(Object.values(parts)),
      },
      sdkCustomToolsJsonBytes: jsonBytes(registered),
      toolCount: definitions.length,
    });

    expect(tools, label).toEqual(
      savings.compactToolDefinitions
        ? definitions.map(({ name }) => ({ name }))
        : definitions,
    );
    for (const { name, description, parameters } of definitions)
      expect(registered[name], label).toEqual(
        expect.objectContaining({ description, inputSchema: parameters }),
      );

    const turn = Math.floor(n / 2);
    expect(results, label).toHaveLength(turn + Number(isFollowUp({ n })));
    for (const [index, result] of results.entries()) {
      expect(result, label).toMatchObject({
        toolCallId: callId(index),
        toolName: "synthetic_0",
        isError: index === errorTurn,
      });
      const recent = index >= results.length - 10;
      if (!savings.trimToolResults || recent || index === errorTurn) {
        expect(result.content, label).toEqual(content(index));
        continue;
      }
      const { text } = result.content[0]!;
      expect(text, label).toMatch(
        new RegExp(`^先${index}:.*older tool output omitted.*:末$`, "s"),
      );
      expect(text, label).not.toContain("�");
      expect(utf8(text), label).toBeLessThanOrEqual(8192);
    }

    const bytes = Buffer.from(prompt);
    let shared = 0;
    while (shared < previous.length && previous[shared] === bytes[shared])
      shared++;
    commonPrefixBytes += shared;
    previous = bytes;
  }

  if (reporting)
    for (const usage of usages) console.info(JSON.stringify(usage));
  const sum = (size: (sent: SendMetrics) => number) => total(metrics.map(size));
  return {
    attempts: metrics.length,
    promptBytes: sum((sent) => sent.promptBytes),
    historyBytes: sum((sent) => sent.promptBreakdown!.historyBytes),
    toolResultsBytes: sum((sent) => sent.promptBreakdown!.toolResultsBytes),
    promptToolsBytes: sum((sent) => sent.promptBreakdown!.promptToolsBytes),
    sdkCustomToolsJsonBytes: sum((sent) => sent.sdkCustomToolsJsonBytes),
    commonPrefixBytes,
  };
}

it("benchmarks independent replay savings at the offline SDK send boundary", async () => {
  const cap = { trimToolResults: true, toolResultLimit: 8192 };
  const names = { compactToolDefinitions: true };
  const baseline = await measure("baseline", {});
  const stablePrefix = await measure("stablePrefix", { stablePrefix: true });
  const oldResultsCap = await measure("oldResultsCap", cap);
  const compactSchema = await measure("compactSchema", names);
  const combined = await measure("combined", { ...cap, ...names });
  const saved = ({ promptBytes }: typeof baseline) =>
    baseline.promptBytes - promptBytes;

  expect(stablePrefix.commonPrefixBytes).toBeGreaterThan(
    baseline.commonPrefixBytes,
  );
  expect(stablePrefix).toEqual({
    ...baseline,
    commonPrefixBytes: stablePrefix.commonPrefixBytes,
  });
  for (const [variant, part] of [
    [oldResultsCap, "toolResultsBytes"],
    [compactSchema, "promptToolsBytes"],
  ] as const) {
    expect(saved(variant)).toBeGreaterThan(0);
    expect(variant).toEqual({
      ...baseline,
      promptBytes: variant.promptBytes,
      [part]: baseline[part] - saved(variant),
      commonPrefixBytes: variant.commonPrefixBytes,
    });
  }
  expect(saved(combined)).toBe(saved(oldResultsCap) + saved(compactSchema));

  if (reporting) {
    const report = (variant: typeof baseline) => ({
      ...variant,
      savedPromptBytes: saved(variant),
      savedPromptPercent: Number(
        ((100 * saved(variant)) / baseline.promptBytes).toFixed(2),
      ),
    });
    console.info(
      `P2_SAVINGS ${JSON.stringify({ baseline: report(baseline), stablePrefix: report(stablePrefix), oldResultsCap: report(oldResultsCap), compactSchema: report(compactSchema), combined: report(combined) })}`,
    );
  }
});
