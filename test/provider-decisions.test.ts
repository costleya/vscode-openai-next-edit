import { describe, expect, it, vi } from "vite-plus/test";
import { requestShortlist } from "../src/provider/decisions";
import fixture from "./fixtures/decisions/typescript.json";

const prefix = "x".repeat(2050) + fixture.prefix;
const suffix = fixture.suffix + "y".repeat(1100);
const cursor = 31 + prefix.length;
const context = {
  active: { root: 0, path: fixture.activePath, text: prefix + suffix, start: 31 },
  languageId: fixture.languageId,
  cursor,
  selection: { start: cursor, end: cursor },
  diagnostics: [],
  related: [{ root: 0, path: fixture.relatedPath, text: fixture.relatedText, start: 0 }],
};
const candidates = fixture.candidates;

function answers(choice: string, confidence: number) {
  return Response.json({
    answers: [
      {
        type: "choice",
        name: "completion",
        choice,
        confidence,
      },
    ],
  });
}

function options(response: Response = answers("candidate_0", 0.8)) {
  return {
    getApiKey: vi.fn((): string | undefined => "test-key"),
    fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(response),
  };
}

describe("requestShortlist", () => {
  it("sends bounded source and compares every candidate in a single choice", async () => {
    const transport = options();
    await expect(requestShortlist(context, candidates, transport)).resolves.toEqual({
      status: "completed",
      prefixes: ["g"],
      confidence: 0.8,
    });
    expect(transport.fetch).toHaveBeenCalledOnce();
    const [url, init] = transport.fetch.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/decisions");
    expect(init).toMatchObject({
      method: "POST",
      headers: { Authorization: "Bearer test-key", "Content-Type": "application/json" },
      signal: expect.any(AbortSignal),
    });
    const body = JSON.parse(String(init?.body));
    expect(JSON.parse(body.input)).toEqual({
      languageId: fixture.languageId,
      prefix: prefix.slice(-2048),
      suffix: suffix.slice(0, 1024),
      candidates: candidates.map(({ text }) => text),
    });
    expect(body.questions).toEqual([
      expect.objectContaining({
        type: "choice",
        name: "completion",
        choices: [
          ...candidates.map(({ text, insertion }, index) => ({
            value: `candidate_${index}`,
            description: expect.stringContaining(
              `Candidate: "${text}". Line after inserting it: "${prefix.slice(-160)}${insertion}${suffix.slice(0, 160)}".`,
            ),
          })),
          expect.objectContaining({ value: "none" }),
        ],
      }),
    ]);
  });

  it("uses only the named winner at the inclusive confidence floor", async () => {
    const transport = options(answers("candidate_2", 0.4));
    await expect(requestShortlist(context, candidates, transport)).resolves.toEqual({
      status: "completed",
      prefixes: [candidates[2]!.insertion],
      confidence: 0.4,
    });
  });

  it.each([
    {
      label: "the winner's confidence is below the floor",
      confidence: 0.399,
      choice: "candidate_0",
    },
    { label: "none is the selected option", confidence: 0.83, choice: "none" },
  ])("leaves FIM unrestricted when $label", async ({ confidence, choice }) => {
    const transport = options(answers(choice, confidence));
    await expect(requestShortlist(context, candidates, transport)).resolves.toEqual({
      status: "completed",
      prefixes: [],
      confidence,
    });
  });

  it("leaves FIM unrestricted when Decisions refuses to rank candidates", async () => {
    const transport = options(
      Response.json({ answers: [{ type: "refusal", name: "completion" }] }),
    );
    await expect(requestShortlist(context, candidates, transport)).resolves.toEqual({
      status: "completed",
      prefixes: [],
      confidence: null,
    });
  });

  it("keeps UTF-16 surrogate pairs intact at the edge of the Decisions context", async () => {
    const localPrefix = "x".repeat(159);
    const localSuffix = "y".repeat(159);
    const beforeCursor = "x".repeat(1886) + "😀" + localPrefix;
    const afterCursor = localSuffix + "😀" + "y".repeat(862);
    const active = { ...context.active, text: "😀" + beforeCursor + afterCursor + "😀" };
    const transport = options();
    await requestShortlist(
      { ...context, active, cursor: active.start + 2 + beforeCursor.length },
      candidates,
      transport,
    );
    const request = JSON.parse(String(transport.fetch.mock.calls[0]![1]?.body));
    expect(JSON.parse(request.input)).toEqual({
      languageId: fixture.languageId,
      prefix: beforeCursor,
      suffix: afterCursor,
      candidates: candidates.map(({ text }) => text),
    });
    expect(request.questions[0].choices[0].description).toContain(
      `Line after inserting it: "${localPrefix}g${localSuffix}".`,
    );
  });

  it("skips both authorization and transport when there are no candidates", async () => {
    const transport = options();
    await expect(requestShortlist(context, [], transport)).resolves.toEqual({
      status: "completed",
      prefixes: [],
      confidence: null,
    });
    expect(transport.getApiKey).not.toHaveBeenCalled();
    expect(transport.fetch).not.toHaveBeenCalled();
  });

  it.each([
    { context: { ...context, cursor: 31.5 }, candidates },
    { context: { ...context, cursor: 30 }, candidates },
    { context: { ...context, cursor: 32 + prefix.length + suffix.length }, candidates },
    {
      context: { ...context, cursor: 32, active: { ...context.active, text: "😀" } },
      candidates,
    },
    { context, candidates: Array.from({ length: 25 }, () => candidates[0]!) },
    { context, candidates: [{ text: "lo\ng", insertion: "g" }] },
    { context, candidates: [{ text: "log", insertion: "" }] },
    { context, candidates: [{ text: "log", insertion: "z" }] },
  ])("rejects invalid inputs before dispatch", async (scenario) => {
    const transport = options();
    await expect(
      requestShortlist(scenario.context, scenario.candidates, transport),
    ).resolves.toEqual({ status: "malformed", prefixes: [] });
    expect(transport.fetch).not.toHaveBeenCalled();
  });

  it.each([
    "null",
    "true",
    "{}",
    '{"answers":{}}',
    '{"answers":[]}',
    '{"answers":[null]}',
    '{"answers":["candidate_0"]}',
    '{"answers":[{"type":"predicate","name":"candidate_1","probability":0.9}]}',
    '{"answers":[{"type":"choice","name":"candidate_0","probability":0.9}]}',
    '{"answers":[{"type":"choice","name":"completion","choice":"candidate_0","confidence":1e400}]}',
    "invalid JSON",
  ])("does not let a malformed answer constrain FIM (%j)", async (body) => {
    const transport = options(new Response(body));
    await expect(requestShortlist(context, [candidates[0]!], transport)).resolves.toEqual({
      status: "malformed",
      prefixes: [],
    });
  });

  it.each([
    ["unknown winner", "candidate_1", 0.9],
    ["missing confidence", "candidate_0", undefined],
    ["string confidence", "candidate_0", "0.9"],
    ["negative confidence", "candidate_0", -0.1],
    ["excess confidence", "candidate_0", 1.1],
  ])("does not constrain FIM with a malformed choice (%s)", async (_, choice, confidence) => {
    const transport = options(
      Response.json({
        answers: [{ type: "choice", name: "completion", choice, confidence }],
      }),
    );
    await expect(requestShortlist(context, [candidates[0]!], transport)).resolves.toEqual({
      status: "malformed",
      prefixes: [],
    });
  });

  it.each([
    [401, "authentication"],
    [403, "authentication"],
    [429, "rate_limited"],
    [503, "api_error"],
  ])("leaves the shortlist empty for HTTP %s", async (status, outcome) => {
    const response = new Response("unavailable", { status });
    const transport = options(response);
    await expect(requestShortlist(context, candidates, transport)).resolves.toEqual({
      status: outcome,
      prefixes: [],
    });
    expect(response.bodyUsed).toBe(true);
  });

  it("has no usable shortlist when authentication is unavailable", async () => {
    const transport = options();
    transport.getApiKey.mockReturnValue(undefined);
    await expect(requestShortlist(context, candidates, transport)).resolves.toEqual({
      status: "authentication",
      prefixes: [],
    });
    expect(transport.fetch).not.toHaveBeenCalled();
  });

  it("leaves the shortlist empty when the transport fails", async () => {
    const transport = options();
    transport.fetch.mockRejectedValue(new TypeError("disconnected"));
    await expect(requestShortlist(context, candidates, transport)).resolves.toEqual({
      status: "transport_error",
      prefixes: [],
    });
  });

  it("never dispatches for an already cancelled request", async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const transport = options();
    await expect(
      requestShortlist(context, candidates, transport, cancelled.signal),
    ).resolves.toEqual({ status: "cancelled", prefixes: [] });
    expect(transport.fetch).not.toHaveBeenCalled();
  });

  it("honors cancellation while looking up the API key", async () => {
    const cancelled = new AbortController();
    const transport = options();
    transport.getApiKey.mockImplementation(() => {
      cancelled.abort();
      return "test-key";
    });
    await expect(
      requestShortlist(context, candidates, transport, cancelled.signal),
    ).resolves.toEqual({ status: "cancelled", prefixes: [] });
    expect(transport.fetch).not.toHaveBeenCalled();
  });

  it("aborts transport and discards a response that arrives after cancellation", async () => {
    const cancelled = new AbortController();
    const transport = options();
    let finish!: (response: Response) => void;
    const finished = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    transport.fetch.mockReturnValue(finished);
    const pending = requestShortlist(context, candidates, transport, cancelled.signal);
    cancelled.abort();
    await expect(pending).resolves.toEqual({ status: "cancelled", prefixes: [] });
    expect(transport.fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    const late = answers("candidate_0", 1);
    finish(late);
    await finished;
    expect(late.bodyUsed).toBe(true);
  });

  it("times out even if the transport never settles", async () => {
    vi.useFakeTimers();
    try {
      const transport = options();
      transport.fetch.mockReturnValue(new Promise(() => {}));
      const pending = requestShortlist(context, candidates, { ...transport, timeoutMs: 50 });
      await vi.advanceTimersByTimeAsync(50);
      await expect(pending).resolves.toEqual({ status: "timeout", prefixes: [] });
      expect(transport.fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
