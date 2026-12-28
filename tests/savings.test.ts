import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, normalizeContext } from "@earendil-works/pi-ai";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { buildPrompt } from "../src/prompt.js";
import {
  createCursorSdkProvider,
  type ProviderDependencies,
} from "../src/provider.js";
import type { CompletionRequest } from "../src/run-contract.js";
import { model, tool } from "./kit.js";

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
const context = normalizeContext({
  tools: [tool("read")],
  messages: [
    result("old"),
    result("error", true),
    fauxAssistantMessage("previous response"),
    result("not-answered"),
    fauxAssistantMessage("previous response", { stopReason: "aborted" }),
    user,
    result("recent"),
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
  it.each([16384, 16385, 1000000])(
    "preserves multipart separators and ASCII boundaries of a %i byte result",
    (size) => {
      const marker =
        "\n[... historical tool output omitted from this request ...]\n";
      const old = result("old", false, ["a", "x".repeat(size - 4), "b"]);
      const { transcript } = buildPrompt(
        normalizeContext({
          messages: [old, fauxAssistantMessage("answer"), user],
        }),
        true,
      );
      const edge = "x".repeat((16384 - Buffer.byteLength(marker)) / 2 - 2);
      const text = `a\n${edge}${marker}${edge}\nb`;
      expect(transcript[0]).toMatchObject({
        content: size === 16384 ? old.content : [{ type: "text", text }],
      });
    },
  );

  it.each([1024, 8193, 16384, undefined])(
    "clips only old successful results to a limit of %s bytes",
    async (toolResultLimit) => {
      const full = await request();
      const trimmed = await request({ trimToolResults: true, toolResultLimit });
      expect(full.results).toEqual(
        ["old", "error", "not-answered", "recent"].map((id) =>
          expect.objectContaining({
            toolCallId: id,
            content: result(id).content,
          }),
        ),
      );
      expect(trimmed.results.slice(1)).toEqual(full.results.slice(1));
      const { toolCallId, content } = trimmed.results[0]!;
      const { text } = content[0]!;
      const limit = toolResultLimit ?? 16384;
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
