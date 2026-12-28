import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  type ExtensionFactory,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  createCursorSdkProvider,
  type ProviderDependencies,
} from "../src/provider.js";
import { createCursorSdkRegistration } from "../src/registration.js";

type CreateSessionInput = NonNullable<Parameters<typeof createAgentSession>[0]>;
type StartedSession = {
  session: Awaited<ReturnType<typeof createAgentSession>>["session"];
  manager: ReturnType<typeof SessionManager.inMemory>;
};

export async function withOfflinePiSession(
  prefix: string,
  deps: ProviderDependencies,
  run: (context: {
    directory: string;
    runtime: ModelRuntime;
    start: (
      options: Pick<CreateSessionInput, "model" | "thinkingLevel"> & {
        extension?: ExtensionFactory;
        customTools?: CreateSessionInput["customTools"];
        systemPrompt?: string;
        compaction?: NonNullable<
          Parameters<typeof SettingsManager.inMemory>[0]
        >["compaction"];
        retry?: NonNullable<
          Parameters<typeof SettingsManager.inMemory>[0]
        >["retry"];
      },
    ) => Promise<StartedSession>;
  }) => Promise<void>,
  registration: "native" | "extension" = "native",
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  let dispose: (() => void) | undefined;
  try {
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("cursor-sdk", async () => ({
      type: "api_key",
      key: "offline-test-key",
    }));
    const runtime = await ModelRuntime.create({
      credentials,
      modelsPath: null,
      modelsStore: new InMemoryModelsStore(),
      refreshOnCreate: false,
    });
    if (registration === "extension")
      runtime.registerProvider("cursor-sdk", createCursorSdkRegistration(deps));
    else runtime.registerNativeProvider(createCursorSdkProvider(deps));
    await run({
      directory,
      runtime,
      async start(options) {
        if (dispose) throw new Error("Offline Pi session already started.");
        const settings = SettingsManager.inMemory({
          compaction: options.compaction ?? { enabled: false },
          retry: options.retry ?? { enabled: false },
        });
        const loader = new DefaultResourceLoader({
          cwd: directory,
          agentDir: directory,
          settingsManager: settings,
          noExtensions: true,
          extensionFactories: options.extension ? [options.extension] : [],
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          systemPrompt: options.systemPrompt ?? "Answer briefly.",
        });
        await loader.reload();
        const manager = SessionManager.inMemory(directory);
        const { session } = await createAgentSession({
          cwd: directory,
          agentDir: directory,
          modelRuntime: runtime,
          model: options.model,
          thinkingLevel: options.thinkingLevel,
          noTools: options.customTools ? "builtin" : "all",
          customTools: options.customTools,
          tools: options.customTools?.map((t) => t.name),
          settingsManager: settings,
          resourceLoader: loader,
          sessionManager: manager,
        });
        dispose = () => session.dispose();
        return { session, manager };
      },
    });
  } finally {
    dispose?.();
    await rm(directory, { recursive: true, force: true });
  }
}
