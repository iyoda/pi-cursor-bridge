import { afterEach, describe, expect, it, vi } from "vitest";
import { Cursor } from "@cursor/sdk";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ModelsRefreshResult } from "@earendil-works/pi-ai";
import extension from "../src/index.js";
import { withOfflinePiSession } from "./offline-session.js";
import { CatalogRefreshError } from "../src/catalog.js";

function refreshHarness() {
  const registerProvider = vi.fn<ExtensionAPI["registerProvider"]>();
  const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
  extension({
    registerProvider,
    registerCommand,
    on: vi.fn(),
  } as unknown as ExtensionAPI);
  const refreshModels = registerProvider.mock.calls[0]![1].refreshModels!;
  const handler = registerCommand.mock.calls[0]![1].handler;
  const publish = (accepted = true) =>
    refreshModels({
      credential: { type: "api_key", key: "test-key" },
      allowNetwork: true,
      signal: new AbortController().signal,
      async publish({ update }) {
        if (accepted) update?.();
        return accepted;
      },
    });
  async function run(refresh: () => Promise<ModelsRefreshResult>) {
    const notify = vi.fn();
    await handler("", {
      modelRegistry: { refresh },
      ui: { notify },
    } as unknown as Parameters<typeof handler>[1]);
    expect(notify).toHaveBeenCalledTimes(1);
    return notify.mock.calls[0]!;
  }
  return { publish, run };
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

const catalog = (...skipped: string[]) => [
  { id: "good", displayName: "Good" },
  ...skipped.map((id) => ({
    id,
    displayName: "Bad",
    parameters: [{ id: "effort", values: [{ value: "high" }] }],
  })),
];
const success = { errors: new Map(), aborted: false };

describe("Pi extension registration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("only warns about invalid setting names on TUI startup or reload", async () => {
    vi.stubEnv("PI_CURSOR_SDK_PARK_TOOL", "PRIVATE_VALUE");
    vi.stubEnv("PI_CURSOR_SDK_MAX_CALLS", "0");
    vi.stubEnv("PI_CURSOR_SDK_SUMMARY_THINKING", "PRIVATE_VALUE_LEVEL");
    const on = vi.fn();
    extension({
      on,
      registerCommand: vi.fn(),
      registerProvider: vi.fn(),
    } as unknown as ExtensionAPI);
    const notify = vi.fn();
    async function start(mode: string, reason: string, hasUI = true) {
      for (const [event, handler] of on.mock.calls) {
        if (event === "session_start")
          await handler(
            { reason },
            { mode, hasUI, ui: { notify, setStatus: vi.fn() } },
          );
      }
    }
    for (const mode of ["rpc", "json", "print"]) await start(mode, "startup");
    await start("tui", "startup", false);
    for (const reason of ["resume", "new", "fork"]) await start("tui", reason);
    expect(notify).not.toHaveBeenCalled();
    for (const reason of ["startup", "reload"]) await start("tui", reason);
    expect(notify).toHaveBeenCalledTimes(2);
    for (const [message, level] of notify.mock.calls) {
      expect(level).toBe("warning");
      expect(message).toContain("PI_CURSOR_SDK_PARK_TOOL");
      expect(message).toContain("PI_CURSOR_SDK_MAX_CALLS");
      expect(message).toContain("PI_CURSOR_SDK_SUMMARY_THINKING");
      expect(message).not.toContain("PRIVATE_VALUE");
    }
  });

  it.each([
    [
      new CatalogRefreshError("Invalid catalog: Model ID collision: example"),
      /Model ID collision.*Previous catalog retained/,
    ],
    [
      new Error("secret-network-response"),
      /Check authentication and connectivity/,
    ],
  ])(
    "shows catalog diagnostics without exposing raw network errors",
    async (error, expected) => {
      const { run } = refreshHarness();
      const notice = await run(async () => ({
        errors: new Map([["cursor-sdk", error]]),
        aborted: false,
      }));
      expect(notice).toEqual([expect.stringMatching(expected), "error"]);
      expect(notice[0]).not.toContain("secret-network-response");
    },
  );

  it.each([false, true])(
    "keeps concurrent omission notices separate (background discovery: %s)",
    async (background) => {
      const { run, publish } = refreshHarness();
      vi.spyOn(Cursor.models, "list")
        .mockResolvedValueOnce(catalog("first"))
        .mockResolvedValueOnce(catalog("second", "third", "fourth"))
        .mockResolvedValueOnce(catalog("background"));
      // Pi may still be refreshing availability after the catalog was published.
      const ready = gate();
      const release = gate();
      const first = run(async () => {
        await publish();
        ready.open();
        await release.wait;
        return success;
      });
      await ready.wait;
      const second = await run(async () => {
        await publish();
        return success;
      });
      if (background) await publish(); // Not part of either command.
      release.open();
      const firstNotice = await first;
      expect(firstNotice).toEqual([
        expect.stringMatching(
          /^Cursor SDK model catalog refreshed\. 1 SDK model ID omitted\..*first/,
        ),
        "warning",
      ]);
      expect(firstNotice[0]).not.toMatch(/second|background/);
      expect(second).toEqual([
        expect.stringMatching(
          /3 SDK model IDs omitted\..*second.*third.*fourth/,
        ),
        "warning",
      ]);
      expect(second[0]).not.toMatch(/first|background/);
    },
  );

  it("does not access the old command UI when Pi reloads during refresh", async () => {
    vi.spyOn(Cursor.models, "list").mockResolvedValue(catalog());
    await withOfflinePiSession(
      "pi-refresh-reload-",
      {
        login: vi.fn(),
        listModels: async () => [],
        complete: vi.fn(),
      },
      async ({ runtime, start }) => {
        const { session } = await start({
          model: runtime.getModel("cursor-sdk", "auto")!,
          extension,
        });
        const runner = session.extensionRunner;
        const ctx = runner.createCommandContext();
        const notify = vi.spyOn(ctx.ui, "notify");
        vi.spyOn(ctx.modelRegistry, "refresh").mockImplementationOnce(
          async () => {
            // reload invalidates the old context: even reading ctx.ui now throws.
            await session.reload();
            return success;
          },
        );
        await runner.getCommand("cursor-sdk-refresh")!.handler("", ctx);
        expect(session.extensionRunner).not.toBe(runner);
        expect(notify).not.toHaveBeenCalled();

        const fresh = session.extensionRunner.createCommandContext();
        const next = vi.spyOn(fresh.ui, "notify");
        vi.spyOn(fresh.modelRegistry, "refresh").mockResolvedValueOnce({
          ...success,
          aborted: true,
        });
        await session.extensionRunner
          .getCommand("cursor-sdk-refresh")!
          .handler("", fresh);
        expect(next).toHaveBeenCalledWith(
          "Cursor SDK model refresh cancelled.",
          "info",
        );
      },
    );
  });

  it("does not carry warnings into a clean refresh or override cancellation", async () => {
    const { run, publish } = refreshHarness();
    vi.spyOn(Cursor.models, "list")
      .mockResolvedValueOnce(catalog("omitted"))
      .mockResolvedValueOnce(catalog())
      .mockResolvedValueOnce(catalog("cancelled"));
    const refresh = (aborted = false) =>
      run(async () => {
        await publish();
        return { ...success, aborted };
      });
    expect((await refresh())[1]).toBe("warning");
    expect(await refresh()).toEqual([
      "Cursor SDK model catalog refreshed.",
      "info",
    ]);
    expect(await refresh(true)).toEqual([
      "Cursor SDK model refresh cancelled.",
      "info",
    ]);
  });

  it("does not report success for a superseded publication", async () => {
    const { run, publish } = refreshHarness();
    vi.spyOn(Cursor.models, "list").mockResolvedValue(catalog("unpublished"));
    const notice = await run(async () => {
      await publish(false);
      return success;
    });
    expect(notice).toEqual([
      "Cursor SDK model catalog was not updated.",
      "info",
    ]);
  });

  it("reports sanitized omissions and prioritizes a subsequent refresh error", async () => {
    vi.spyOn(Cursor.models, "list").mockResolvedValue([
      { id: "good", displayName: "Good" },
      {
        id: "bad-test-key\u001b\nmodel",
        displayName: "Bad",
        parameters: [{ id: "effort", values: [{ value: "high" }] }],
      },
      { id: "second", displayName: "One" },
      { id: "second", displayName: "Two" },
      { id: "third", displayName: "One" },
      { id: "third", displayName: "Two" },
      {
        id: "fourth",
        displayName: "Fourth",
        parameters: [{ id: "effort", values: [{ value: "high" }] }],
      },
    ]);
    const { run, publish } = refreshHarness();
    const [message, level] = await run(async () => {
      await publish();
      return success;
    });
    expect(level).toBe("warning");
    expect(message).toContain("4 SDK model IDs omitted.");
    expect(message).toContain(
      "Parameterized model bad-[REDACTED]  model has no variants",
    );
    expect(message).toContain(
      "Duplicate SDK model id with different data: second",
    );
    expect(message).toContain(
      "Duplicate SDK model id with different data: third",
    );
    expect(message).toContain("1 more omitted");
    expect(message).not.toContain("fourth");
    expect(message).not.toMatch(/test-key|\u001b|\n/);

    const failure = await run(async () => ({
      errors: new Map([
        ["cursor-sdk", new CatalogRefreshError("Invalid catalog: empty")],
      ]),
      aborted: false,
    }));
    expect(failure).toEqual([
      "Invalid catalog: empty Previous catalog retained.",
      "error",
    ]);
  });

  it("uses a distinct provider id without changing existing cursor providers", () => {
    const registerProvider = vi.fn();
    const registerCommand = vi.fn();
    extension({
      registerProvider,
      registerCommand,
      on: vi.fn(),
    } as unknown as ExtensionAPI);
    expect(registerProvider).toHaveBeenCalledTimes(1);
    expect(registerProvider).toHaveBeenCalledWith(
      "cursor-sdk",
      expect.objectContaining({ name: "Cursor SDK" }),
    );
    expect(registerCommand).toHaveBeenCalledWith(
      "cursor-sdk-refresh",
      expect.objectContaining({ handler: expect.any(Function) }),
    );
  });
});
