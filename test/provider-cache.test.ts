import { describe, expect, it } from "vite-plus/test";
import { observePromptCache, partitionPrompt } from "../src/provider-cache/index";

describe("partitionPrompt", () => {
  it("keeps the stable prefix unchanged while incorporating current cursor and history", () => {
    const prefix = "Instructions\nStable context\n\n";
    const first = "Cursor: 1\nHistory: first";
    const second = "Cursor: 2\nHistory: second";

    expect(partitionPrompt(prefix, first)).toEqual({ stablePrefix: prefix, liveSuffix: first });
    expect(partitionPrompt(prefix, second)).toEqual({ stablePrefix: prefix, liveSuffix: second });
    expect(partitionPrompt(prefix, first)).not.toEqual(partitionPrompt(prefix, second));
  });

  it("preserves caller-supplied boundaries and empty sections", () => {
    expect(partitionPrompt(" a\n", "\tb ")).toEqual({ stablePrefix: " a\n", liveSuffix: "\tb " });
    expect(partitionPrompt("", "live")).toEqual({ stablePrefix: "", liveSuffix: "live" });
    expect(partitionPrompt("stable", "")).toEqual({ stablePrefix: "stable", liveSuffix: "" });
    expect(partitionPrompt("", "")).toEqual({ stablePrefix: "", liveSuffix: "" });
  });
});

describe("observePromptCache", () => {
  it("reports a hit only for a positive provider-reported cached token count", () => {
    expect(observePromptCache({ cachedInputTokens: 1 })).toBe("hit");
    expect(observePromptCache({ cachedInputTokens: Number.MAX_SAFE_INTEGER })).toBe("hit");
  });

  it("reports a miss for a provider-reported zero", () => {
    expect(observePromptCache({ cachedInputTokens: 0 })).toBe("miss");
  });

  it("reports unknown when the provider omits a usable count", () => {
    expect(observePromptCache(undefined)).toBe("unknown");
    expect(observePromptCache({ inputTokens: 5000 })).toBe("unknown");
    for (const cachedInputTokens of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(observePromptCache({ cachedInputTokens })).toBe("unknown");
    }
  });
});
