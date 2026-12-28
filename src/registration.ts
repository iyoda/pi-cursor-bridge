import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { CURSOR_SDK_API, CURSOR_SDK_BASE_URL } from "./catalog.js";
import { checkToolLoop } from "./loop-guard.js";
import {
  createCursorSdkProvider,
  type ProviderDependencies,
} from "./provider.js";

/** Register through Pi's compatibility overload until native registration can
 * preserve the extension's catalog and API-key configuration precedence. */
export function createCursorSdkRegistration(
  deps: ProviderDependencies,
): ProviderConfig {
  const provider = createCursorSdkProvider(deps, checkToolLoop);
  return {
    name: "Cursor SDK",
    api: CURSOR_SDK_API,
    baseUrl: CURSOR_SDK_BASE_URL,
    apiKey: "${CURSOR_API_KEY}",
    models: [...provider.getModels()],
    oauth: {
      name: "Cursor SDK (official browser login)",
      isSubscription: true,
      async login({ signal, onAuth }) {
        const { apiKey, apiKeyExpiresAtMs } = await deps.login({
          store: null,
          openBrowser: false,
          signal,
          apiKeyName: "pi-cursor-sdk",
          onLoginUrl: (url) =>
            onAuth({
              url,
              instructions:
                "Open this URL to create a Cursor SDK API key for Pi.",
            }),
        });
        return { access: apiKey, refresh: "", expires: apiKeyExpiresAtMs };
      },
      async refreshToken() {
        throw new Error(
          "Cursor SDK API key expired; run /login cursor-sdk again.",
        );
      },
      getApiKey: (credential) => credential.access,
    },
    async refreshModels(context) {
      await provider.refreshModels(context);
      return [...provider.getModels()];
    },
    streamSimple: provider.streamSimple,
  };
}
