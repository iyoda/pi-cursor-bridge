import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, normalizeContext } from "@earendil-works/pi-ai";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  buildPrompt,
  fitCursorResult,
  shortenOldResults,
} from "../src/prompt.js";
import {
  createCursorSdkProvider,
  type ProviderDependencies,
} from "../src/provider.js";
import type { CompletionRequest } from "../src/run-contract.js";
import { model, range, tool } from "./kit.js";

const big = "始🙂".repeat(5000) + "終";
const result = (toolCallId: string, isError = false, texts = [big]) => ({
  role: "toolResult" as const,
  toolName: "read",
  toolCallId,
  content: texts.map((text) => ({ type: "text" as const, text })),
  timestamp: 1,
  isError,
});
const user = { role: "user" as const, content: "continue", timestamp: 2 };
const answer = fauxAssistantMessage("previous response");
const newer = (count: number, bytes: number) =>
  range(count).map((n) => result(`newer-${n}`, false, ["x".repeat(bytes)]));
const context = normalizeContext({
  tools: [tool("read")],
  messages: [
    result("old"),
    result("error", true),
    answer,
    ...newer(10, 6554),
    answer,
    user,
  ],
});
async function request(
  savings?: ProviderDependencies["savings"],
  toolChoice?: "none",
) {
  const complete = vi.fn(async (_request: CompletionRequest) => ({
    calls: [],
    text: "Fixture answer.",
  }));
  const provider = createCursorSdkProvider({
    complete,
    listModels: async () => [],
    login: vi.fn(),
    savings,
    measurePayload: true,
  });
  const output = await provider
    .streamSimple(model, context, { apiKey: "test-placeholder", toolChoice })
    .result();
  expect(output.stopReason).toBe("stop");
  const sent = complete.mock.calls[0]![0];
  const { transcript, tools } = JSON.parse(
    sent.prompt.slice(0, sent.prompt.indexOf("\n")),
  ) as { transcript: ReturnType<typeof result>[]; tools: object[] };
  return {
    sent,
    tools,
    results: transcript.filter(({ role }) => role === "toolResult"),
  };
}

describe("Cursor usage savings", () => {
  const shortened = (
    messages: Parameters<typeof normalizeContext>[0]["messages"],
    limit = 4096,
  ) => {
    const { transcript } = buildPrompt(normalizeContext({ messages }));
    const sent = shortenOldResults(transcript, limit);
    expect(sent).toHaveLength(transcript.length);
    return sent.flatMap((entry, i) =>
      entry.role === "toolResult" && !isDeepStrictEqual(entry, transcript[i])
        ? [entry.toolCallId]
        : [],
    );
  };

  it.each([16384, 16385, 1000000])(
    "preserves multipart separators and ASCII boundaries of a %i byte result",
    (size) => {
      const marker =
        "\n[... older tool output omitted from this request; if you need it and may call tools, fetch it again with a read-only call ...]\n";
      const old = result("old", false, ["a", "x".repeat(size - 4), "b"]);
      const { transcript } = buildPrompt(
        normalizeContext({ messages: [old, ...newer(10, 6554), answer, user] }),
      );
      const room = 16384 - Buffer.byteLength(marker);
      const edge = "x".repeat(Math.floor(room / 2) - 2);
      const text = `a\n${edge}${marker}${edge}\nb`;
      expect(shortenOldResults(transcript, 16384)[0]).toMatchObject({
        content: size === 16384 ? old.content : [{ type: "text", text }],
      });
    },
  );

  it.each([1024, 8193, undefined])(
    "clips only old successful results to a limit of %s bytes",
    async (toolResultLimit) => {
      const full = await request();
      const trimmed = await request({ trimToolResults: true, toolResultLimit });
      expect(full.results.slice(0, 2)).toEqual(
        ["old", "error"].map((id) =>
          expect.objectContaining({
            toolCallId: id,
            content: result(id).content,
          }),
        ),
      );
      expect(trimmed.results.slice(1)).toEqual(full.results.slice(1));
      const { toolCallId, content } = trimmed.results[0]!;
      const { text } = content[0]!;
      const limit = toolResultLimit ?? 4096;
      expect(toolCallId).toBe("old");
      expect(text).toMatch(/^始🙂.*omitted.*終$/s);
      expect(text).not.toContain("�");
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(limit);
      expect(Buffer.byteLength(text)).toBeGreaterThan(limit - 9);
      expect(
        context.messages.find(({ role }) => role === "toolResult")?.content,
      ).toEqual(result("old").content);
      expect(trimmed.sent.promptBreakdown!.toolResultsBytes).toBeLessThan(
        full.sent.promptBreakdown!.toolResultsBytes,
      );
    },
  );

  it.each([
    ["ten newer results hold 64 KiB", newer(10, 6554), ["old"]],
    ["only nine newer results exist", newer(9, 8192), []],
    ["newer results hold less than 64 KiB", newer(12, 5461), []],
  ])("clips a result of the current turn when %s", (_, rest, expected) => {
    expect(shortened([user, result("old"), ...rest, answer])).toEqual(expected);
  });

  it.each([
    [40001, 0],
    [39999, 10],
    [52000, 0],
  ])("shortens a %i byte result with %i reserved bytes", (size, reserved) => {
    const { content } = result("sized", false, ["a", "x".repeat(size - 3)]);
    const [part, ...rest] = fitCursorResult(content, reserved);
    expect(rest).toEqual([]);
    expect(part!.text).toMatch(
      /^a\n\nx+\n\[\.\.\. \d+ bytes omitted here .*: lines 3-3, counting from .*\]\nx+$/,
    );
    const bytes = Buffer.byteLength(part!.text);
    expect(bytes).toBeLessThanOrEqual(40000 - reserved);
    expect(bytes).toBeGreaterThan(39980 - reserved);
  });

  it("names the bytes and lines missing from a shortened result", () => {
    const lines = range(1000).map((n) => `${n + 1}:${"字".repeat(15)}`);
    const text = lines.join("\n");
    const [part] = fitCursorResult([{ type: "text", text }]);
    const [, start, bytes, from, to, end] = part!.text.match(
      /^(.*)\n\[\.\.\. (\d+) bytes omitted here .*?: lines (\d+)-(\d+), counting from the first line of this output, not of a file.*?\]\n(.*)$/s,
    )!;
    expect(Number(bytes)).toBe(
      Buffer.byteLength(text) - Buffer.byteLength(start! + end!),
    );
    const missing = lines.slice(Number(from) - 1, Number(to)).join("\n");
    expect(text.startsWith(start!) && text.endsWith(end!)).toBe(true);
    expect(missing).toContain(text.slice(start!.length, -end!.length));
    expect(start!.split("\n")).toHaveLength(Number(from));
    expect(end!.split("\n")).toHaveLength(1001 - Number(to));
  });

  it.each([
    ["no parts", [], 0],
    ["an empty part", [""], 0],
    ["40,000 bytes", ["a", "x".repeat(39997)], 0],
    ["52,001 bytes", ["a", "x".repeat(51998)], 0],
    ["52,001 bytes and a note", ["a", "x".repeat(51998)], 500],
  ])("keeps a result of %s unchanged", (_, texts, reserved) => {
    const { content } = result("sized", false, texts);
    expect(fitCursorResult(content, reserved)).toEqual(content);
  });

  it("keeps the results of the last two batches", () => {
    const unseen = range(14).map((n) => result(`unseen-${n}`));
    expect(shortened([user, result("seen"), answer, ...unseen, user])).toEqual([
      "seen",
    ]);
    expect(
      shortened([
        user,
        result("seen"),
        answer,
        ...unseen,
        answer,
        result("held"),
        user,
      ]),
    ).toEqual(["seen"]);
  });

  it("keeps SDK tools intact while sending only names in the replay; none stays none", async () => {
    const full = await request();
    const compact = await request({ compactToolDefinitions: true });
    expect(full.tools).toEqual([tool("read")]);
    expect(compact.tools).toEqual([{ name: "read" }]);
    expect(compact.sent.tools).toEqual([tool("read")]);
    expect(compact.sent.promptBreakdown!.promptToolsBytes).toBeLessThan(
      full.sent.promptBreakdown!.promptToolsBytes,
    );
    const disabled = await request({ compactToolDefinitions: true }, "none");
    expect(disabled.tools).toEqual([]);
    expect(disabled.sent.tools).toEqual([]);
  });

  it("uses Pi's native retry and model-specific compaction settings", () => {
    const example = JSON.parse(
      readFileSync(
        new URL("../examples/cursor-budget-settings.json", import.meta.url),
        "utf8",
      ),
    );
    const settings = SettingsManager.inMemory(example);
    expect(settings.getRetrySettings()).toMatchObject({ maxRetries: 1 });
    expect(settings.getCompactionSettings(model)).toMatchObject({
      reserveTokens: 24000,
      keepRecentTokens: 12000,
    });
    expect(
      settings.getCompactionSettings({ id: "other", provider: "other" }),
    ).toEqual(SettingsManager.inMemory().getCompactionSettings());
    expect(example.retry).not.toHaveProperty("enabled");
  });
});
