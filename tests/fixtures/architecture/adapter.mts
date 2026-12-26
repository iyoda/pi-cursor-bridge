import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Entry } from "./entry.js";
export interface Adapter {
  host: ExtensionAPI;
  owner: Entry;
}
