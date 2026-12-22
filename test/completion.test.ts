import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { createTestFaker } from "./fixtures/faker";
import shortlistFixture from "./fixtures/completion-shortlist-provider/typescript.json";
import { collectContext, type OutboundContext } from "../src/context/index";
import type { ModelProvider, ProviderOutcome } from "../src/provider/index";
import { requestCompletion, requestCompletionResult } from "../src/completion/index";
import { generateNextEdit } from "../src/edits/index";

type FixtureContext = {
  prefix?: string;
  suffix?: string;
  start?: number;
  eol?: "\n" | "\r\n";
  allowedPrefixes?: string[];
};

type FixtureResponse = FixtureContext & {
  response: string;
  expected?: string | null;
  status?: "edit" | "invalid" | "no_edit" | "suppressed";
  assertRequest?: true;
};

const fixtureDirectory = join(__dirname, "fixtures", "completion");
const completionCasesByLanguage = globSync("*.json", { cwd: fixtureDirectory })
  .sort()
  .map(
    (file) =>
      JSON.parse(readFileSync(join(fixtureDirectory, file), "utf8")) as {
        languageId: string;
        insertions?: { name: string; source: string; response: string; start?: number }[];
        cases?: (FixtureContext & { name: string } & (
            | FixtureResponse
            | { requests: FixtureResponse[] }
          ))[];
        relatedContext?: {
          name: string;
          root: string;
          activeFile: string;
          prefix: string;
          suffix: string;
          open: Record<string, string>;
          excludedFile: string;
          ignoredFile: string;
          longFile: { path: string; length: number; seed: string };
          expectedRelatedPaths: string[];
        };
      },
  );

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

function provider(outcome: ProviderOutcome) {
  return {
    request: vi.fn<ModelProvider["request"]>().mockResolvedValue(outcome),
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

describe("completion language cases", () => {
  it.each(
    completionCasesByLanguage.flatMap(({ languageId, cases = [] }) =>
      cases.map((fixture) => ({ languageId, name: fixture.name, fixture })),
    ),
  )("$languageId $name", async ({ languageId, fixture }) => {
    const requests = "requests" in fixture ? fixture.requests : [fixture];
    if (requests.length === 0) throw new Error("Expected at least one completion request");
    for (const request of requests) {
      const prefix = request.prefix ?? fixture.prefix ?? "";
      const suffix = request.suffix ?? fixture.suffix ?? "";
      const start = request.start ?? fixture.start ?? 0;
      const eol = request.eol ?? fixture.eol;
      const allowedPrefixes = request.allowedPrefixes ?? fixture.allowedPrefixes;
      const ctx = { ...context(prefix, suffix, languageId, start), eol, allowedPrefixes };
      const mock = provider({ status: "completed", text: request.response });
      const { expected = null, status } = request;
      const expectedEdit = expected === null ? undefined : { offset: ctx.cursor, text: expected };

      let edit;
      if (status === undefined) {
        edit = await requestCompletion(ctx, mock);
        expect(edit).toEqual(expectedEdit);
      } else {
        const result = await requestCompletionResult(ctx, mock);
        expect(result).toEqual(status === "edit" ? { status, edit: expectedEdit } : { status });
        edit = result.status === "edit" ? result.edit : undefined;
      }
      if (edit) {
        const offset = edit.offset - start;
        expect(ctx.active.text.slice(0, offset) + edit.text + ctx.active.text.slice(offset)).toBe(
          prefix + expected + suffix,
        );
      }
      if (request.assertRequest) {
        expect(mock.request).toHaveBeenCalledTimes(1);
      }
    }
  });
});

describe("requestCompletionResult", () => {
  it.each(["\n", "\r\n"] as const)(
    "sends only the cursor line as echo spans for nonblank text with line break %j",
    async (eol) => {
      const ctx = context("header" + eol + "  ca", "t;" + eol + "footer", "custom", 100);
      const mock = provider({ status: "completed", text: "  cart;" });
      await expect(requestCompletionResult(ctx, mock)).resolves.toEqual({
        status: "edit",
        edit: { offset: ctx.cursor, text: "r" },
      });
      const { input, instructions } = firstCall(mock.request.mock.calls)[0];
      if (typeof input !== "string") throw new Error("Expected string input");
      expect(JSON.parse(input)).toEqual({
        languageId: "custom",
        prefix: "header" + eol,
        before: "  ca",
        after: "t;",
        suffix: eol + "footer",
      });
      expect(instructions).toContain("before");
      expect(instructions).toContain("after");
      expect(instructions).toContain("<|no_completion|>");
    },
  );

  it.each(["\n", "\r\n"] as const)(
    "sends one preceding and two following physical lines at a blank cursor with %j",
    async (eol) => {
      const before = ["when ready:", "\t"].join(eol);
      const after = ["\t", "\tsave", "finish"].join(eol);
      const ctx = context("outside" + eol + before, after + eol + "rest", "inventory-dsl", 100);
      const mock = provider({ status: "completed", text: before + "deploy" + after });
      await expect(requestCompletionResult(ctx, mock)).resolves.toEqual({
        status: "edit",
        edit: { offset: ctx.cursor, text: "deploy" },
      });
      const { input } = firstCall(mock.request.mock.calls)[0];
      if (typeof input !== "string") throw new Error("Expected string input");
      expect(JSON.parse(input)).toEqual({
        languageId: "inventory-dsl",
        prefix: "outside" + eol,
        before,
        after,
        suffix: eol + "rest",
      });
    },
  );

  it.each([
    {
      prefix: "",
      before: "",
      after: "\nfirst\nsecond",
      suffix: "\nthird",
    },
    {
      prefix: "outside\n",
      before: "previous\n\t",
      after: "",
      suffix: "",
    },
  ])("extends a blank cursor only as far as available at the document edge", async (spans) => {
    const { prefix, before, after, suffix } = spans;
    const ctx = context(prefix + before, after + suffix, "custom");
    const mock = provider({ status: "completed", text: before + "new" + after });
    await expect(requestCompletionResult(ctx, mock)).resolves.toEqual({
      status: "edit",
      edit: { offset: ctx.cursor, text: "new" },
    });
    const { input } = firstCall(mock.request.mock.calls)[0];
    if (typeof input !== "string") throw new Error("Expected string input");
    expect(JSON.parse(input)).toEqual({ languageId: "custom", ...spans });
  });

  it("recognizes a complete replay at known EOF without sending document length", async () => {
    const prefix = "outside\n";
    const before = "when【ready】:\n\t";
    const after = "\n\tsave\nfinish";
    const ctx = {
      ...context(prefix + before, after, "inventory-dsl", 100),
      documentLength: 100 + prefix.length + before.length + after.length,
    };
    const replay = provider({
      status: "completed",
      text: "when【ready】:\n\twhen 【ready】:\n\tfinish\n\tsave\n\tsave\nfinish",
    });
    await expect(requestCompletionResult(ctx, replay)).resolves.toEqual({ status: "invalid" });
    const { input } = firstCall(replay.request.mock.calls)[0];
    if (typeof input !== "string") throw new Error("Expected string input");
    expect(JSON.parse(input)).toEqual({
      languageId: "inventory-dsl",
      prefix,
      before,
      after,
      suffix: "",
    });
    await expect(
      requestCompletionResult(
        ctx,
        provider({ status: "completed", text: "when【ready】:\n\tdeploy\n\tsave\nfinish" }),
      ),
    ).resolves.toEqual({ status: "edit", edit: { offset: ctx.cursor, text: "deploy" } });
  });

  it("keeps same-line spans when cropped whitespace might continue into text", async () => {
    const ctx = { ...context("previous\n\t", "  ", "custom"), documentLength: 100 };
    const mock = provider({ status: "completed", text: "\tnew  " });
    await expect(requestCompletionResult(ctx, mock)).resolves.toEqual({
      status: "edit",
      edit: { offset: ctx.cursor, text: "new" },
    });
    const { input } = firstCall(mock.request.mock.calls)[0];
    if (typeof input !== "string") throw new Error("Expected string input");
    expect(JSON.parse(input)).toEqual({
      languageId: "custom",
      prefix: "previous\n",
      before: "\t",
      after: "  ",
      suffix: "",
    });
  });

  it.each([
    {
      prefix: "outside\nA😀",
      before: "l".repeat(94) + "\n",
      after: "\n" + "r".repeat(94),
      suffix: "😀B\nclose\noutside",
    },
    {
      prefix: "previous\r\n",
      before: " ".repeat(95),
      after: "\t".repeat(95),
      suffix: "\r\nnext\r\nsecond\r\noutside",
    },
  ])("moves the 96-unit blank-line spans inward across text pairs", async (spans) => {
    const { prefix, before, after, suffix } = spans;
    const ctx = context(prefix + before, after + suffix, "custom");
    const mock = provider({ status: "completed", text: before + "new" + after });
    await expect(requestCompletionResult(ctx, mock)).resolves.toEqual({
      status: "edit",
      edit: { offset: ctx.cursor, text: "new" },
    });
    const { input } = firstCall(mock.request.mock.calls)[0];
    if (typeof input !== "string") throw new Error("Expected string input");
    expect(JSON.parse(input)).toEqual({ languageId: "custom", ...spans });
  });

  it("moves both echo boundaries inward when 32 code units would split a surrogate pair", async () => {
    const before = "l".repeat(31);
    const after = "r".repeat(31);
    const ctx = context("header\nA😀" + before, after + "😀B\nfooter");
    const mock = provider({ status: "completed", text: before + "value" + after });
    await expect(requestCompletionResult(ctx, mock)).resolves.toEqual({
      status: "edit",
      edit: { offset: ctx.cursor, text: "value" },
    });
    const { input } = firstCall(mock.request.mock.calls)[0];
    if (typeof input !== "string") throw new Error("Expected string input");
    expect(JSON.parse(input)).toEqual({
      languageId: "typescript",
      prefix: "header\nA😀",
      before,
      after,
      suffix: "😀B\nfooter",
    });
  });

  it.each([
    ["", "right", "insert right", "insert "],
    ["left", "", "left insert", " insert"],
    ["", "", "insert", "insert"],
  ])("accepts an insertion with edge spans %j and %j", async (before, after, reply, insertion) => {
    const ctx = context(before, after);
    await expect(
      requestCompletionResult(ctx, provider({ status: "completed", text: reply })),
    ).resolves.toEqual({ status: "edit", edit: { offset: ctx.cursor, text: insertion } });
  });

  it.each(["xbc!cde", "abc!cdx", "abcde", "abccde", "abc \t cde"])(
    "rejects mismatched, overlapping, or empty span output %j",
    async (text) => {
      await expect(
        requestCompletionResult(context("abc", "cde"), provider({ status: "completed", text })),
      ).resolves.toEqual({ status: "invalid" });
    },
  );

  it("uses the original spans, cursor, and shortlist while the provider is pending", async () => {
    const allowedPrefixes = ["value"];
    const ctx = { ...context("key=", ";", "custom", 100), allowedPrefixes };
    let resolve: (value: ProviderOutcome) => void = () => {
      throw new Error("Request not started");
    };
    const mock = {
      request: vi.fn<ModelProvider["request"]>().mockImplementation(
        () =>
          new Promise<ProviderOutcome>((done) => {
            resolve = done;
          }),
      ),
    };
    const result = requestCompletionResult(ctx, mock);
    expect(mock.request).toHaveBeenCalledOnce();
    ctx.active.text = "other=!";
    ctx.cursor = 106;
    allowedPrefixes[0] = "other";
    resolve({ status: "completed", text: "key=value;" });
    await expect(result).resolves.toEqual({ status: "edit", edit: { offset: 104, text: "value" } });
  });

  it.each([undefined, []])(
    "keeps FIM unrestricted with a shortlist of %j",
    async (allowedPrefixes) => {
      const { prefix, suffix, response: insertion } = shortlistFixture.unrestricted;
      const ctx = context(prefix, suffix, shortlistFixture.languageId);
      const mock = provider({ status: "completed", text: "console.warn(42);" });
      expect(await requestCompletionResult({ ...ctx, allowedPrefixes }, mock)).toEqual({
        status: "edit",
        edit: { offset: ctx.cursor, text: insertion },
      });
      const { input } = firstCall(mock.request.mock.calls)[0];
      if (typeof input !== "string") throw new Error("Expected string input");
      expect(JSON.parse(input)).toEqual({
        languageId: shortlistFixture.languageId,
        prefix: "",
        before: prefix,
        after: suffix,
        suffix: "",
      });
      expect(mock.request).toHaveBeenCalledOnce();
    },
  );

  it("keeps shortlist prefixes out of the stable cache partition", async () => {
    const fixture = shortlistFixture.partition;
    const prefix = `${cachePartitionText(26000, "completion-shortlist-partition")}${fixture.prefix}`;
    const ctx = context(prefix, fixture.suffix, shortlistFixture.languageId);
    const outcome = { status: "completed", text: "<|no_completion|>" } as const;
    const baseline = provider(outcome);
    const enriched = provider(outcome);
    await requestCompletionResult(ctx, baseline);
    await requestCompletionResult({ ...ctx, allowedPrefixes: fixture.allowedPrefixes }, enriched);
    const original = partitionedInput(baseline);
    const guided = partitionedInput(enriched);
    expect(guided.stablePrefix).toBe(original.stablePrefix);
    expect(JSON.parse(guided.liveSuffix)).toEqual({
      ...JSON.parse(original.liveSuffix),
      allowedPrefixes: fixture.allowedPrefixes,
    });
  });

  it("keeps expanded blank-line spans in the live cache partition", async () => {
    const outer = cachePartitionText(26000, "completion-blank-line-partition") + "\n";
    const before = "previous\n\t";
    const after = "\nfirst\nsecond";
    const suffix = "\nthird";
    const ctx = context(outer + before, after + suffix, "custom", 100);
    const mock = provider({ status: "completed", text: "previous\n\tnew\nfirst\nsecond" });
    await expect(requestCompletionResult(ctx, mock)).resolves.toEqual({
      status: "edit",
      edit: { offset: ctx.cursor, text: "new" },
    });
    const input = partitionedInput(mock);
    const stable = JSON.parse(input.stablePrefix);
    const live = JSON.parse(input.liveSuffix);
    expect(live).toMatchObject({ before, after, suffix });
    expect(
      live.prefixBeforeStable + stable.stablePrefix + live.prefixAfterStable + live.before,
    ).toBe((outer + before).slice(-24000));
  });

  it("propagates an unexpected provider rejection through both APIs", async () => {
    const error = new Error("provider rejected");
    const mock = { request: vi.fn().mockRejectedValue(error) };
    const ctx = context("const x = ", ";");
    await expect(requestCompletionResult(ctx, mock)).rejects.toBe(error);
    await expect(requestCompletion(ctx, mock)).rejects.toBe(error);
    expect(mock.request).toHaveBeenCalledTimes(2);
  });

  it.each(
    completionCasesByLanguage.flatMap(({ languageId, relatedContext }) =>
      relatedContext ? [{ languageId, ...relatedContext }] : [],
    ),
  )("$languageId $name", async (fixture) => {
    const { languageId, root, activeFile, prefix, suffix, excludedFile, ignoredFile, longFile } =
      fixture;
    const cursor = prefix.length;
    const snapshot = {
      uri: `${root}/${activeFile}`,
      text: prefix + suffix,
      version: 1,
      cursor,
      selection: { start: cursor, end: cursor },
    };
    const longExcerpt = cachePartitionText(longFile.length, longFile.seed);
    const open = { ...fixture.open, [longFile.path]: longExcerpt + fixture.open[longFile.path] };
    const collected = await collectContext({
      getActive: () => snapshot,
      getOpenDocuments: () =>
        Object.entries(open).map(([path, text]) => ({ uri: `${root}/${path}`, text })),
      getRoots: () => [root],
      getExclusions: () => [excludedFile],
      getGitContextState: async (uri) => (uri.endsWith(`/${ignoredFile}`) ? "ignored" : "existing"),
      getRecent: () => [],
      setRecent: () => {},
      getDiagnostics: () => [],
    });
    if (!collected) throw new Error("Expected editor context");

    const completion = provider({ status: "completed", text: "<|no_completion|>" });
    const nextEdit = provider({ status: "completed", text: '{"kind":"no_edit"}' });
    await requestCompletionResult({ ...collected, languageId }, completion);
    await generateNextEdit({ snapshot, context: collected, history: [] }, nextEdit);
    const { input } = firstCall(completion.request.mock.calls)[0];
    if (typeof input !== "string") throw new Error("Expected string input");
    const nextEditExcerpts = JSON.parse(partitionedInput(nextEdit).stablePrefix).related;
    expect(JSON.parse(input)).toEqual({
      languageId,
      prefix: "def run():\n",
      before: "    return ",
      after: "",
      suffix,
      related: nextEditExcerpts,
    });
    expect(nextEditExcerpts).toEqual(
      fixture.expectedRelatedPaths.map((path) => ({
        root: 0,
        path,
        text: path === longFile.path ? longExcerpt : open[path],
        start: 0,
      })),
    );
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
      await requestCompletionResult(context("", ""), provider({ status: "completed", text })),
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
    expect(
      live.prefixBeforeStable + stable.stablePrefix + live.prefixAfterStable + live.before,
    ).toBe(prefix.slice(-24000));
    expect(live.after).toBe("suffix");
    expect(live.suffix).toBe("");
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
    const mock = provider({ status: "completed", text: "<|no_completion|>" });
    await requestCompletion(context(prefix, suffix), mock);
    expect(mock.request).toHaveBeenCalledTimes(1);
    const input = partitionedInput(mock);
    const stable = JSON.parse(input.stablePrefix);
    const live = JSON.parse(input.liveSuffix);
    expect(stable).toEqual({ languageId: "typescript", stablePrefix: prefix.slice(4096, 20480) });
    expect(live).toEqual({
      prefixBeforeStable: prefix.slice(2000, 4096),
      prefixAfterStable: prefix.slice(20480, -32),
      before: prefix.slice(-32),
      after: "end();",
      suffix: "\n",
    });
    expect(
      live.prefixBeforeStable + stable.stablePrefix + live.prefixAfterStable + live.before,
    ).toBe(prefix.slice(-24000));
  });

  it("keeps the stable partition across cursor moves and advancing clipped windows", async () => {
    const document = cachePartitionText(27000, "completion-moving-window") + "tail";
    const inputs = [];
    for (const cursor of [26000, 26100]) {
      const mock = provider({ status: "completed", text: "<|no_completion|>" });
      await requestCompletion(context(document.slice(0, cursor), document.slice(cursor)), mock);
      inputs.push(partitionedInput(mock));
    }
    const [first, second] = inputs;
    if (!first || !second) throw new Error("Expected two requests");
    expect(first.stablePrefix).toBe(second.stablePrefix);
    expect(first.liveSuffix).not.toBe(second.liveSuffix);
    const live = JSON.parse(second.liveSuffix);
    const stable = JSON.parse(second.stablePrefix);
    expect(
      live.prefixBeforeStable + stable.stablePrefix + live.prefixAfterStable + live.before,
    ).toBe(document.slice(2100, 26100));
    expect(live.after + live.suffix).toBe(document.slice(26100));
  });

  it("changes the stable partition when its text changes", async () => {
    const prefix = cachePartitionText(26000, "completion-changed-stable-text");
    const inputs = [];
    for (const value of [prefix, prefix.slice(0, 5000) + "!" + prefix.slice(5001)]) {
      const mock = provider({ status: "completed", text: "<|no_completion|>" });
      await requestCompletion(context(value, "tail"), mock);
      inputs.push(partitionedInput(mock).stablePrefix);
    }
    expect(inputs[0]).not.toBe(inputs[1]);
  });

  it("aligns stable boundaries to absolute offsets when the active excerpt starts later", async () => {
    const prefix = cachePartitionText(26000, "completion-offset-alignment");
    const mock = provider({ status: "completed", text: "<|no_completion|>" });
    await requestCompletion(context(prefix, "tail", "python", 1000), mock);
    const input = partitionedInput(mock);
    const stable = JSON.parse(input.stablePrefix);
    const live = JSON.parse(input.liveSuffix);
    expect(stable).toEqual({ languageId: "python", stablePrefix: prefix.slice(3096, 19480) });
    expect(
      live.prefixBeforeStable + stable.stablePrefix + live.prefixAfterStable + live.before,
    ).toBe(prefix.slice(2000));
  });

  it.each([
    ["😀", "\r\n"],
    ["\r\n", "😀"],
  ])("moves stable boundaries inward across %s and %s", async (first, second) => {
    let prefix = cachePartitionText(26000, "completion-stable-boundaries");
    prefix = prefix.slice(0, 4095) + first + prefix.slice(4097);
    prefix = prefix.slice(0, 20479) + second + prefix.slice(20481);
    const mock = provider({ status: "completed", text: "<|no_completion|>" });
    await requestCompletion(context(prefix, "tail"), mock);
    const input = partitionedInput(mock);
    const stable = JSON.parse(input.stablePrefix);
    const live = JSON.parse(input.liveSuffix);
    expect(stable.stablePrefix).toBe(prefix.slice(4097, 20479));
    expect(
      live.prefixBeforeStable + stable.stablePrefix + live.prefixAfterStable + live.before,
    ).toBe(prefix.slice(2000));
  });

  it.each(
    completionCasesByLanguage.flatMap(({ languageId, insertions = [] }) =>
      insertions.map((fixture) => ({ languageId, name: fixture.name, fixture })),
    ),
  )("$languageId $name", async ({ languageId, fixture }) => {
    const { source, response, start = 100 } = fixture;
    const [, prefix, text, suffix] = /^([^⟦⟧]*)⟦([^⟦⟧]+)⟧([^⟦⟧]*)$/u.exec(source) ?? [];
    if (prefix === undefined || text === undefined || suffix === undefined) {
      throw new Error("Expected exactly one marked insertion in the fixture source");
    }
    const ctx = context(prefix, suffix, languageId, start);
    const mock = provider({ status: "completed", text: response });
    const result = await requestCompletion(ctx, mock);
    expect(result).toEqual({ offset: start + prefix.length, text });
    if (!result) throw new Error("Expected completion");
    const offset = result.offset - start;
    expect(ctx.active.text.slice(0, offset) + result.text + ctx.active.text.slice(offset)).toBe(
      source.replace(/[⟦⟧]/gu, ""),
    );
  });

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

  it.each([undefined, "", " \n\t"])("does not suggest invalid or empty output %s", async (text) => {
    expect(
      await requestCompletion(
        context("const x = ", ";"),
        provider(text === undefined ? { status: "completed" } : { status: "completed", text }),
      ),
    ).toBeUndefined();
  });

  it.each([
    "a\u0000b",
    "\ud800",
    "<|fim_suffix|>",
    "<|no_completion|>",
    "```ts\n42\n```",
    cachePartitionText(32001, "completion-oversized-output"),
  ])("rejects malformed insertion even when both spans match", async (text) => {
    expect(
      await requestCompletion(
        context("const x = ", ";"),
        provider({ status: "completed", text: "const x = " + text + ";" }),
      ),
    ).toBeUndefined();
  });

  it("allows the output limit to apply to the insertion independently of its spans", async () => {
    const text = cachePartitionText(32000, "completion-maximum-insertion");
    const ctx = context("start(", ")");
    const mock = provider({ status: "completed", text: "start(" + text + ")" });
    await expect(requestCompletion(ctx, mock)).resolves.toEqual({ offset: ctx.cursor, text });
  });

  it.each([
    ["a\r\n", "\nwrong"],
    ["a\n", "\r\nwrong"],
  ])("rejects inconsistent line endings", async (prefix, text) => {
    expect(
      await requestCompletion(
        context(prefix, ""),
        provider({ status: "completed", text: prefix + text }),
      ),
    ).toBeUndefined();
  });

  it("bounds large contexts without cutting surrogate pairs or CRLF", async () => {
    const prefixExcerpt = cachePartitionText(23999, "completion-unicode-prefix");
    const suffixExcerpt = cachePartitionText(7999, "completion-crlf-suffix");
    const prefix = "old" + "😀" + prefixExcerpt;
    const suffix = suffixExcerpt + "\r\n" + "later";
    const mock = provider({
      status: "completed",
      text: prefixExcerpt.slice(-32) + "value" + suffixExcerpt.slice(0, 32),
    });
    expect(await requestCompletion(context(prefix, suffix), mock)).toEqual({
      offset: prefix.length,
      text: "value",
    });
    const input = partitionedInput(mock);
    const stable = JSON.parse(input.stablePrefix);
    const live = JSON.parse(input.liveSuffix);
    expect(stable.languageId).toBe("typescript");
    expect(
      live.prefixBeforeStable + stable.stablePrefix + live.prefixAfterStable + live.before,
    ).toBe(prefixExcerpt);
    expect(live.after + live.suffix).toBe(suffixExcerpt);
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
    resolve({ status: "completed", text: "const x = 42;" });
    expect(await result).toBeUndefined();
  });
});
