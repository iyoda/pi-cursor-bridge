import { RateLimitError, type ModelListItem } from "@cursor/sdk";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import {
  buildCatalog,
  CatalogRefreshError,
  catalogFromStored,
  ensureAuto,
  fallbackCatalog,
  serializeSelections,
  type Catalog,
  type StoredCatalog,
} from "./catalog.js";
import {
  rateLimitDetails,
  redact,
  resourceMessages,
  sdkFailure,
} from "./failures.js";

export interface CatalogSource {
  listModels(apiKey: string, signal: AbortSignal): Promise<ModelListItem[]>;
  noteOmitted?(count: number, details: readonly string[]): void;
}

function diagnostic(value: unknown, key: string, limit: number): string {
  return redact(value, key)
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
      " ",
    )
    .slice(0, limit);
}

export function createModelCatalog(source: CatalogSource) {
  let catalog = fallbackCatalog();

  async function refresh(context: RefreshModelsContext): Promise<void> {
    if (!context.allowNetwork) {
      const restored = catalogFromStored(context.stored);
      if (restored)
        await context.publish({
          update: () => {
            catalog = restored;
          },
        });
      return;
    }
    const { credential } = context;
    const apiKey =
      credential?.type === "oauth" ? credential.access : credential?.key;
    if (!apiKey) return;
    context.signal.throwIfAborted();
    let items: ModelListItem[];
    try {
      items = await source.listModels(apiKey, context.signal);
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof RateLimitError) {
        const { issue } = sdkFailure(error, 2048);
        const reason =
          issue && issue !== "quota"
            ? resourceMessages[issue]
            : "Cursor model listing rate limited.";
        const details = rateLimitDetails(error);
        throw new CatalogRefreshError(
          details ? `${reason} ${details}` : reason,
        );
      }
      throw new Error("Cursor SDK model listing failed.");
    }
    context.signal.throwIfAborted();
    let next: Catalog;
    try {
      next = buildCatalog(items);
      if (!next.models.length) {
        throw new Error(
          next.skipped.join(" ") ||
            "Cursor SDK returned an empty model catalog.",
        );
      }
      ensureAuto(next);
    } catch (error) {
      const detail = diagnostic(error, apiKey, 1000);
      throw new CatalogRefreshError(`Invalid Cursor model catalog: ${detail}`);
    }
    const persist: StoredCatalog = {
      models: next.models,
      checkedAt: Date.now(),
      cursorSdkSelections: serializeSelections(next),
      ...(!next.entries.has("auto") ? { cursorSdkAutoOmitted: true } : {}),
    };
    const published = await context.publish({
      persist,
      update: () => {
        catalog = next;
      },
    });
    if (published) {
      source.noteOmitted?.(
        next.skipped.length,
        next.skipped
          .slice(0, 3)
          .map((reason) => diagnostic(reason, apiKey, 160)),
      );
    }
  }

  return { current: () => catalog, refresh };
}
