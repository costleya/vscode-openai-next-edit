import type { ProviderUsage } from "../provider";

export type PromptPartition = Readonly<{
  stablePrefix: string;
  liveSuffix: string;
}>;

/** Preserve the boundary between stable content and the current request. */
export function partitionPrompt(stablePrefix: string, liveSuffix: string): PromptPartition {
  return { stablePrefix, liveSuffix };
}

/** Interpret only cache usage reported by the provider. */
export function observePromptCache(usage: ProviderUsage | undefined): "hit" | "miss" | "unknown" {
  const cachedInputTokens = usage?.cachedInputTokens;
  if (typeof cachedInputTokens !== "number" || !Number.isSafeInteger(cachedInputTokens)) {
    return "unknown";
  }
  if (cachedInputTokens < 0) return "unknown";
  return cachedInputTokens === 0 ? "miss" : "hit";
}
