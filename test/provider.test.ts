import { createServer } from "node:http";
import { once } from "node:events";
import { describe, expect, it, vi } from "vite-plus/test";
import { createModelProvider, modelForRoute } from "../src/provider/index";
import { partitionPrompt } from "../src/provider-cache";
import { createTestFaker } from "./fixtures/faker";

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
    const faker = createTestFaker("provider repeated requests and credential rotation");
    const firstKey = `first-${faker.string.alphanumeric(24)}`;
    const secondKey = `second-${faker.string.alphanumeric(24)}`;
    const firstInput = `${faker.lorem.sentence()} "${faker.word.noun()}"`;
    const instructions = faker.lorem.sentence();
    const secondInput = faker.lorem.paragraph();
    const firstText = faker.lorem.sentence();
    const secondText = faker.lorem.paragraph();
    let key = firstKey;
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        response({
          ...completed(firstText),
          usage: {
            input_tokens: 12,
            output_tokens: 3,
            total_tokens: 15,
            input_tokens_details: { cached_tokens: 4 },
          },
        }),
      )
      .mockResolvedValueOnce(response(completed(secondText)));
    const provider = createModelProvider({ getApiKey: () => key, fetch });
    expect(
      await provider.request({ input: firstInput, instructions, maxOutputTokens: 20 }),
    ).toMatchObject({
      status: "completed",
      text: firstText,
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15, cachedInputTokens: 4 },
    });
    key = secondKey;
    expect(await provider.request({ input: secondInput })).toMatchObject({
      status: "completed",
      text: secondText,
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.openai.com/v1/responses");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${firstKey}`);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: modelForRoute("continuation"),
      input: firstInput,
      instructions,
      max_output_tokens: 20,
      store: false,
      stream: false,
      reasoning: { effort: "none" },
      service_tier: "fast",
      text: { verbosity: "low" },
    });
    expect(JSON.parse(String(init?.body)).text).toEqual({ verbosity: "low" });
    expect(new Headers(fetch.mock.calls[1]![1]?.headers).get("authorization")).toBe(
      `Bearer ${secondKey}`,
    );
    expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toMatchObject({ input: secondInput });
  });

  it("maps a strict response schema to the HTTP JSON schema text format", async () => {
    const schema = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(response(completed('{"answer":"ok"}')));
    const provider = createModelProvider({ getApiKey: () => "key", fetch });

    await provider.request({
      input: "prompt",
      responseSchema: { name: "answer_schema", schema, strict: true },
    });

    const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    expect(body.text).toEqual({
      verbosity: "low",
      format: { type: "json_schema", name: "answer_schema", schema, strict: true },
    });
    expect(body.stream).toBe(false);
  });

  it("sends the model supplied at provider creation", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(completed()));
    const provider = createModelProvider({ getApiKey: () => "key", model: "test-model", fetch });

    await provider.request({ input: "prompt", model: "route-model" });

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

  it("observes HTTP error details without exposing the response payload", async () => {
    const observe = vi.fn();
    const provider = createModelProvider({
      getApiKey: () => "key",
      fetch: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { code: "insufficient_quota", message: "private message" },
            private: "private payload",
          }),
          {
            status: 429,
            headers: { "x-request-id": "req_http_123" },
          },
        ),
      ),
    });
    await provider.request({ input: "private prompt" }, undefined, observe);
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        status: "rate_limited",
        httpStatus: 429,
        errorCode: "insufficient_quota",
        requestId: "req_http_123",
      }),
    );
    expect(JSON.stringify(observe.mock.calls)).not.toMatch(/private/);
  });

  it("observes an HTTP error when optional details are missing", async () => {
    const observe = vi.fn();
    const provider = createModelProvider({
      getApiKey: () => "key",
      fetch: vi.fn().mockResolvedValue(new Response("not json", { status: 503 })),
    });
    await provider.request({ input: "x" }, undefined, observe);
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "api_error", httpStatus: 503 }),
    );
    expect(observe.mock.calls[0]![0]).not.toHaveProperty("errorCode");
    expect(observe.mock.calls[0]![0]).not.toHaveProperty("requestId");
  });

  it("keeps HTTP error observations when there is no body or its body exceeds the read limit", async () => {
    const tooLargeBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64 * 1024 + 1));
        controller.close();
      },
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(tooLargeBody, { status: 429 }));
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    const noBodyObservation = vi.fn();
    const largeBodyObservation = vi.fn();

    expect(
      await provider.request({ input: "no body" }, undefined, noBodyObservation),
    ).toMatchObject({
      status: "rate_limited",
      httpStatus: 429,
    });
    expect(noBodyObservation.mock.calls[0]![0]).not.toHaveProperty("errorCode");
    expect(
      await provider.request({ input: "large body" }, undefined, largeBodyObservation),
    ).toMatchObject({
      status: "rate_limited",
      httpStatus: 429,
    });
    expect(largeBodyObservation.mock.calls[0]![0]).not.toHaveProperty("errorCode");
    provider.dispose();
  });

  it("preserves HTTP failure details when the response body is locked", async () => {
    const observe = vi.fn();
    const response = new Response("unavailable", {
      status: 429,
      headers: { "x-request-id": "req_locked_123" },
    });
    const reader = response.body!.getReader();
    const provider = createModelProvider({
      getApiKey: () => "key",
      fetch: vi.fn().mockResolvedValue(response),
    });
    try {
      expect(await provider.request({ input: "x" }, undefined, observe)).toMatchObject({
        status: "rate_limited",
      });
      expect(observe).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          status: "rate_limited",
          httpStatus: 429,
          requestId: "req_locked_123",
        }),
      );
      expect(observe.mock.calls[0]![0]).not.toHaveProperty("errorCode");
    } finally {
      reader.releaseLock();
      provider.dispose();
    }
  });

  it.each([
    [1000, 100, "rate_limited"],
    [30, 30, "rate_limited"],
  ] as const)(
    "bounds a stalled HTTP error body with timeout %i",
    async (timeoutMs, elapsedMs, status) => {
      vi.useFakeTimers();
      const cancel = vi.fn();
      const observe = vi.fn();
      const body = new ReadableStream<Uint8Array>({ cancel });
      const provider = createModelProvider({
        getApiKey: () => "key",
        timeoutMs,
        fetch: vi.fn().mockResolvedValue(
          new Response(body, {
            status: 429,
            headers: { "x-request-id": "req_stalled_123" },
          }),
        ),
      });
      try {
        const pending = provider.request({ input: "x" }, undefined, observe);
        await vi.advanceTimersByTimeAsync(elapsedMs);
        expect(await pending).toMatchObject({ status });
        expect(observe).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            status,
            httpStatus: 429,
            requestId: "req_stalled_123",
          }),
        );
        expect(cancel).toHaveBeenCalledOnce();
      } finally {
        provider.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("times out when HTTP failure headers arrive after the deadline", async () => {
    vi.useFakeTimers();
    const responseReady = deferred<Response>();
    const observe = vi.fn();
    const provider = createModelProvider({
      getApiKey: () => "key",
      timeoutMs: 30,
      fetch: vi.fn().mockReturnValue(responseReady.promise),
    });
    try {
      const pending = provider.request({ input: "x" }, undefined, observe);
      await vi.advanceTimersByTimeAsync(30);
      expect(await pending).toMatchObject({ status: "timeout" });
      responseReady.resolve(
        new Response(null, {
          status: 429,
          headers: { "x-request-id": "req_late_123" },
        }),
      );
      await Promise.resolve();
      expect(observe).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ status: "timeout" }),
      );
      expect(observe.mock.calls[0]![0]).not.toHaveProperty("httpStatus");
      expect(observe.mock.calls[0]![0]).not.toHaveProperty("requestId");
    } finally {
      provider.dispose();
      vi.useRealTimers();
    }
  });

  it("times out an HTTP failure delivered after its deadline before the timer fires", async () => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const responseReady = deferred<Response>();
    const cancel = vi.fn();
    const observe = vi.fn();
    const provider = createModelProvider({
      getApiKey: () => "key",
      timeoutMs: 10,
      fetch: vi.fn().mockReturnValue(responseReady.promise),
    });
    try {
      const pending = provider.request({ input: "x" }, undefined, observe);
      await Promise.resolve();
      now = 11;
      responseReady.resolve({
        ok: false,
        status: 429,
        body: { cancel },
        headers: new Headers(),
      } as unknown as Response);

      expect(await pending).toEqual({ status: "timeout" });
      expect(cancel).toHaveBeenCalledOnce();
      expect(observe).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ status: "timeout" }),
      );
      expect(observe.mock.calls[0]![0]).not.toHaveProperty("httpStatus");
    } finally {
      provider.dispose();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("observes details from a failed response envelope with HTTP 200", async () => {
    const observe = vi.fn();
    const provider = createModelProvider({
      getApiKey: () => "key",
      fetch: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: "failed",
            error: { code: "server_error", message: "private message" },
          }),
          {
            status: 200,
            headers: { "x-request-id": "req_failed_123" },
          },
        ),
      ),
    });
    await provider.request({ input: "x" }, undefined, observe);
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        errorCode: "server_error",
        httpStatus: 200,
        requestId: "req_failed_123",
      }),
    );
    expect(JSON.stringify(observe.mock.calls)).not.toContain("private message");
  });

  it("does not add an error code when a failed response envelope has no code", async () => {
    const observe = vi.fn();
    const provider = createModelProvider({
      getApiKey: () => "key",
      fetch: vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ status: "failed", error: { message: "private message" } }), {
          status: 200,
        }),
      ),
    });

    expect(await provider.request({ input: "x" }, undefined, observe)).toMatchObject({
      status: "malformed",
    });
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "malformed", httpStatus: 200 }),
    );
    expect(observe.mock.calls[0]![0]).not.toHaveProperty("errorCode");
    expect(JSON.stringify(observe.mock.calls)).not.toContain("private message");
    provider.dispose();
  });

  it("retains request IDs when reading a successful response body fails", async () => {
    const observe = vi.fn();
    const provider = createModelProvider({
      getApiKey: () => "key",
      fetch: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ "x-request-id": "req_body_read_123" }),
        json: vi.fn().mockRejectedValue(new Error("private transport detail")),
      } as unknown as Response),
    });

    expect(await provider.request({ input: "x" }, undefined, observe)).toEqual({
      status: "transport_error",
    });
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        status: "transport_error",
        httpStatus: 200,
        requestId: "req_body_read_123",
      }),
    );
    expect(JSON.stringify(observe.mock.calls)).not.toContain("private transport detail");
    provider.dispose();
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

  it("falls back to global fetch when a WebSocket cannot be opened", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response(completed()));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal(
      "WebSocket",
      class {
        constructor() {
          throw new Error("unavailable");
        }
      },
    );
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
  it("sends explicit cache breakpoints for stable prefixes without prewarming", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      response({
        ...completed(),
        usage: {
          input_tokens: 10,
          output_tokens: 2,
          total_tokens: 12,
          input_tokens_details: { cached_tokens: 8 },
        },
      }),
    );
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    expect(
      await provider.request({
        input: partitionPrompt("stable", "live one"),
        instructions: "guide",
        maxOutputTokens: 42,
      }),
    ).toMatchObject({
      status: "completed",
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, cachedInputTokens: 8 },
    });
    expect(await provider.request({ input: partitionPrompt("stable", "live two") })).toMatchObject({
      status: "completed",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    const first = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    const second = JSON.parse(String(fetch.mock.calls[1]![1]?.body));
    expect(first).toEqual({
      model: modelForRoute("continuation"),
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "stable", prompt_cache_breakpoint: { mode: "explicit" } },
            { type: "input_text", text: "live one" },
          ],
        },
      ],
      instructions: "guide",
      max_output_tokens: 42,
      store: false,
      stream: false,
      reasoning: { effort: "none" },
      service_tier: "fast",
      text: { verbosity: "low" },
      prompt_cache_options: { mode: "explicit" },
    });
    expect(second.input).toEqual([
      {
        role: "user",
        content: [
          { type: "input_text", text: "stable", prompt_cache_breakpoint: { mode: "explicit" } },
          { type: "input_text", text: "live two" },
        ],
      },
    ]);
    expect(second.prompt_cache_options).toEqual({ mode: "explicit" });
  });

  it("sends empty-prefix partitions as plain strings without cache fields", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => response(completed()));
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    await provider.request({ input: partitionPrompt("", "live") });
    await provider.request({ input: "live" });
    const partitioned = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    const plain = JSON.parse(String(fetch.mock.calls[1]![1]?.body));
    expect(partitioned).toEqual(plain);
    expect(partitioned).toEqual({
      model: modelForRoute("continuation"),
      input: "live",
      reasoning: { effort: "none" },
      service_tier: "fast",
      text: { verbosity: "low" },
      store: false,
      stream: false,
    });
    expect(partitioned).not.toHaveProperty("prompt_cache_options");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("observes settlement once with a detached, sanitized usage snapshot", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      response({
        ...completed("private text"),
        usage: {
          input_tokens: 8,
          output_tokens: -1,
          total_tokens: 2.5,
          input_tokens_details: { cached_tokens: 3 },
        },
      }),
    );
    const observe = vi.fn();
    const result = await createModelProvider({ getApiKey: () => "secret", fetch }).request(
      { input: "prompt" },
      undefined,
      observe,
    );
    expect(observe).toHaveBeenCalledExactlyOnceWith({
      status: "completed",
      dispatchAttempts: 1,
      dispatchedAtMs: expect.any(Number),
      usage: { inputTokens: 8, cachedInputTokens: 3 },
    });
    expect(JSON.stringify(observe.mock.calls)).not.toMatch(/secret|private text|prompt/);
    if (result.usage) result.usage.inputTokens = 99;
    expect(observe.mock.calls[0]![0].usage.inputTokens).toBe(8);
  });

  it("counts fetch invocation even when fetch throws synchronously", async () => {
    const observe = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(() => {
      throw new Error("secret");
    });
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    expect(await provider.request({ input: "x" }, undefined, observe)).toMatchObject({
      status: "transport_error",
    });
    expect(observe).toHaveBeenCalledExactlyOnceWith({
      status: "transport_error",
      dispatchAttempts: 1,
      dispatchedAtMs: expect.any(Number),
    });
  });

  it("observes no dispatch for pre-abort, missing key, and synchronous credential abort", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const aborted = new AbortController();
    aborted.abort();
    const observe = vi.fn();
    const provider = createModelProvider({ getApiKey: () => undefined, fetch });
    await provider.request({ input: "x" }, aborted.signal, observe);
    await provider.request({ input: "x" }, undefined, observe);
    const duringKey = new AbortController();
    const other = createModelProvider({
      getApiKey: () => {
        duringKey.abort();
        return "key";
      },
      fetch,
    });
    await other.request({ input: "x" }, duringKey.signal, observe);
    expect(observe.mock.calls).toEqual([
      [{ status: "cancelled", dispatchAttempts: 0 }],
      [{ status: "authentication", dispatchAttempts: 0 }],
      [{ status: "cancelled", dispatchAttempts: 0 }],
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("observes busy and queued cancellation once and ignores late active responses", async () => {
    const pending = deferred<Response>();
    const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(pending.promise);
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    const activeController = new AbortController();
    const queuedController = new AbortController();
    const activeObserver = vi.fn();
    const queuedObserver = vi.fn();
    const busyObserver = vi.fn();
    const active = provider.request({ input: "active" }, activeController.signal, activeObserver);
    const queued = provider.request({ input: "queued" }, queuedController.signal, queuedObserver);
    await provider.request({ input: "busy" }, undefined, busyObserver);
    queuedController.abort();
    activeController.abort();
    await Promise.all([active, queued]);
    pending.resolve(response(completed()));
    await Promise.resolve();
    expect(activeObserver).toHaveBeenCalledExactlyOnceWith({
      status: "cancelled",
      dispatchAttempts: 1,
      dispatchedAtMs: expect.any(Number),
    });
    expect(queuedObserver).toHaveBeenCalledExactlyOnceWith({
      status: "cancelled",
      dispatchAttempts: 0,
    });
    expect(busyObserver).toHaveBeenCalledExactlyOnceWith({ status: "busy", dispatchAttempts: 0 });
  });

  it("isolates throwing and reentrant observers from queue settlement", async () => {
    const pending = deferred<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(async () => response(completed()));
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    const controller = new AbortController();
    let reentrant: Promise<unknown> | undefined;
    const first = provider.request({ input: "one" }, controller.signal, () => {
      controller.abort();
      reentrant = provider.request({ input: "three" });
      throw new Error("observer");
    });
    const second = provider.request({ input: "two" });
    pending.resolve(response(completed()));
    expect(await first).toMatchObject({ status: "completed" });
    expect(await second).toMatchObject({ status: "completed" });
    expect(await reentrant).toMatchObject({ status: "completed" });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("records dispatch time after queue wait in the performance clock", async () => {
    vi.useFakeTimers();
    try {
      const pending = deferred<Response>();
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockReturnValueOnce(pending.promise)
        .mockImplementation(async () => response(completed()));
      const provider = createModelProvider({ getApiKey: () => "key", fetch });
      const first = provider.request({ input: "first" });
      const observed = vi.fn();
      const submittedAt = performance.now();
      const second = provider.request({ input: "second" }, undefined, observed);
      await vi.advanceTimersByTimeAsync(10);
      const beforeDispatch = performance.now();
      pending.resolve(response(completed()));
      await first;
      await second;
      const dispatchedAt = observed.mock.calls[0]![0].dispatchedAtMs;
      expect(dispatchedAt).toBeGreaterThan(submittedAt);
      expect(dispatchedAt).toBeGreaterThanOrEqual(beforeDispatch);
      expect(dispatchedAt).toBeLessThanOrEqual(performance.now());
    } finally {
      vi.useRealTimers();
    }
  });

  it("observes a queued deadline with no dispatch timestamp", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(new Promise(() => {}));
      const provider = createModelProvider({ getApiKey: () => "key", fetch, timeoutMs: 10 });
      const first = provider.request({ input: "first" });
      const observed = vi.fn();
      const second = provider.request({ input: "second" }, undefined, observed);
      await vi.advanceTimersByTimeAsync(10);
      await Promise.all([first, second]);
      expect(observed).toHaveBeenCalledExactlyOnceWith({ status: "timeout", dispatchAttempts: 0 });
    } finally {
      vi.useRealTimers();
    }
  });
  it("absorbs an asynchronously rejected observer while advancing the queue", async () => {
    const pending = deferred<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(async () => response(completed()));
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    const observer = vi.fn(async () => {
      await Promise.resolve();
      throw new Error("observer failed");
    });
    const first = provider.request({ input: "first" }, undefined, observer);
    const second = provider.request({ input: "second" });
    pending.resolve(response(completed()));
    expect(await first).toMatchObject({ status: "completed" });
    expect(await second).toMatchObject({ status: "completed" });
    await Promise.resolve();
    expect(observer).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("does not dispatch if serialization synchronously aborts the request", async () => {
    const controller = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const observer = vi.fn();
    const provider = createModelProvider({ getApiKey: () => "key", fetch });
    const input = {
      input: "x",
      get instructions() {
        controller.abort();
        return "guide";
      },
    };
    expect(await provider.request(input, controller.signal, observer)).toMatchObject({
      status: "cancelled",
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(observer).toHaveBeenCalledExactlyOnceWith({ status: "cancelled", dispatchAttempts: 0 });
  });
});
