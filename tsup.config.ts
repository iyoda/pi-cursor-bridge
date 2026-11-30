import { defineConfig } from "tsup";

export default defineConfig({
  entry: { "cursor-sdk-bridge/index": "src/index.ts" },
  format: ["esm"],
  dts: true,
  clean: true,
  external: [
    "@cursor/sdk",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-coding-agent",
  ],
});
