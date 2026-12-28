import type { ModelListItem, ModelSelection, ModelVariant } from "@cursor/sdk";
import type {
  Model,
  ModelsStoreEntry,
  ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { z } from "zod";

export const CURSOR_SDK_API = "cursor-sdk-api" as const;
export const CURSOR_SDK_PROVIDER = "cursor-sdk" as const;
export const CURSOR_SDK_BASE_URL = "https://api2.cursor.sh";

type CursorSdkModel = Model<typeof CURSOR_SDK_API>;

export class CatalogRefreshError extends Error {
  override name = "CatalogRefreshError";
}

export interface CatalogEntry {
  defaultSelection: ModelSelection;
  byThinking: Partial<Record<ModelThinkingLevel, ModelSelection>>;
}

export interface Catalog {
  models: CursorSdkModel[];
  entries: Map<string, CatalogEntry>;
  skipped: string[];
  autoListed: boolean;
}

export interface StoredCatalog extends ModelsStoreEntry {
  cursorSdkSelections: Record<string, CatalogEntry>;
  cursorSdkAutoOmitted?: boolean;
}

const blankThinkingLevels: Record<ModelThinkingLevel, null> = {
  off: null,
  minimal: null,
  low: null,
  medium: null,
  high: null,
  xhigh: null,
  max: null,
};
export const thinkingLevels: readonly ModelThinkingLevel[] = Object.keys(
  blankThinkingLevels,
) as ModelThinkingLevel[];
const effortIds = ["effort", "reasoning_effort", "reasoning"];

function thinkingLevel(
  axis: string | undefined,
  value: string | undefined,
): ModelThinkingLevel | undefined {
  if (axis === "thinking") {
    return value === "true" ? "high" : value === "false" ? "off" : undefined;
  }
  if (value === "none") return "off";
  if (value === "extra-high") return "xhigh";
  return thinkingLevels.find((level) => level === value);
}

function valueOf(
  variant: ModelVariant | undefined,
  id: string | undefined,
): string | undefined {
  return variant?.params.find((param) => param.id === id)?.value;
}

function buildItem(
  item: ModelListItem,
  sdkIds: Set<string>,
): Pick<Catalog, "models" | "entries"> {
  if (item.parameters?.length && !item.variants?.length) {
    throw new Error(`Parameterized model ${item.id} has no variants`);
  }
  const detectedEffortIds = effortIds.filter((id) =>
    item.variants?.some((variant) => valueOf(variant, id) !== undefined),
  );
  if (detectedEffortIds.length > 1) {
    throw new Error(`Ambiguous effort parameters for ${item.id}`);
  }
  const effortId = detectedEffortIds[0];
  const axis =
    effortId ??
    (item.variants?.some(
      (variant) => valueOf(variant, "thinking") !== undefined,
    )
      ? "thinking"
      : undefined);
  for (const variant of item.variants ?? []) {
    const { params } = variant;
    if (new Set(params.map((param) => param.id)).size !== params.length)
      throw new Error(`Duplicate parameter id for ${item.id}`);
    const value = valueOf(variant, axis);
    if (axis && thinkingLevel(axis, value) === undefined)
      throw new Error(
        `Unsupported ${axis} parameter ${JSON.stringify(value)} for ${item.id}`,
      );
  }
  const groups = Map.groupBy(item.variants ?? [], ({ isMaxMode, params }) =>
    JSON.stringify([
      isMaxMode === true,
      params
        .filter((param) => param.id !== axis)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(({ id, value }) => [id, value]),
    ]),
  );
  if (!groups.size) groups.set("opaque", []);
  const models: Catalog["models"] = [];
  const entries = new Map<string, CatalogEntry>();
  for (const variants of groups.values()) {
    const representative =
      variants.find((variant) => variant.isDefault) ?? variants[0];
    const selection = (variant: ModelVariant): ModelSelection => ({
      id: item.id,
      params: structuredClone(variant.params),
      maxMode: variant.isMaxMode === true,
    });
    const entry: CatalogEntry = {
      defaultSelection: representative
        ? selection(representative)
        : { id: item.id },
      byThinking: {},
    };
    const thinkingLevelMap: Record<ModelThinkingLevel, string | null> = {
      ...blankThinkingLevels,
    };
    for (const variant of variants) {
      const effort = valueOf(variant, axis);
      const level = thinkingLevel(axis, effort);
      if (level !== undefined) {
        if (
          thinkingLevelMap[level] !== null &&
          thinkingLevelMap[level] !== effort
        ) {
          throw new Error(`Ambiguous thinking route for ${item.id}: ${level}`);
        }
        entry.byThinking[level] = selection(variant);
        thinkingLevelMap[level] = effort!;
      }
    }
    const reasoning = Object.keys(entry.byThinking).length > 0;
    const context = valueOf(representative, "context");
    const match = context?.match(/^(\d+(?:\.\d+)?)(k|m)$/i);
    const fast = valueOf(representative, "fast") === "true";
    const thinking =
      valueOf(representative, "thinking") === "true" && Boolean(effortId);
    const extendedContext =
      context && !["200k", "272k", "300k"].includes(context.toLowerCase());
    let maxSuffix = "";
    if (representative?.isMaxMode && context?.toLowerCase() !== "1m") {
      maxSuffix =
        !effortId || /(^|-)max($|-)/i.test(item.id) ? "-max-mode" : "-max";
    }
    const id =
      item.id +
      (extendedContext ? `-${context.toLowerCase()}` : "") +
      maxSuffix +
      (thinking ? "-thinking" : "") +
      (fast ? "-fast" : "");
    if (entries.has(id) || (id !== item.id && sdkIds.has(id))) {
      throw new Error(`Model ID collision: ${id} (SDK model ${item.id})`);
    }
    const name = [
      item.displayName,
      extendedContext ? context.toUpperCase() : "",
      maxSuffix === "-max-mode" ? "Max Mode" : maxSuffix ? "Max" : "",
      thinking ? "Thinking" : "",
      fast ? "Fast" : "",
    ]
      .filter(Boolean)
      .join(" ");
    models.push({
      id,
      name,
      api: CURSOR_SDK_API,
      provider: CURSOR_SDK_PROVIDER,
      baseUrl: CURSOR_SDK_BASE_URL,
      reasoning,
      ...(reasoning ? { thinkingLevelMap } : {}),
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: match
        ? Number(match[1]) * (match[2]!.toLowerCase() === "k" ? 1000 : 1000000)
        : 64000,
      maxTokens: 8192,
    });
    entries.set(id, entry);
  }
  return { models, entries };
}

const emptyCatalog = (autoListed: boolean): Catalog => ({
  models: [],
  entries: new Map(),
  skipped: [],
  autoListed,
});

export function buildCatalog(items: ModelListItem[]): Catalog {
  const sdkIds = new Set(items.map((item) => item.id));
  const catalog = emptyCatalog(sdkIds.has("auto"));
  const accepted = new Map<string, ModelListItem>();
  const rejected = new Set<string>();
  for (const item of items) {
    if (rejected.has(item.id)) continue;
    const previous = accepted.get(item.id);
    if (!previous) {
      accepted.set(item.id, item);
      continue;
    }
    if (JSON.stringify(previous) !== JSON.stringify(item)) {
      accepted.delete(item.id);
      rejected.add(item.id);
      catalog.skipped.push(
        `Duplicate SDK model id with different data: ${item.id}`,
      );
    }
  }
  const candidates = new Map<string, ReturnType<typeof buildItem>>();
  const claimed = new Set<string>();
  const collisions = new Set<string>();
  for (const item of accepted.values()) {
    try {
      const candidate = buildItem(item, sdkIds);
      candidates.set(item.id, candidate);
      for (const id of candidate.entries.keys()) {
        if (claimed.has(id)) collisions.add(id);
        claimed.add(id);
      }
    } catch (error) {
      catalog.skipped.push(
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  for (const [sdkId, { models, entries }] of candidates) {
    const collision = [...entries.keys()].find((id) => collisions.has(id));
    if (collision !== undefined) {
      catalog.skipped.push(
        `Model ID collision: ${collision} (SDK model ${sdkId})`,
      );
      continue;
    }
    catalog.models.push(...models);
    for (const [id, entry] of entries) catalog.entries.set(id, entry);
  }
  return catalog;
}

export const fallbackCatalog = () =>
  buildCatalog([{ id: "auto", displayName: "Cursor Auto (SDK fallback)" }]);

export function ensureAuto(catalog: Catalog): Catalog {
  if (catalog.autoListed || catalog.entries.has("auto")) return catalog;
  const { models, entries } = fallbackCatalog();
  catalog.models.push(...models);
  for (const [id, entry] of entries) catalog.entries.set(id, entry);
  return catalog;
}

export function serializeSelections(
  catalog: Catalog,
): Record<string, CatalogEntry> {
  return Object.fromEntries(catalog.entries);
}

function knownThinkingLevels<T extends z.ZodType>(value: T) {
  const shape = thinkingLevels.map((level) => [level, value.optional()]);
  return z.object(
    Object.fromEntries(shape) as Record<ModelThinkingLevel, z.ZodOptional<T>>,
  );
}

const selectionSchema = z.object({
  id: z.string().min(1),
  params: z.array(z.object({ id: z.string(), value: z.string() })).optional(),
  maxMode: z.boolean().optional(),
});

const catalogEntrySchema = z.object({
  defaultSelection: selectionSchema,
  byThinking: knownThinkingLevels(selectionSchema),
});

const legacyCompatibleModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.literal("chat").optional(),
  reasoning: z.boolean(),
  thinkingLevelMap: knownThinkingLevels(z.string().nullable()).optional(),
  input: z.array(z.enum(["text", "image"])),
  cost: z.object({
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheWrite: z.number(),
  }),
  contextWindow: z.number(),
  maxTokens: z.number(),
});

const storedCatalogEnvelopeSchema = z.object({
  models: z.array(z.unknown()),
  cursorSdkSelections: z.record(z.string(), z.unknown()),
  cursorSdkAutoOmitted: z.unknown().optional(),
});

export function catalogFromStored(stored: unknown): Catalog | undefined {
  const record = storedCatalogEnvelopeSchema.safeParse(stored);
  if (!record.success) return undefined;
  const { models, cursorSdkSelections, cursorSdkAutoOmitted } = record.data;
  const catalog = emptyCatalog(
    cursorSdkAutoOmitted === true ||
      Object.hasOwn(cursorSdkSelections, "auto") ||
      models.some((row) => (row as { id?: unknown } | null)?.id === "auto"),
  );
  for (const row of models) {
    const model = legacyCompatibleModelSchema.safeParse(row);
    if (!model.success) continue;
    const entry = catalogEntrySchema.safeParse(
      cursorSdkSelections[model.data.id],
    );
    if (!entry.success) continue;
    catalog.models.push({
      ...model.data,
      api: CURSOR_SDK_API,
      provider: CURSOR_SDK_PROVIDER,
      baseUrl: CURSOR_SDK_BASE_URL,
    });
    catalog.entries.set(model.data.id, entry.data);
  }
  if (!catalog.models.length) return undefined;
  return ensureAuto(catalog);
}

export function resolveSelection(
  catalog: Catalog,
  modelId: string,
  thinking?: ModelThinkingLevel,
): ModelSelection {
  const entry = catalog.entries.get(modelId);
  if (!entry) throw new Error(`Unknown model: ${modelId}`);
  // Pi omits reasoning when Thinking is off.
  const selection =
    thinking === undefined || thinking === "off"
      ? (entry.byThinking.off ?? entry.defaultSelection)
      : entry.byThinking[thinking];
  if (!selection) throw new Error(`Unsupported thinking level: ${thinking}`);
  return structuredClone(selection);
}
