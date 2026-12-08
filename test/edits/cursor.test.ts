import { describe, expect, it, vi } from "vite-plus/test";
import type { ContextFile } from "../../src/context";
import { generateCursorEdit, minimizeCursorEdit } from "../../src/edits";

const uri = "file:///workspace/main.ts";

function fixture(text: string, cursor = text.length, start = 0, window = text) {
  return {
    snapshot: { uri, text, cursor, selection: { start: cursor, end: cursor }, version: 7 },
    context: {
      active: { root: 0, path: "main.ts", text: window, start },
      cursor,
      selection: { start: cursor, end: cursor },
      diagnostics: [],
      related: [] as ContextFile[],
    },
    history: [],
  };
}

function provider(edit: unknown) {
  return {
    request: vi.fn().mockResolvedValue({ status: "completed", text: JSON.stringify({ edit }) }),
  };
}

describe("generateCursorEdit", () => {
  it("handles an active window ending in a newline", async () => {
    const service = provider({ anchor: "value", occurrence: 0, replacement: "result" });
    expect(await generateCursorEdit(fixture("value\n"), "typescript", service)).toMatchObject({
      status: "edit",
      edit: { start: 0, end: 5, text: "result" },
    });
  });

  it.each([
    ["😀", "😁"],
    ["a\r\n", "b\n"],
    ["a\n", "b\r\n"],
  ])(
    "preserves safe source and replacement boundaries when minimizing %j to %j",
    (expectedText, text) => {
      const edit = { uri, version: 7, start: 0, end: expectedText.length, expectedText, text };
      expect(minimizeCursorEdit(edit)).toEqual(edit);
    },
  );
  it("maps an anchored completion at the cursor to the original document", async () => {
    const service = provider({
      anchor: "const value = ",
      occurrence: 0,
      replacement: "const value = 42",
    });
    expect(await generateCursorEdit(fixture("const value = "), "typescript", service)).toEqual({
      status: "edit",
      edit: {
        uri,
        version: 7,
        start: 0,
        end: 14,
        expectedText: "const value = ",
        text: "const value = 42",
      },
    });
  });

  it("supports a replacement away from the cursor and overlapping anchor occurrences", async () => {
    expect(
      await generateCursorEdit(
        fixture("aaa\nend"),
        "typescript",
        provider({
          anchor: "aa",
          occurrence: 1,
          replacement: "b",
        }),
      ),
    ).toMatchObject({ status: "edit", edit: { start: 1, end: 3, expectedText: "aa", text: "b" } });
  });

  it("handles abstention and suppresses unchanged edits", async () => {
    expect(await generateCursorEdit(fixture("x"), "typescript", provider(null))).toEqual({
      status: "no_edit",
    });
    expect(
      await generateCursorEdit(
        fixture("x"),
        "typescript",
        provider({ anchor: "x", occurrence: 0, replacement: "x" }),
      ),
    ).toEqual({ status: "suppressed" });
  });

  it.each([
    { anchor: "secret", occurrence: 0, replacement: "other" },
    { anchor: "visible", occurrence: 1, replacement: "other" },
    { anchor: "", occurrence: 0, replacement: "other" },
    { anchor: "visible", occurrence: 0, replacement: "\ud800" },
  ])("rejects unresolved or unsafe edits", async (edit) => {
    expect(
      await generateCursorEdit(
        fixture("secret visible", 14, 7, "visible"),
        "typescript",
        provider(edit),
      ),
    ).toEqual({ status: "invalid" });
  });

  it.each([
    ["😀", "\ud83d"],
    ["a\r\nb", "\r"],
  ])("rejects an anchor that splits a character boundary", async (text, anchor) => {
    expect(
      await generateCursorEdit(
        fixture(text),
        "typescript",
        provider({ anchor, occurrence: 0, replacement: "x" }),
      ),
    ).toEqual({ status: "invalid" });
  });

  it("sends only the bounded active window", async () => {
    const request = vi.fn(async (_input: { input: unknown }) => ({
      status: "completed" as const,
      text: JSON.stringify({ edit: null }),
    }));
    expect(
      await generateCursorEdit(fixture("secret visible", 14, 7, "visible"), "typescript", {
        request,
      }),
    ).toEqual({ status: "no_edit" });
    expect(JSON.stringify(request.mock.calls[0]![0].input)).not.toContain("secret");
  });

  it("bounds a wide context at safe boundaries and maps an anchor back to the document", async () => {
    const prefix = "a".repeat(999) + "😀" + "b".repeat(23993) + "TARGET";
    const suffix = "c".repeat(7999) + "\r\n" + "d".repeat(1000);
    const text = prefix + suffix;
    const request = vi.fn(async (_input: { input: unknown }) => ({
      status: "completed" as const,
      text: JSON.stringify({ edit: { anchor: "TARGET", occurrence: 0, replacement: "RESULT" } }),
    }));
    expect(
      await generateCursorEdit(fixture(text, prefix.length), "typescript", { request }),
    ).toMatchObject({
      status: "edit",
      edit: {
        start: prefix.length - 6,
        end: prefix.length,
        expectedText: "TARGET",
        text: "RESULT",
      },
    });
    const input = JSON.parse(request.mock.calls[0]![0].input as string);
    expect(input.active.text.length).toBeLessThanOrEqual(32000);
    expect(input.active.text.startsWith("b")).toBe(true);
    expect(input.active.text.endsWith("c")).toBe(true);
    expect(input.active.text).not.toContain("😀");
    expect(input.active.text).not.toContain("\r");
  });

  it("propagates transport failure and cancellation", async () => {
    const service = { request: vi.fn().mockRejectedValue(new Error("offline")) };
    expect(await generateCursorEdit(fixture("x"), "typescript", service)).toEqual({
      status: "provider_failure",
      providerStatus: "transport_error",
    });
    const controller = new AbortController();
    controller.abort();
    expect(
      await generateCursorEdit(fixture("x"), "typescript", service, controller.signal),
    ).toEqual({
      status: "provider_failure",
      providerStatus: "cancelled",
    });
    expect(service.request).toHaveBeenCalledOnce();
  });

  it("rejects an invalid snapshot before contacting the provider", async () => {
    const request = fixture("x");
    request.snapshot.version = -1;
    const service = provider(null);

    expect(await generateCursorEdit(request, "typescript", service)).toEqual({ status: "invalid" });
    expect(service.request).not.toHaveBeenCalled();
  });

  it("forwards related excerpts and reports provider outcomes", async () => {
    const request = fixture("x");
    request.context.related.push({
      root: 1,
      path: "helper.ts",
      text: "export const value = 1;",
      start: 0,
    });
    const service = provider(null);

    expect(await generateCursorEdit(request, "typescript", service)).toEqual({ status: "no_edit" });
    expect(JSON.parse(service.request.mock.calls[0]![0].input as string).related).toEqual([
      { path: "helper.ts", text: "export const value = 1;" },
    ]);
    expect(
      await generateCursorEdit(fixture("x"), "typescript", {
        request: vi.fn().mockResolvedValue({ status: "busy" }),
      }),
    ).toEqual({ status: "provider_failure", providerStatus: "busy" });
  });

  it("reports cancellation if a provider aborts before returning or rejecting", async () => {
    const completedController = new AbortController();
    const completedService = {
      request: vi.fn(async () => {
        completedController.abort();
        return { status: "completed" as const, text: JSON.stringify({ edit: null }) };
      }),
    };
    expect(
      await generateCursorEdit(
        fixture("x"),
        "typescript",
        completedService,
        completedController.signal,
      ),
    ).toEqual({ status: "provider_failure", providerStatus: "cancelled" });

    const rejectedController = new AbortController();
    const rejectedService = {
      request: vi.fn(async () => {
        rejectedController.abort();
        throw new Error("aborted");
      }),
    };
    expect(
      await generateCursorEdit(
        fixture("x"),
        "typescript",
        rejectedService,
        rejectedController.signal,
      ),
    ).toEqual({ status: "provider_failure", providerStatus: "cancelled" });
  });
});
