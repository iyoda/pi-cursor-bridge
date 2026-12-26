// Deliberate type-only cycle for the source graph regression test.
import type { Adapter } from "./adapter.mjs";
export interface Entry {
  adapter: Adapter;
}
