import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  createSourceFile: vi.fn(),
  defaultCreateSourceFile: vi.fn(),
}));

vi.mock("typescript", async (importOriginal) => {
  const actual = await importOriginal<typeof import("typescript")>();
  const actualDefault = (actual as unknown as { default: typeof import("typescript") }).default;
  mocks.defaultCreateSourceFile.mockImplementation(
    (...args: Parameters<typeof actualDefault.createSourceFile>) =>
      actualDefault.createSourceFile(...args),
  );
  return {
    ...actual,
    default: {
      ...actualDefault,
      createSourceFile: (...args: Parameters<typeof actualDefault.createSourceFile>) =>
        mocks.createSourceFile(...args),
    },
  };
});
import { compareReplacementDiagnostics } from "../src/completion/syntax-gate";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createSourceFile.mockReset();
  mocks.createSourceFile.mockImplementation((...args) => mocks.defaultCreateSourceFile(...args));
});

describe("compareReplacementDiagnostics", () => {
  it("rechecks the diagnostic baseline after matching text is typed", async () => {
    const prefix = "const x = ";
    const suffix = "; }";
    const suggestion = "foo({ a: 1 })";
    const typed = "foo({ a";
    const original = await compareReplacementDiagnostics({
      source: prefix + suffix,
      start: prefix.length,
      end: prefix.length,
      insertion: suggestion,
      languageId: "typescript",
    });
    const current = await compareReplacementDiagnostics({
      source: prefix + typed + suffix,
      start: prefix.length + typed.length,
      end: prefix.length + typed.length,
      insertion: suggestion.slice(typed.length),
      languageId: "typescript",
    });
    expect(original.status).toBe("pass");
    expect(current.status).toBe("introduced");
  });

  it("rejects a replacement that introduces a TypeScript syntax diagnostic", async () => {
    const source = "const answer = 1;\n";
    const result = await compareReplacementDiagnostics({
      source,
      start: source.indexOf("1"),
      end: source.indexOf("1") + 1,
      insertion: ")",
      languageId: "typescript",
    });
    expect(result.status).toBe("introduced");
    if (result.status === "introduced") expect(result.introduced.length).toBeGreaterThan(0);
  });

  it("preserves pre-existing diagnostics before and after a length-changing replacement", async () => {
    const source = "const first = ;\nconst answer = 1;\nconst last = ;\n";
    const start = source.indexOf("1");
    expect(
      await compareReplacementDiagnostics({
        source,
        start,
        end: start + 1,
        insertion: "1000",
        languageId: "typescript",
      }),
    ).toEqual({ status: "pass", introduced: [] });
  });

  it("allows a replacement that repairs an existing syntax error", async () => {
    const source = "const answer = ;\n";
    const start = source.indexOf(";");
    expect(
      await compareReplacementDiagnostics({
        source,
        start,
        end: start + 1,
        insertion: "42;",
        languageId: "typescript",
      }),
    ).toEqual({ status: "pass", introduced: [] });
  });

  it("matches repeated diagnostics one-to-one across an insertion", async () => {
    const diagnostic = (start: number) => ({
      code: 1005,
      messageText: "expected",
      start,
      length: 0,
    });
    const parse = (positions: number[]) =>
      ({
        parseDiagnostics: positions.map(diagnostic),
      }) as unknown as ts.SourceFile;
    for (const [after, expected] of [
      [[0, 1], "pass"],
      [[0, 1, 0], "introduced"],
    ] as const) {
      mocks.createSourceFile
        .mockReturnValueOnce(parse([0, 0]))
        .mockReturnValueOnce(parse([...after]));
      const result = await compareReplacementDiagnostics({
        source: "x",
        start: 0,
        end: 0,
        insertion: "y",
        languageId: "typescript",
      });
      expect(result.status).toBe(expected);
      if (result.status === "introduced") expect(result.introduced).toHaveLength(1);
    }
  });

  it.each(["python", "java", "rust", "constructor"])(
    "fails open for unsupported %s syntax",
    async (languageId) => {
      expect(
        await compareReplacementDiagnostics({
          source: "invalid source",
          start: 0,
          end: 0,
          insertion: "!",
          languageId,
        }),
      ).toEqual({ status: "unavailable", reason: "unsupported language" });
    },
  );

  it("fails open for invalid replacement ranges", async () => {
    expect(
      await compareReplacementDiagnostics({
        source: "const answer = 42;\n",
        start: 12,
        end: 10,
        insertion: "invalid !!!",
        languageId: "typescript",
      }),
    ).toMatchObject({ status: "unavailable", reason: "invalid input" });
  });

  it("handles insertions at the start and end of a valid source", async () => {
    const source = "const answer = 42;\n";
    for (const start of [0, source.length]) {
      expect(
        await compareReplacementDiagnostics({
          source,
          start,
          end: start,
          insertion: "// answer\n",
          languageId: "typescript",
        }),
      ).toEqual({ status: "pass", introduced: [] });
    }
  });

  it("accepts JSX syntax in TSX and JavaScript modes, but not TypeScript mode", async () => {
    const source = "const answer = 42;\n";
    for (const [languageId, expectedStatus] of [
      ["typescriptreact", "pass"],
      ["typescript", "introduced"],
      ["javascriptreact", "pass"],
      ["javascript", "pass"],
    ] as const) {
      const result = await compareReplacementDiagnostics({
        source,
        start: source.length,
        end: source.length,
        insertion: "const element = <div />;\n",
        languageId,
      });
      expect(result.status, languageId).toBe(expectedStatus);
    }
  });

  it.each([false, true])(
    "returns unavailable when the parser source limit is exceeded (edited: %s)",
    async (edited) => {
      const oversized = " ".repeat(64_001);
      const source = edited ? "" : oversized;
      expect(
        await compareReplacementDiagnostics({
          source,
          start: source.length,
          end: source.length,
          insertion: edited ? oversized : "",
          languageId: "typescript",
        }),
      ).toEqual({ status: "unavailable", reason: "source exceeds parser limit" });
    },
  );

  it.each([false, true])(
    "fails open when %s edited snapshot exceeds the diagnostic limit",
    async (edited) => {
      const invalid = "const invalid = ;\n".repeat(520);
      const source = edited ? "const valid = 42;\n" : invalid;
      expect(
        await compareReplacementDiagnostics({
          source,
          start: source.length,
          end: source.length,
          insertion: edited ? invalid : "",
          languageId: "typescript",
        }),
      ).toEqual({ status: "unavailable", reason: "invalid diagnostics" });
    },
  );

  it("reports parser exceptions as unavailable instead of allowing them to escape", async () => {
    for (const error of ["parser crashed", new Error("parser failed")]) {
      mocks.createSourceFile.mockImplementationOnce(() => {
        throw error;
      });
      expect(
        await compareReplacementDiagnostics({
          source: "const value = 1;",
          start: 0,
          end: 0,
          insertion: " ",
          languageId: "typescript",
        }),
      ).toEqual({
        status: "unavailable",
        reason: String(error instanceof Error ? error.message : error),
      });
    }
  });

  it("defaults missing TypeScript parser positions to the start of the source", async () => {
    mocks.createSourceFile.mockReturnValue({
      parseDiagnostics: [
        { code: 1005, messageText: "missing position", start: undefined, length: undefined },
      ],
    } as unknown as ts.SourceFile);
    expect(
      await compareReplacementDiagnostics({
        source: "const value = 1;",
        start: 0,
        end: 0,
        insertion: " ",
        languageId: "typescript",
      }),
    ).toEqual({ status: "pass", introduced: [] });
  });

  it("reports cancellation before parsing", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(
      await compareReplacementDiagnostics({
        source: "const value = 1;",
        start: 0,
        end: 0,
        insertion: " ",
        languageId: "typescript",
        signal: controller.signal,
      }),
    ).toEqual({ status: "unavailable", reason: "Parser request canceled" });
    expect(mocks.createSourceFile).not.toHaveBeenCalled();
  });
});
