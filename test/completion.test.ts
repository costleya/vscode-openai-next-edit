import { describe, expect, it, vi } from "vite-plus/test";
import type { OutboundContext } from "../src/context/index";
import type { ModelProvider, ProviderOutcome } from "../src/provider/index";
import { requestCompletion } from "../src/completion/index";

function context(
  prefix: string,
  suffix: string,
  languageId = "typescript",
  start = 0,
): OutboundContext & { languageId: string } {
  const cursor = start + prefix.length;
  return {
    active: { root: 0, path: "test", text: prefix + suffix, start },
    languageId,
    cursor,
    selection: { start: cursor, end: cursor },
    diagnostics: [],
    related: [],
  };
}

function provider(outcome: ProviderOutcome) {
  return {
    request: vi.fn<ModelProvider["request"]>().mockResolvedValue(outcome),
  };
}

function firstCall<T extends unknown[]>(calls: T[]): T {
  const call = calls[0];
  if (!call) throw new Error("Expected provider request");
  return call;
}

describe("requestCompletion", () => {
  it("suppresses a request with missing language metadata", async () => {
    const ctx = context("const x = ", ";");
    Reflect.deleteProperty(ctx, "languageId");
    const mock = provider({ status: "completed", text: "42" });
    expect(await requestCompletion(ctx, mock)).toBeUndefined();
    expect(mock.request).not.toHaveBeenCalled();
  });
  it.each([
    ["typescript", "const result = ", ";\n", "items.length"],
    ["python", "total = ", "\nprint(total)\n", "sum(values)"],
    ["typescript", "function greet() {\n  ", "\n}\n", 'return "hello";'],
    ["python", "def greet():\n    ", "\n", 'return "hello"'],
    ["typescript", "function first() {}\n\n", "function second() {}\n", "const value = 1;\n\n"],
    ["python", "def first():\n    pass\n\n", "def second():\n    pass\n", "value = 1\n\n"],
    ["typescript", "const value = call(", ");\n", "argument"],
    ["python", "if ready:\r\n    ", "\r\nnext_step()\r\n", "run()\r\n    finish()"],
    ["typescript", 'const emoji = "😀";\nconst x = ', ";\n", "42"],
    ["plaintext", "Reply: ", "\n", "I cannot help with that request."],
  ])(
    "inserts %s text without changing the surrounding document",
    async (languageId, prefix, suffix, text) => {
      const ctx = context(prefix, suffix, languageId, 100);
      const mock = provider({ status: "completed", text });
      const result = await requestCompletion(ctx, mock);
      expect(result).toEqual({ offset: 100 + prefix.length, text });
      if (!result) throw new Error("Expected completion");
      expect(prefix.slice(0, result.offset - 100) + result.text + suffix).toBe(
        prefix + text + suffix,
      );
      const [request] = firstCall(mock.request.mock.calls);
      if (typeof request.input !== "string") throw new Error("Expected string input");
      expect(JSON.parse(request.input)).toEqual({ languageId, prefix, suffix });
      expect(request.instructions).toMatch(/insert/i);
    },
  );

  it.each([
    "cancelled",
    "timeout",
    "busy",
    "authentication",
    "rate_limited",
    "transport_error",
    "refused",
    "incomplete",
    "malformed",
    "api_error",
  ] as const)("does not suggest a %s provider outcome", async (status) => {
    expect(
      await requestCompletion(context("const x = ", ";"), provider({ status, text: "42" })),
    ).toBeUndefined();
  });

  it.each([undefined, "", " \n\t", "```typescript\n42\n```"])(
    "does not suggest invalid or empty output %s",
    async (text) => {
      expect(
        await requestCompletion(
          context("const x = ", ";"),
          provider(text === undefined ? { status: "completed" } : { status: "completed", text }),
        ),
      ).toBeUndefined();
    },
  );

  it("rejects echoed context and duplicated suffix", async () => {
    const ctx = context("const value = ", ";\nnext();\n");
    expect(
      await requestCompletion(ctx, provider({ status: "completed", text: "const value = 42" })),
    ).toBeUndefined();
    expect(
      await requestCompletion(ctx, provider({ status: "completed", text: "42;\nnext();\n" })),
    ).toBeUndefined();
  });

  it("rejects a repeated prefix line and partial suffix", async () => {
    const ctx = context("function f() {\n  const value = ", ");\n  return value;\n}");
    expect(
      await requestCompletion(ctx, provider({ status: "completed", text: "  const value = 42" })),
    ).toBeUndefined();
    expect(
      await requestCompletion(
        ctx,
        provider({ status: "completed", text: "calculate()\n  return value;" }),
      ),
    ).toBeUndefined();
  });

  it("rejects a duplicated semicolon before an existing suffix", async () => {
    expect(
      await requestCompletion(
        context("const x = ", ";\n"),
        provider({ status: "completed", text: "42;" }),
      ),
    ).toBeUndefined();
  });

  it("rejects a repeated short assignment", async () => {
    expect(
      await requestCompletion(
        context("x = ", "\n", "python"),
        provider({ status: "completed", text: "x = 1" }),
      ),
    ).toBeUndefined();
  });

  it.each([
    ["python", "if x =", "= 1:"],
    ["typescript", "const predicate = (x: number) =", "> x > 0;"],
    ["python", "if long_variable_name =", "= other:"],
  ])("accepts an operator continuation in %s", async (languageId, prefix, text) => {
    const ctx = context(prefix, "\n", languageId);
    expect(await requestCompletion(ctx, provider({ status: "completed", text }))).toEqual({
      offset: ctx.cursor,
      text,
    });
  });

  it.each([
    ["python", "x = ", "\n", "x == 1"],
    ["typescript", "f = ", ";\n", "f => f + 1"],
    ["python", "long_variable_name = ", "\n", "long_variable_name == 1"],
    ["python", "long_variable_name =", "\n", "long_variable_name == 1"],
    ["typescript", "longVariableName =", ";\n", "longVariableName => longVariableName + 1"],
  ])(
    "accepts a %s expression beginning with the assignment target",
    async (languageId, prefix, suffix, text) => {
      const ctx = context(prefix, suffix, languageId);
      expect(await requestCompletion(ctx, provider({ status: "completed", text }))).toEqual({
        offset: ctx.cursor,
        text,
      });
    },
  );

  it("uses the explicit CRLF editor line ending for a newline-free excerpt", async () => {
    const ctx = { ...context("function f() {", "}"), eol: "\r\n" as const };
    expect(
      await requestCompletion(ctx, provider({ status: "completed", text: "\r\n  return 1;\r\n" })),
    ).toEqual({ offset: ctx.cursor, text: "\r\n  return 1;\r\n" });
    expect(
      await requestCompletion(ctx, provider({ status: "completed", text: "\n  return 1;\n" })),
    ).toBeUndefined();
  });

  it("uses the explicit LF editor line ending even when the excerpt contains CRLF", async () => {
    const ctx = { ...context("// old\r\nfunction f() {", "}"), eol: "\n" as const };
    expect(
      await requestCompletion(ctx, provider({ status: "completed", text: "\n  return 1;\n" })),
    ).toEqual({ offset: ctx.cursor, text: "\n  return 1;\n" });
    expect(
      await requestCompletion(ctx, provider({ status: "completed", text: "\r\n  return 1;\r\n" })),
    ).toBeUndefined();
  });

  it.each(["a\u0000b", "\ud800", "x".repeat(32001)])("rejects malformed output", async (text) => {
    expect(
      await requestCompletion(context("const x = ", ";"), provider({ status: "completed", text })),
    ).toBeUndefined();
  });

  it.each([
    ["a\r\n", "\nwrong"],
    ["a\n", "\r\nwrong"],
  ])("rejects inconsistent line endings", async (prefix, text) => {
    expect(
      await requestCompletion(context(prefix, ""), provider({ status: "completed", text })),
    ).toBeUndefined();
  });

  it("bounds large contexts without cutting surrogate pairs or CRLF", async () => {
    const prefix = "old" + "😀" + "a".repeat(23999);
    const suffix = "b".repeat(7999) + "\r\n" + "later";
    const mock = provider({ status: "completed", text: "value" });
    expect(await requestCompletion(context(prefix, suffix), mock)).toEqual({
      offset: prefix.length,
      text: "value",
    });
    const [request] = firstCall(mock.request.mock.calls);
    if (typeof request.input !== "string") throw new Error("Expected string input");
    expect(JSON.parse(request.input)).toEqual({
      languageId: "typescript",
      prefix: "a".repeat(23999),
      suffix: "b".repeat(7999),
    });
  });

  it.each([-1, 100, 0.5, Number.NaN])(
    "rejects a cursor outside the active text or at an invalid offset",
    async (cursor) => {
      const ctx = context("a", "b");
      ctx.cursor = cursor;
      ctx.selection = { start: cursor, end: cursor };
      const mock = provider({ status: "completed", text: "x" });
      expect(await requestCompletion(ctx, mock)).toBeUndefined();
      expect(mock.request).not.toHaveBeenCalled();
    },
  );

  it("does not request a replacement for a noncollapsed selection", async () => {
    const ctx = context("const ", "value = 1;");
    ctx.selection.end++;
    const mock = provider({ status: "completed", text: "x" });
    expect(await requestCompletion(ctx, mock)).toBeUndefined();
    expect(mock.request).not.toHaveBeenCalled();
  });

  it.each([
    ["\ud83d", "\ude00"],
    ["\r", "\n"],
  ])("does not split a character or line ending at the cursor", async (prefix, suffix) => {
    const mock = provider({ status: "completed", text: "x" });
    expect(await requestCompletion(context(prefix, suffix), mock)).toBeUndefined();
    expect(mock.request).not.toHaveBeenCalled();
  });

  it("avoids a request when already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const mock = provider({ status: "completed", text: "42" });
    expect(
      await requestCompletion(context("const x = ", ";"), mock, controller.signal),
    ).toBeUndefined();
    expect(mock.request).not.toHaveBeenCalled();
  });

  it("passes cancellation through and discards a late response", async () => {
    const controller = new AbortController();
    let resolve: (value: ProviderOutcome) => void = () => {
      throw new Error("Request not started");
    };
    const mock = {
      request: vi.fn<ModelProvider["request"]>().mockReturnValue(
        new Promise<ProviderOutcome>((done) => {
          resolve = done;
        }),
      ),
    };
    const result = requestCompletion(context("const x = ", ";"), mock, controller.signal);
    expect(firstCall(mock.request.mock.calls)[1]).toBe(controller.signal);
    controller.abort();
    resolve({ status: "completed", text: "42" });
    expect(await result).toBeUndefined();
  });
});
