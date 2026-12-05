import { afterEach, describe, expect, it, vi } from "vitest";
import { configureCursorSdk } from "@cursor/sdk";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import cursorSdkExtension from "../src/index.js";

vi.mock("@cursor/sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cursor/sdk")>()),
  configureCursorSdk: vi.fn(),
}));

function load(): void {
  const pi = {
    on: vi.fn(),
    registerProvider: vi.fn(),
    registerCommand: vi.fn(),
  } as unknown as ExtensionAPI;
  cursorSdkExtension(pi);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(configureCursorSdk).mockReset();
});

describe("SDK diagnostic logs", () => {
  it("enables SDK-internal stderr diagnostics only with the opt-in flag", () => {
    vi.stubEnv("PI_CURSOR_SDK_DIAGNOSTIC_LOGS", "1");
    load();
    expect(configureCursorSdk).toHaveBeenCalledExactlyOnceWith({
      local: { diagnosticLogs: true },
    });
  });

  it.each([undefined, "0", "true"])(
    "leaves the SDK default untouched when the flag is %s",
    (flag) => {
      vi.stubEnv("PI_CURSOR_SDK_DIAGNOSTIC_LOGS", flag);
      vi.stubEnv("PI_CURSOR_SDK_TRACE", "1");
      load();
      expect(configureCursorSdk).not.toHaveBeenCalled();
    },
  );
});
