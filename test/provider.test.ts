import { createServer } from "node:http";
import { once } from "node:events";
import { describe, expect, it, vi } from "vite-plus/test";
import { createModelProvider } from "../src/provider/index";

const completed = (text = "hello") => ({
  status: "completed",
  output: [
    {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text }],
    },
  ],
});
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe("model provider", () => {
  it("sends fixed Responses settings, rotates credentials, and returns repeated results and usage", async () => {
    let key = "first-secret";
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        response({
          ...completed(),
          usage: {
            input_tokens: 12,
            output_tokens: 3,
            total_tokens: 15,
            input_tokens_details: { cached_tokens: 4 },
          },
        }),
      )
      .mockResolvedValueOnce(response(completed("again")));
    const provider = createModelProvider({ getApiKey: () => key, fetch });
    expect(
      await provider.request({ input: "prompt", instructions: "guide", maxOutputTokens: 20 }),
    ).toMatchObject({
      status: "completed",
      text: "hello",
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15, cachedInputTokens: 4 },
    });
    key = "second-secret";
    expect(await provider.request({ input: "next" })).toMatchObject({
      status: "completed",
      text: "again",
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.openai.com/v1/responses");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer first-secret");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: "gpt-6-luna",
      input: "prompt",
      instructions: "guide",
      max_output_tokens: 20,
      store: false,
      stream: false,
      reasoning: { effort: "none" },
      service_tier: "fast",
    });
    expect(new Headers(fetch.mock.calls[1]![1]?.headers).get("authorization")).toBe(
      "Bearer second-secret",
    );
  });

  it("sends the model supplied at provider creation", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(completed()));
    const provider = createModelProvider({ getApiKey: () => "key", model: "test-model", fetch });

    await provider.request({ input: "prompt" });

    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toMatchObject({
      model: "test-model",
    });
  });

  it.each([
    [401, "authentication"],
    [429, "rate_limited"],
    [500, "api_error"],
  ] as const)("classifies HTTP %i", async (code, status) => {
    const provider = createModelProvider({
      getApiKey: () => "secret",
      fetch: vi.fn().mockResolvedValue(response({ error: { message: "secret" } }, code)),
    });
    const result = await provider.request({ input: "x" });
    expect(result).toMatchObject({ status, httpStatus: code });
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it.each([
    [completed(""), "completed"],
    [
      { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] },
      "incomplete",
    ],
    [
      {
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "refusal", refusal: "no" }],
          },
        ],
      },
      "refused",
    ],
    [{ status: "completed", output: "invalid" }, "malformed"],
  ] as const)("classifies response envelope as %s", async (body, status) => {
    const provider = createModelProvider({
      getApiKey: () => "key",
      fetch: vi.fn().mockResolvedValue(response(body)),
    });
    expect(await provider.request({ input: "x" })).toMatchObject({ status });
  });

  it("recovers after transport failure without retrying", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new Error("disconnect"))
      .mockResolvedValueOnce(response(completed()));
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    expect(await provider.request({ input: "x" })).toMatchObject({ status: "transport_error" });
    expect(await provider.request({ input: "y" })).toMatchObject({ status: "completed" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("cancels a queued request, rejects overflow, and isolates late active results", async () => {
    const pending = deferred<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(response(completed("next")));
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    const activeAbort = new AbortController();
    const queuedAbort = new AbortController();
    const active = provider.request({ input: "active" }, activeAbort.signal);
    const queued = provider.request({ input: "queued" }, queuedAbort.signal);
    expect(await provider.request({ input: "overflow" })).toMatchObject({ status: "busy" });
    queuedAbort.abort();
    expect(await queued).toMatchObject({ status: "cancelled" });
    activeAbort.abort();
    expect(await active).toMatchObject({ status: "cancelled" });
    expect(await provider.request({ input: "next" })).toMatchObject({
      status: "completed",
      text: "next",
    });
    pending.resolve(response(completed("late")));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("times out a fetch that ignores abort and permits recovery", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValueOnce(response(completed()));
      const provider = createModelProvider({ getApiKey: () => "key", fetch, timeoutMs: 10 });
      const first = provider.request({ input: "x" });
      await vi.advanceTimersByTimeAsync(10);
      expect(await first).toMatchObject({ status: "timeout" });
      expect(await provider.request({ input: "y" })).toMatchObject({ status: "completed" });
    } finally {
      vi.useRealTimers();
    }
  });
  it("cancels while reading the response body and ignores its late completion", async () => {
    const body = deferred<unknown>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue({ ok: true, json: () => body.promise } as Response);
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    const controller = new AbortController();
    const result = provider.request({ input: "x" }, controller.signal);
    await Promise.resolve();
    controller.abort();
    expect(await result).toMatchObject({ status: "cancelled" });
    body.resolve(completed());
  });

  it("reports invalid JSON and missing credentials without exposing credentials", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("{broken"));
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    expect(await provider.request({ input: "x" })).toMatchObject({ status: "malformed" });
    const noKey = createModelProvider({ getApiKey: () => undefined, fetch });
    expect(await noKey.request({ input: "x" })).toMatchObject({ status: "authentication" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("includes queue time in the deadline", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(new Promise(() => {}));
      const provider = createModelProvider({ getApiKey: () => "key", fetch, timeoutMs: 10 });
      const first = provider.request({ input: "first" });
      const second = provider.request({ input: "second" });
      await vi.advanceTimersByTimeAsync(10);
      expect(await first).toMatchObject({ status: "timeout" });
      expect(await second).toMatchObject({ status: "timeout" });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("times out a late body before the timer runs and advances the queue", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const body = deferred<unknown>();
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce({ ok: true, json: () => body.promise } as Response)
        .mockResolvedValueOnce(response(completed("queued")));
      const provider = createModelProvider({ getApiKey: () => "key", fetch, timeoutMs: 10 });
      const first = provider.request({ input: "first" });
      await Promise.resolve();
      now = 5;
      const second = provider.request({ input: "second" });
      now = 11;
      body.resolve(completed("late"));
      const result = await first;
      expect(result).toEqual({ status: "timeout" });
      expect(await second).toMatchObject({ status: "completed", text: "queued" });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("preserves explicit cancellation after the deadline before the timer runs", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(new Promise(() => {}));
      const provider = createModelProvider({ getApiKey: () => "key", fetch, timeoutMs: 10 });
      const controller = new AbortController();
      const result = provider.request({ input: "x" }, controller.signal);
      now = 11;
      controller.abort();
      expect(await result).toEqual({ status: "cancelled" });
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
  it.each([
    {
      type: "message",
      role: "user",
      status: "completed",
      content: [{ type: "output_text", text: "x" }],
    },
    {
      type: "message",
      role: "assistant",
      status: "in_progress",
      content: [{ type: "output_text", text: "x" }],
    },
    {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "x" }, { type: "unknown" }],
    },
  ])("rejects malformed message envelopes", async (message) => {
    const provider = createModelProvider({
      getApiKey: () => "key",
      fetch: vi.fn().mockResolvedValue(response({ status: "completed", output: [message] })),
    });
    expect(await provider.request({ input: "x" })).toMatchObject({ status: "malformed" });
  });

  it("rejects unknown output siblings while allowing reasoning", async () => {
    const message = {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "x" }],
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        response({ status: "completed", output: [message, { type: "unknown" }] }),
      )
      .mockResolvedValueOnce(
        response({ status: "completed", output: [{ type: "reasoning" }, message] }),
      );
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    expect(await provider.request({ input: "x" })).toMatchObject({ status: "malformed" });
    expect(await provider.request({ input: "x" })).toMatchObject({
      status: "completed",
      text: "x",
    });
  });
  it("reuses a loopback connection and recovers after a destroyed socket", async () => {
    let requests = 0;
    const ports: number[] = [];
    const server = createServer((req, res) => {
      requests++;
      ports.push(req.socket.remotePort!);
      req.resume();
      req.on("end", () => {
        if (requests === 3) {
          req.socket.destroy();
          return;
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(completed()));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No loopback address");
      const fetch: typeof globalThis.fetch = (_url, init) =>
        globalThis.fetch(`http://127.0.0.1:${address.port}/responses`, init);
      const provider = createModelProvider({ getApiKey: () => "loopback-only", fetch });
      expect(await provider.request({ input: "one" })).toMatchObject({ status: "completed" });
      expect(await provider.request({ input: "two" })).toMatchObject({ status: "completed" });
      expect(await provider.request({ input: "three" })).toMatchObject({
        status: "transport_error",
      });
      expect(await provider.request({ input: "four" })).toMatchObject({ status: "completed" });
      expect(requests).toBe(4);
      expect(new Set(ports.slice(0, 3)).size).toBeLessThan(3);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
  it("cancels unread error and late response bodies", async () => {
    const cancelError = vi.fn().mockResolvedValue(undefined);
    const cancelLate = vi.fn().mockResolvedValue(undefined);
    const pending = deferred<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        body: { cancel: cancelError },
      } as unknown as Response)
      .mockReturnValueOnce(pending.promise);
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    expect(await provider.request({ input: "error" })).toMatchObject({ status: "api_error" });
    expect(cancelError).toHaveBeenCalledOnce();
    const controller = new AbortController();
    const result = provider.request({ input: "late" }, controller.signal);
    controller.abort();
    expect(await result).toMatchObject({ status: "cancelled" });
    pending.resolve({ ok: true, body: { cancel: cancelLate } } as unknown as Response);
    await Promise.resolve();
    expect(cancelLate).toHaveBeenCalledOnce();
  });
  it.each([
    null,
    { status: "completed", output: [null] },
    {
      status: "completed",
      output: [{ type: "message", role: "assistant", status: "completed", content: null }],
    },
    {
      status: "completed",
      output: [{ type: "message", role: "assistant", status: "completed", content: [null] }],
    },
    {
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: 42 }],
        },
      ],
    },
    { status: "completed", output: [] },
  ])("rejects invalid response structures", async (body) => {
    const provider = createModelProvider({
      getApiKey: () => "key",
      fetch: vi.fn().mockResolvedValue(response(body)),
    });
    expect(await provider.request({ input: "x" })).toMatchObject({ status: "malformed" });
  });

  it("accepts absent usage fields and a pre-aborted signal", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(response({ ...completed(), usage: {} }));
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    const controller = new AbortController();
    controller.abort();
    expect(await provider.request({ input: "x" }, controller.signal)).toMatchObject({
      status: "cancelled",
    });
    expect(await provider.request({ input: "x" })).toMatchObject({
      status: "completed",
      usage: {},
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("uses global fetch when no override is supplied", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(completed()));
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect(
        await createModelProvider({ getApiKey: () => "key" }).request({ input: "x" }),
      ).toMatchObject({ status: "completed" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("handles body read failures and rejected body cancellation", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.reject(new Error("disconnect")),
      } as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        body: { cancel: () => Promise.reject(new Error("closed")) },
      } as unknown as Response);
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    expect(await provider.request({ input: "x" })).toMatchObject({ status: "transport_error" });
    expect(await provider.request({ input: "x" })).toMatchObject({ status: "api_error" });
    await Promise.resolve();
  });
});
