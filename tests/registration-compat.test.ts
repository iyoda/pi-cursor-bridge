import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cursor } from "@cursor/sdk";
import {
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import {
  ModelRuntime,
  type ExtensionAPI,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import extension from "../src/index.js";
import { stubSdk } from "./kit.js";

const id = "cursor-sdk";
const stale = {
  [id]: {
    api: "cursor-sdk-api",
    apiKey: "fixture-config-key",
    baseUrl: "https://fixture.invalid",
    models: [{ id: "stale-model", name: "Stale model" }],
  },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function withRuntime(
  providers: object,
  run: (
    runtime: ModelRuntime,
    credentials: InMemoryCredentialStore,
  ) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "pi-cursor-registration-"));
  try {
    const modelsPath = join(directory, "models.json");
    await writeFile(modelsPath, JSON.stringify({ providers }));
    vi.stubEnv("CURSOR_API_KEY", "fixture-env-key");
    vi.spyOn(Cursor.models, "list").mockResolvedValue([
      { id: "sdk-model", displayName: "SDK model" },
    ]);
    const credentials = new InMemoryCredentialStore();
    const runtime = await ModelRuntime.create({
      credentials,
      modelsPath,
      modelsStore: new InMemoryModelsStore(),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    extension({
      registerProvider(
        provider:
          string | Parameters<ModelRuntime["registerNativeProvider"]>[0],
        config?: ProviderConfig,
      ) {
        if (typeof provider === "string")
          runtime.registerProvider(provider, config!);
        else runtime.registerNativeProvider(provider);
      },
      on() {},
      registerCommand() {},
    } as unknown as ExtensionAPI);
    await run(runtime, credentials);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

it.each<[string, object, string, Parameters<typeof withRuntime>[1]]>([
  [
    "manually entered",
    {},
    "fixture-manual-key",
    async (runtime) => {
      const prompt = vi.fn(async () => "fixture-manual-key");
      await runtime.login(id, "api_key", { notify() {}, prompt });
      expect(prompt).toHaveBeenCalledWith(
        expect.objectContaining({ type: "secret" }),
      );
    },
  ],
  ["ambient", stale, "fixture-env-key", async () => {}],
  [
    "stored",
    stale,
    "fixture-stored-key",
    async (_runtime, credentials) => {
      await credentials.modify(id, async () => ({
        type: "api_key",
        key: "fixture-stored-key",
      }));
    },
  ],
])(
  "lists models and sends requests with the %s key",
  async (_source, providers, apiKey, authenticate) => {
    const sdk = stubSdk();
    await withRuntime(providers, async (runtime, credentials) => {
      await authenticate(runtime, credentials);
      const { errors } = await runtime.refresh({
        providers: [id],
        allowNetwork: true,
      });
      expect([...errors]).toEqual([]);
      expect(Cursor.models.list).toHaveBeenLastCalledWith({ apiKey });
      const reply = await runtime.completeSimple(
        runtime.getModel(id, "auto")!,
        { messages: [] },
      );
      expect(reply.stopReason).toBe("stop");
      expect(sdk.agents).toMatchObject([{ apiKey }]);
    });
  },
);

it("does not expose models.json rows absent from Cursor SDK routing", async () => {
  await withRuntime(stale, async (runtime) => {
    expect(runtime.getModel(id, "stale-model")).toBeUndefined();
    await runtime.refresh({ providers: [id], allowNetwork: true });
    expect((await runtime.getAvailable(id)).map(({ id }) => id)).toEqual([
      "sdk-model",
      "auto",
    ]);
  });
});
