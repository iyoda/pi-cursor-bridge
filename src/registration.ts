import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { CURSOR_SDK_API, CURSOR_SDK_BASE_URL } from "./catalog.js";
import { checkToolLoop } from "./loop-guard.js";
import {
  createCursorSdkProvider,
  expiredKeyMessage,
  loginCursor,
  oauthName,
  type ProviderDependencies,
} from "./provider.js";

/** Register through Pi's compatibility overload until native registration can
 * preserve the extension's catalog and API-key configuration precedence. */
export function createCursorSdkRegistration(
  deps: ProviderDependencies,
): ProviderConfig {
  const provider = createCursorSdkProvider(deps, checkToolLoop);
  return {
    name: provider.name,
    api: CURSOR_SDK_API,
    baseUrl: CURSOR_SDK_BASE_URL,
    apiKey: "${CURSOR_API_KEY}",
    models: [...provider.getModels()],
    oauth: {
      name: oauthName,
      isSubscription: true,
      login: ({ signal, onAuth }) => loginCursor(deps, signal, onAuth),
      async refreshToken() {
        throw new Error(expiredKeyMessage);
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
