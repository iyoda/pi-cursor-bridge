import {
  contentText,
  getCurrentSystemPrompt,
  getCurrentTools,
  type SimpleStreamOptions,
  type TranscriptContext,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { thinkingLevels, type CatalogEntry } from "./catalog.js";
import type { BridgeConfig } from "./config.js";

// Pi gives both halves of a split summary (and their retries) the same signal.
// No global "compacting" flag or matching on user-controlled prompt text.
export function createCompactionRoute(
  config: Pick<BridgeConfig, "summaryThinking" | "summaryTargetChars">,
) {
  let signals = new WeakSet<AbortSignal>();
  return {
    begin({ signal }: { signal: AbortSignal }) {
      signals.add(signal);
    },
    clear() {
      signals = new WeakSet();
    },
    matches(options?: SimpleStreamOptions) {
      return (
        !!options?.signal &&
        signals.has(options.signal) &&
        options.cacheRetention === "none"
      );
    },
    thinking(entry: CatalogEntry | undefined, current?: ModelThinkingLevel) {
      const limit = config.summaryThinking;
      if (limit === "inherit" || !current || !entry?.byThinking[limit])
        return current;
      return thinkingLevels.indexOf(current) > thinkingLevels.indexOf(limit)
        ? limit
        : current;
    },
    prompt({ messages }: TranscriptContext) {
      const [system, user] = messages;
      if (
        messages.length !== 2 ||
        system?.role !== "system" ||
        user?.role !== "user" ||
        getCurrentTools(messages).length ||
        (Array.isArray(user.content) &&
          user.content.some((part) => part.type !== "text"))
      )
        throw new Error(
          "Expected a text-only Pi compaction request without tools.",
        );
      const target = config.summaryTargetChars;
      // SDK limits are checked between calls, not within a final completion.
      // Reduce repetition at generation time; never slice a saved checkpoint.
      const guide = target
        ? `\n\nAim for at most ${target} characters in the summary. Merge duplicates and condense completed work rather than appending a running log. Preserve active requirements, constraints, decisions, blockers, exact references and completed actions that must not be repeated. Prefer a complete checkpoint over meeting the target.`
        : "";
      return `${getCurrentSystemPrompt(messages)}\n\n${contentText(user.content)}${guide}`;
    },
  };
}
