import { describe, expect, it, vi } from "vite-plus/test";
import { createTestFaker } from "./fixtures/faker";
import { collectContext, type OutboundContext } from "../src/context/index";
import type { ModelProvider, ProviderOutcome } from "../src/provider/index";
import { requestCompletion, requestCompletionResult } from "../src/completion/index";
import { generateNextEdit } from "../src/edits/index";

function cachePartitionText(length: number, fixture: string): string {
  return createTestFaker(fixture).string.alphanumeric(length);
}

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

function provider(outcome: ProviderOutcome, raw = false) {
  return {
    request: vi.fn<ModelProvider["request"]>().mockImplementation(async ({ input }) => {
      if (raw || outcome.status !== "completed" || outcome.text === undefined) return outcome;
      if (outcome.text === "<|no_completion|>")
        return { status: "completed", text: JSON.stringify({ edit: null }) };
      const data = typeof input === "string" ? JSON.parse(input) : undefined;
      const stable = typeof input === "string" ? undefined : JSON.parse(input.stablePrefix);
      const live = typeof input === "string" ? undefined : JSON.parse(input.liveSuffix);
      const prefix: string =
        data?.prefix ?? live!.prefixBeforeStable + stable!.stablePrefix + live!.prefixAfterStable;
      const before = prefix.split(/\r?\n/).pop() ?? "";
      return {
        status: "completed",
        text: JSON.stringify({ edit: { before, replacement: before + outcome.text } }),
      };
    }),
  };
}

function partitionedInput(mock: ReturnType<typeof provider>) {
  const { input } = firstCall(mock.request.mock.calls)[0];
  if (typeof input === "string") throw new Error("Expected partitioned input");
  return input;
}

function firstCall<T extends unknown[]>(calls: T[]): T {
  const call = calls[0];
  if (!call) throw new Error("Expected provider request");
  return call;
}

describe("requestCompletionResult", () => {
  it("requests a strict anchored schema and inserts only the replacement delta", async () => {
    const ctx = context("first\n😀 process.st", "();");
    const mock = provider(
      {
        status: "completed",
        text: JSON.stringify({ edit: { before: "process.st", replacement: "process.stdout" } }),
      },
      true,
    );
    expect(await requestCompletionResult(ctx, mock)).toEqual({
      status: "edit",
      edit: { offset: ctx.cursor, text: "dout" },
    });
    const request = firstCall(mock.request.mock.calls)[0];
    expect(request.responseSchema).toMatchObject({ name: "anchored_completion", strict: true });
    expect(JSON.parse(request.input as string).cursor).toEqual({ line: 1, column: 13 });
  });

  it.each([
    ['{"edit":null}', "no_edit"],
    ['{"edit":{"before":"x = ","replacement":"x = "}}', "no_edit"],
    ['{"edit":{"before":"x = ","replacement":"x = 42"}}', "edit"],
    ['{"edit":{"before":"","replacement":"42"}}', "invalid"],
    ['{"edit":{"before":"wrong","replacement":"wrong42"}}', "invalid"],
    ['{"edit":{"before":"x = ","replacement":"42"}}', "invalid"],
    ['{"edit":{"before":"x = ","replacement":"x = <|no_completion|>"}}', "invalid"],
    ['{"edit":{"before":"x = ","replacement":"x = 42","extra":1}}', "invalid"],
    ['{"edit":null,"extra":1}', "invalid"],
    ['{"edit":{}}', "invalid"],
    ['{"edit":42}', "invalid"],
    ["null", "invalid"],
    ["true", "invalid"],
    ["[]", "invalid"],
    ["not json", "invalid"],
  ])("validates wire payload %s", async (text, status) => {
    const result = await requestCompletionResult(
      context("x = ", ";"),
      provider({ status: "completed", text }, true),
    );
    expect(result.status).toBe(status);
  });

  it.each(["", "  "])("accepts an empty anchor on an indentation-only line %j", async (prefix) => {
    const ctx = context(prefix, "\n");
    expect(
      await requestCompletionResult(
        ctx,
        provider(
          {
            status: "completed",
            text: '{"edit":{"before":"","replacement":"value"}}',
          },
          true,
        ),
      ),
    ).toEqual({ status: "edit", edit: { offset: ctx.cursor, text: "value" } });
  });

  it("accepts an empty anchor at the start of a line with code after the cursor", async () => {
    const ctx = context("previous();\n", "existing();\n");
    expect(
      await requestCompletionResult(
        ctx,
        provider(
          {
            status: "completed",
            text: JSON.stringify({ edit: { before: "", replacement: "inserted();\n" } }),
          },
          true,
        ),
      ),
    ).toEqual({ status: "edit", edit: { offset: ctx.cursor, text: "inserted();\n" } });
  });

  it.each([
    ["😀", "\ude00"],
    ["\r\n", "\n"],
  ])("rejects an anchor starting inside a text pair", async (prefix, before) => {
    const text = JSON.stringify({ edit: { before, replacement: before + "value" } });
    expect(
      await requestCompletionResult(
        context(prefix, ""),
        provider({ status: "completed", text }, true),
      ),
    ).toEqual({ status: "invalid" });
  });

  it("propagates an unexpected provider rejection through both APIs", async () => {
    const error = new Error("provider rejected");
    const mock = { request: vi.fn().mockRejectedValue(error) };
    const ctx = context("const x = ", ";");
    await expect(requestCompletionResult(ctx, mock)).rejects.toBe(error);
    await expect(requestCompletion(ctx, mock)).rejects.toBe(error);
    expect(mock.request).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["typescript", "function done() {\n  return 1;\n}\n"],
    ["python", "def done():\n    return 1\n"],
  ])(
    "recognizes an explicit no-edit response after a complete %s function",
    async (languageId, prefix) => {
      const mock = provider({ status: "completed", text: "<|no_completion|>" });
      expect(await requestCompletionResult(context(prefix, "", languageId), mock)).toEqual({
        status: "no_edit",
      });
      expect(mock.request).toHaveBeenCalledTimes(1);
      const { input } = firstCall(mock.request.mock.calls)[0];
      if (typeof input !== "string") throw new Error("Expected string input");
      expect(JSON.parse(input)).toEqual({
        languageId,
        prefix,
        suffix: "",
        cursor: { line: prefix.split("\n").length - 1, column: 0 },
      });
    },
  );

  it("keeps the legacy wrapper compatible for explicit no-edit", async () => {
    expect(
      await requestCompletion(
        context("const x = 1;\n", ""),
        provider({ status: "completed", text: "<|no_completion|>" }),
      ),
    ).toBeUndefined();
  });

  it("sends the same filtered, bounded related excerpts as next edit for Python", async () => {
    const root = "file:///workspace/project";
    const prefix = "def run():\n    return ";
    const cursor = prefix.length;
    const snapshot = {
      uri: `${root}/active.py`,
      text: `${prefix}\n`,
      version: 1,
      cursor,
      selection: { start: cursor, end: cursor },
    };
    const shortText = "VALUE = 42\n";
    const longExcerpt = cachePartitionText(8000, "completion-related-excerpt");
    const open = {
      "omitted.py": "CONFIG_EXCLUSION",
      "ignored.py": "GIT_EXCLUSION",
      "constants.py": shortText,
      "long.py": longExcerpt + "AFTER_LIMIT",
      "third.js": "const third = 3;\n",
      "fourth.py": "FOURTH = 4\n",
      "fifth.py": "FIFTH = 5\n",
      "sixth.py": "OVER_FILE_LIMIT",
    };
    const collected = await collectContext({
      getActive: () => snapshot,
      getOpenDocuments: () =>
        Object.entries(open).map(([path, text]) => ({ uri: `${root}/${path}`, text })),
      getRoots: () => [root],
      getExclusions: () => ["omitted.py"],
      getGitContextState: async (uri) => (uri.endsWith("/ignored.py") ? "ignored" : "existing"),
      getRecent: () => [],
      setRecent: () => {},
      getDiagnostics: () => [],
    });
    if (!collected) throw new Error("Expected editor context");

    const completion = provider({ status: "completed", text: "<|no_completion|>" });
    const nextEdit = provider({ status: "completed", text: '{"kind":"no_edit"}' });
    await requestCompletionResult({ ...collected, languageId: "python" }, completion);
    await generateNextEdit({ snapshot, context: collected, history: [] }, nextEdit);
    const { input } = firstCall(completion.request.mock.calls)[0];
    if (typeof input !== "string") throw new Error("Expected string input");
    const nextEditExcerpts = JSON.parse(partitionedInput(nextEdit).stablePrefix).related;
    expect(JSON.parse(input)).toEqual({
      languageId: "python",
      prefix,
      suffix: "\n",
      cursor: { line: 1, column: 11 },
      related: nextEditExcerpts,
    });
    expect(nextEditExcerpts).toEqual([
      { root: 0, path: "constants.py", text: shortText, start: 0 },
      { root: 0, path: "long.py", text: longExcerpt, start: 0 },
      { root: 0, path: "third.js", text: open["third.js"], start: 0 },
      { root: 0, path: "fourth.py", text: open["fourth.py"], start: 0 },
      { root: 0, path: "fifth.py", text: open["fifth.py"], start: 0 },
    ]);
  });

  it.each([
    "",
    " \n",
    "<|no_completion",
    "<|no_completion|> extra",
    "<|no_completion|>\n",
    "```\ncode\n```",
  ])("reports malformed or empty completed output as invalid", async (text) => {
    expect(
      await requestCompletionResult(
        context("const x = ", ";"),
        provider({ status: "completed", text }, true),
      ),
    ).toEqual({ status: "invalid" });
  });

  it("reports missing completed text as invalid", async () => {
    expect(
      await requestCompletionResult(context("x = ", "\n"), provider({ status: "completed" })),
    ).toEqual({ status: "invalid" });
  });

  it.each([
    "cancelled",
    "refused",
    "incomplete",
    "timeout",
    "busy",
    "authentication",
    "rate_limited",
    "transport_error",
    "malformed",
    "api_error",
  ] as const)("reports %s even if provider text contains the marker", async (status) => {
    expect(
      await requestCompletionResult(
        context("x = ", "\n"),
        provider({ status, text: "<|no_completion|>" }),
      ),
    ).toEqual({ status: "provider_failure", providerStatus: status });
  });

  it("suppresses a noncollapsed selection and an aborted request", async () => {
    const ctx = context("x = ", "\n");
    ctx.selection.end++;
    const mock = provider({ status: "completed", text: "<|no_completion|>" });
    expect(await requestCompletionResult(ctx, mock)).toEqual({ status: "suppressed" });
    const controller = new AbortController();
    controller.abort();
    expect(await requestCompletionResult(context("x = ", "\n"), mock, controller.signal)).toEqual({
      status: "suppressed",
    });
    expect(mock.request).not.toHaveBeenCalled();
  });

  it("suppresses a marker returned after cancellation", async () => {
    const controller = new AbortController();
    let resolve: (value: ProviderOutcome) => void = () => {
      throw new Error("Request not started");
    };
    const mock = {
      request: vi.fn().mockReturnValue(
        new Promise<ProviderOutcome>((done) => {
          resolve = done;
        }),
      ),
    };
    const result = requestCompletionResult(context("x = ", "\n"), mock, controller.signal);
    controller.abort();
    resolve({ status: "completed", text: "<|no_completion|>" });
    expect(await result).toEqual({ status: "suppressed" });
  });

  it("retains the bounded cache partition for an explicit no-edit", async () => {
    const prefix = cachePartitionText(26000, "completion-no-edit-partition");
    const mock = provider({ status: "completed", text: "<|no_completion|>" });
    expect(await requestCompletionResult(context(prefix, "suffix"), mock)).toEqual({
      status: "no_edit",
    });
    expect(mock.request).toHaveBeenCalledTimes(1);
    const input = partitionedInput(mock);
    const stable = JSON.parse(input.stablePrefix);
    const live = JSON.parse(input.liveSuffix);
    expect(stable.languageId).toBe("typescript");
    expect(live.prefixBeforeStable + stable.stablePrefix + live.prefixAfterStable).toBe(
      prefix.slice(-24000),
    );
    expect(live.suffix).toBe("suffix");
    expect(live.cursor).toEqual({ line: 0, column: 24000 });
  });

  it("keeps related excerpts in the live portion of a partitioned completion", async () => {
    const ctx = context(cachePartitionText(26000, "completion-related-partition"), "suffix");
    const outcome = { status: "completed", text: "<|no_completion|>" } as const;
    const withoutRelated = provider(outcome);
    const withRelated = provider(outcome);
    const related = [{ root: 0, path: "related.py", text: "VALUE = 42\n", start: 0 }];
    await requestCompletionResult(ctx, withoutRelated);
    await requestCompletionResult({ ...ctx, related }, withRelated);
    const original = partitionedInput(withoutRelated);
    const enriched = partitionedInput(withRelated);
    expect(enriched.stablePrefix).toBe(original.stablePrefix);
    expect(JSON.parse(enriched.liveSuffix)).toEqual({
      ...JSON.parse(original.liveSuffix),
      related,
    });
  });

  it.each(["value", "first()\nsecond()", '"<|no_completion|>"'])(
    "returns useful insertion text verbatim",
    async (text) => {
      const ctx = context("const x = ", ";\n");
      expect(await requestCompletionResult(ctx, provider({ status: "completed", text }))).toEqual({
        status: "edit",
        edit: { offset: ctx.cursor, text },
      });
    },
  );
});

describe("requestCompletion", () => {
  it("suppresses a request with missing language metadata", async () => {
    const ctx = context("const x = ", ";");
    Reflect.deleteProperty(ctx, "languageId");
    const mock = provider({ status: "completed", text: "42" });
    expect(await requestCompletion(ctx, mock)).toBeUndefined();
    expect(mock.request).not.toHaveBeenCalled();
  });

  it("partitions large contexts into stable and live JSON while preserving the bounded text", async () => {
    const prefix = cachePartitionText(26000, "completion-partition-bounded-text");
    const suffix = "end();\n";
    const mock = provider({ status: "completed", text: "value" });
    await requestCompletion(context(prefix, suffix), mock);
    expect(mock.request).toHaveBeenCalledTimes(1);
    const input = partitionedInput(mock);
    const stable = JSON.parse(input.stablePrefix);
    const live = JSON.parse(input.liveSuffix);
    expect(stable).toEqual({ languageId: "typescript", stablePrefix: prefix.slice(4096, 20480) });
    expect(live).toEqual({
      prefixBeforeStable: prefix.slice(2000, 4096),
      prefixAfterStable: prefix.slice(20480),
      suffix,
      cursor: { line: 0, column: 24000 },
    });
    expect(live.prefixBeforeStable + stable.stablePrefix + live.prefixAfterStable).toBe(
      prefix.slice(-24000),
    );
  });

  it("keeps the stable partition across cursor moves and advancing clipped windows", async () => {
    const document = cachePartitionText(27000, "completion-moving-window") + "tail";
    const inputs = [];
    for (const cursor of [26000, 26100]) {
      const mock = provider({ status: "completed", text: "value" });
      await requestCompletion(context(document.slice(0, cursor), document.slice(cursor)), mock);
      inputs.push(partitionedInput(mock));
    }
    const [first, second] = inputs;
    if (!first || !second) throw new Error("Expected two requests");
    expect(first.stablePrefix).toBe(second.stablePrefix);
    expect(first.liveSuffix).not.toBe(second.liveSuffix);
    const live = JSON.parse(second.liveSuffix);
    const stable = JSON.parse(second.stablePrefix);
    expect(live.prefixBeforeStable + stable.stablePrefix + live.prefixAfterStable).toBe(
      document.slice(2100, 26100),
    );
    expect(live.suffix).toBe(document.slice(26100));
  });

  it("changes the stable partition when its text changes", async () => {
    const prefix = cachePartitionText(26000, "completion-changed-stable-text");
    const inputs = [];
    for (const value of [prefix, prefix.slice(0, 5000) + "!" + prefix.slice(5001)]) {
      const mock = provider({ status: "completed", text: "value" });
      await requestCompletion(context(value, "tail"), mock);
      inputs.push(partitionedInput(mock).stablePrefix);
    }
    expect(inputs[0]).not.toBe(inputs[1]);
  });

  it("aligns stable boundaries to absolute offsets when the active excerpt starts later", async () => {
    const prefix = cachePartitionText(26000, "completion-offset-alignment");
    const mock = provider({ status: "completed", text: "value" });
    await requestCompletion(context(prefix, "tail", "python", 1000), mock);
    const input = partitionedInput(mock);
    const stable = JSON.parse(input.stablePrefix);
    const live = JSON.parse(input.liveSuffix);
    expect(stable).toEqual({ languageId: "python", stablePrefix: prefix.slice(3096, 19480) });
    expect(live.prefixBeforeStable + stable.stablePrefix + live.prefixAfterStable).toBe(
      prefix.slice(2000),
    );
  });

  it.each([
    ["😀", "\r\n"],
    ["\r\n", "😀"],
  ])("moves stable boundaries inward across %s and %s", async (first, second) => {
    let prefix = cachePartitionText(26000, "completion-stable-boundaries");
    prefix = prefix.slice(0, 4095) + first + prefix.slice(4097);
    prefix = prefix.slice(0, 20479) + second + prefix.slice(20481);
    const mock = provider({ status: "completed", text: "value" });
    await requestCompletion(context(prefix, "tail"), mock);
    const input = partitionedInput(mock);
    const stable = JSON.parse(input.stablePrefix);
    const live = JSON.parse(input.liveSuffix);
    expect(stable.stablePrefix).toBe(prefix.slice(4097, 20479));
    expect(live.prefixBeforeStable + stable.stablePrefix + live.prefixAfterStable).toBe(
      prefix.slice(2000),
    );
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
      const lines = prefix.split(/\r?\n/);
      expect(JSON.parse(request.input)).toEqual({
        languageId,
        prefix,
        suffix,
        cursor: { line: lines.length - 1, column: lines.at(-1)!.length },
      });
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

  it.each(["\n", "\r\n"])(
    "rejects an earlier function replayed into a member name (%j)",
    async (eol) => {
      const opening = [
        "async function snapshot(command: ParsedCommand) {",
        "  const name = validateName(command.name);",
        "  const response = await loadSnapshot(name);",
      ].join(eol);
      const prefix = [opening, "  process.st"].join(eol);
      const suffix = ["", "}", "export const tail = 0;", ""].join(eol);
      const ctx = context(prefix, suffix);

      expect(
        await requestCompletion(ctx, provider({ status: "completed", text: opening })),
      ).toBeUndefined();
      const continuation = "dout.write(response.snapshot);";
      expect(
        await requestCompletion(ctx, provider({ status: "completed", text: continuation })),
      ).toEqual({ offset: ctx.cursor, text: continuation });
    },
  );

  it.each(['message");', "onsole.log(message);", "(message);"])(
    "rejects a copied block after the leading fragment %j",
    async (leading) => {
      const earlier = [
        "  const response = await loadSnapshot(name);",
        "  if (!response) throw new Error('Missing snapshot');",
        "  process.stdout.write(JSON.stringify(response));",
      ].join("\n");
      const ctx = context(`function snapshot() {\n${earlier}\n  console.log(message);\n  c`, "\n}");
      const copied = `${leading}\n  console.log(message);\n${earlier}`;
      const unique = "onsole.log(message);\n  reportResult(response);\n  finishSnapshot();";
      expect(
        await requestCompletion(ctx, provider({ status: "completed", text: copied })),
      ).toBeUndefined();
      expect(await requestCompletion(ctx, provider({ status: "completed", text: unique }))).toEqual(
        {
          offset: ctx.cursor,
          text: unique,
        },
      );
    },
  );

  it.each([
    ["typescript", "  process.", 0, "stdout.write(value);\n"],
    ["javascript", "  process.", 0, "stdout.write(value);\n"],
    ["javascript", "if (count < limit) {\n  process.", 0, "stdout.write(value);\n"],
    [
      "javascript",
      "const hasCapacity = count < limit\nconsole.log(hasCapacity)\n  process.",
      0,
      "stdout.write(value);\n",
    ],
    ["javascript", "console.log('<div>');\n  process.", 0, "stdout.write(value);\n"],
    ["javascript", "const view = <div>\n  process.", 0, ".stdout.write(value);\n"],
    ["javascript", "const view = <div /* comment */>\n  process.", 0, ".stdout.write(value);\n"],
    [
      "javascript",
      'const view = <div className="example">\n  process.',
      0,
      ".stdout.write(value);\n",
    ],
    [
      "typescript",
      'const message = `hello ${JSON.stringify({ status: state })}\n"quoted"`;\n  process.',
      0,
      "stdout.write(value);\n",
    ],
    ["typescript", "const message = `open\n  process.", 0, ".stdout.write(value);\n"],
    ["typescript", 'const message = `open ${"}"}\n  process.', 0, ".stdout.write(value);\n"],
    ["typescript", "  42.", 0, ".stdout.write(value);\n"],
    ["rust", "  process.", 0, ".stdout.write(value);\n"],
    ["typescript", "  process.", 100, ".stdout.write(value);\n"],
  ])(
    "handles a leading dot in fresh %s completion after %s at excerpt start %i",
    async (languageId, prefix, start, expected) => {
      const result = await requestCompletion(
        context(prefix, "}", languageId, start),
        provider({ status: "completed", text: ".stdout.write(value);\n" }),
      );
      expect(result).toEqual({ offset: start + prefix.length, text: expected });
    },
  );

  it.each([
    ["typescript", "  console.log", ".log(response.snapshot);", "(response.snapshot);"],
    ["typescript", "  console.l", "og.log(response.snapshot);", "og(response.snapshot);"],
    ["typescript", "  console.lo", "g.log(message);", "g(message);"],
    ["typescript", "  console.lo", ".log(message);", "g(message);"],
    ["typescript", "  console.", "log.log(message);", "log(message);"],
    ["typescript", "  console.i", ".log(message);", ".log(message);"],
    ["typescript", "  console.l", "oger.log(message);", "oger.log(message);"],
    ["typescript", "  logger.l", "og.log(message);", "og.log(message);"],
    ["typescript", "  value", ".log(message);", ".log(message);"],
    ["javascript", "  console.warn", ".warn(message);", "(message);"],
    ["typescript", "  logger.log", ".log(message);", ".log(message);"],
    ["typescript", "  console.log", ".logLevel", ".logLevel"],
    ["typescript", "  console.log", ".call(console, message);", ".call(console, message);"],
    ["typescript", "`template\n  console.log", ".log(message);", ".log(message);"],
    ["plaintext", "  console.log", ".log(message);", ".log(message);"],
  ])(
    "normalizes a repeated console call in %s after %j",
    async (languageId, prefix, text, expected) => {
      const ctx = context(prefix, "\n}", languageId);
      expect(await requestCompletion(ctx, provider({ status: "completed", text }))).toEqual({
        offset: ctx.cursor,
        text: expected,
      });
    },
  );

  it.each([
    [
      "typescript",
      "#!/usr/bin/env node\nfunction f() {\n  console.",
      "log(value)}\\n  process.stdout.write(`value\\n`);",
      "log(value)}\n  process.stdout.write(`value\\n`);",
    ],
    [
      "typescript",
      "console.",
      "log(value);\\r\\n  reset();\\n  finish();",
      "log(value);\n  reset();\n  finish();",
    ],
    ["typescript", "console.", "log(value);\n  reset();"],
    ["typescript", "console.", 'log("value\\n");'],
    ["typescript", "console.", "log(`value\\n`);"],
    ["typescript", "console.", "log(value); // display \\n"],
    ["typescript", 'console.log("', 'value\\n");'],
    ["javascript", "const matcher = ", "/\\n/;"],
    ["javascript", "const matcher = /abc/;\nconsole.", "log(value);\\n  reset();"],
    ["javascript", "const view = ", "<div>\\n</div>;"],
    ["javascript", "<!-- legacy comment ", "\\n"],
    ["plaintext", "A literal escape is ", "\\n"],
  ])(
    "restores source line breaks in %s after %j",
    async (languageId, prefix, text, expected = text) => {
      const ctx = context(prefix, "\n}", languageId);
      expect(await requestCompletion(ctx, provider({ status: "completed", text }))).toEqual({
        offset: ctx.cursor,
        text: expected,
      });
    },
  );

  it("uses the document CRLF and still checks for duplicated suffix after repair", async () => {
    const ctx = {
      ...context("function f() {\r\n  console.", "\r\n  finish();\r\n}"),
      eol: "\r\n" as const,
    };
    const repaired = await requestCompletion(
      ctx,
      provider({ status: "completed", text: "log(value);\\n  reset();" }),
    );
    expect(repaired?.text).toBe("log(value);\r\n  reset();");
    expect(
      await requestCompletion(
        ctx,
        provider({ status: "completed", text: "log(value);\\n  finish();" }),
      ),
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

  it.each(["a\u0000b", "\ud800", cachePartitionText(32001, "completion-oversized-output")])(
    "rejects malformed output",
    async (text) => {
      expect(
        await requestCompletion(
          context("const x = ", ";"),
          provider({ status: "completed", text }),
        ),
      ).toBeUndefined();
    },
  );

  it.each([
    ["a\r\n", "\nwrong"],
    ["a\n", "\r\nwrong"],
  ])("rejects inconsistent line endings", async (prefix, text) => {
    expect(
      await requestCompletion(context(prefix, ""), provider({ status: "completed", text })),
    ).toBeUndefined();
  });

  it("bounds large contexts without cutting surrogate pairs or CRLF", async () => {
    const prefixExcerpt = cachePartitionText(23999, "completion-unicode-prefix");
    const suffixExcerpt = cachePartitionText(7999, "completion-crlf-suffix");
    const prefix = "old" + "😀" + prefixExcerpt;
    const suffix = suffixExcerpt + "\r\n" + "later";
    const mock = provider({ status: "completed", text: "value" });
    expect(await requestCompletion(context(prefix, suffix), mock)).toEqual({
      offset: prefix.length,
      text: "value",
    });
    const input = partitionedInput(mock);
    const stable = JSON.parse(input.stablePrefix);
    const live = JSON.parse(input.liveSuffix);
    expect(stable.languageId).toBe("typescript");
    expect(live.prefixBeforeStable + stable.stablePrefix + live.prefixAfterStable).toBe(
      prefixExcerpt,
    );
    expect(live.suffix).toBe(suffixExcerpt);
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
