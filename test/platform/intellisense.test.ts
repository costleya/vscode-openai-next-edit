import type { TextDocument } from "vscode";
import { describe, expect, it, vi } from "vite-plus/test";
import { lookupIntelliSense } from "../../src/platform/intellisense";
import fixture from "../fixtures/intellisense/typescript.json";

describe("lookupIntelliSense", () => {
  const cursor = fixture.line.length;
  const position = { line: 0, character: cursor };
  const document = {
    uri: fixture.path,
    positionAt: () => position,
    lineAt: () => ({ text: fixture.line }),
    getWordRangeAtPosition: () => undefined,
  } as unknown as TextDocument;

  it("does not start a native lookup for a cancelled request", async () => {
    const executeCommand = vi.fn();
    const controller = new AbortController();
    controller.abort();
    await expect(
      lookupIntelliSense({ executeCommand }, document, cursor, controller.signal),
    ).resolves.toEqual([]);
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it("ignores a missing or unsupported native list", async () => {
    const executeCommand = vi.fn().mockResolvedValue({ items: "not a completion list" });
    await expect(
      lookupIntelliSense({ executeCommand }, document, cursor, new AbortController().signal),
    ).resolves.toEqual([]);
  });

  it.each([
    ["times out", "resolves"],
    ["is cancelled", "rejects"],
  ] as const)(
    "avoids duplicate native commands after a wait %s and recovers after the command %s",
    async (wait, outcome) => {
      vi.useFakeTimers();
      try {
        let settle!: () => void;
        const native = new Promise((resolve, reject) => {
          settle = () =>
            outcome === "resolves"
              ? resolve({ items: [{ label: fixture.lateMember }] })
              : reject(new Error("native completion provider failed"));
        });
        const executeCommand = vi
          .fn()
          .mockReturnValueOnce(native)
          .mockResolvedValue({ items: [{ label: fixture.member }] });
        const controller = new AbortController();
        const pending = lookupIntelliSense({ executeCommand }, document, cursor, controller.signal);
        if (wait === "times out") await vi.advanceTimersByTimeAsync(250);
        else controller.abort();
        await expect(pending).resolves.toEqual([]);

        const nextSignal = new AbortController().signal;
        await expect(
          lookupIntelliSense({ executeCommand }, document, cursor, nextSignal),
        ).resolves.toEqual([]);
        expect(executeCommand).toHaveBeenCalledOnce();
        await expect(
          lookupIntelliSense({ executeCommand }, { ...document }, cursor, nextSignal),
        ).resolves.toEqual([{ text: fixture.member, insertion: fixture.member }]);

        settle();
        await vi.advanceTimersByTimeAsync(0);
        await expect(
          lookupIntelliSense({ executeCommand }, document, cursor, nextSignal),
        ).resolves.toEqual([{ text: fixture.member, insertion: fixture.member }]);
        expect(executeCommand).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
