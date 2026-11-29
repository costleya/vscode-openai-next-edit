import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createModelProvider } from "../src/provider/index";
import { createResponsesSocket } from "../src/provider/websocket";
import { partitionPrompt } from "../src/provider-cache";
import { requestCompletionResult } from "../src/completion";
import { generateNextEdit } from "../src/edits";

const completed = (text: string) => ({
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

class FakeSocket extends EventTarget {
  static instances: FakeSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readyState = FakeSocket.CONNECTING;
  readonly sent: Record<string, unknown>[] = [];
  readonly close = vi.fn(() => {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  });
  private waiters: (() => void)[] = [];

  constructor(
    readonly url: string,
    readonly options?: unknown,
  ) {
    super();
    FakeSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = FakeSocket.OPEN;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(data: string) {
    this.sent.push(JSON.parse(data));
    this.waiters.splice(0).forEach((resolve) => resolve());
  }

  async untilSent(count: number) {
    while (this.sent.length < count)
      await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  message(value: unknown) {
    const event = value as { type: string; response?: Record<string, unknown> };
    if (event.type === "response.completed" || event.type === "response.incomplete") {
      const id = `response-${this.sent.length}`;
      this.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "response.created", response: { id } }),
        }),
      );
      event.response = { ...event.response, id };
    }
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  FakeSocket.instances = [];
});

describe("Responses WebSocket transport", () => {
  it("sends the direct completion and next-edit route models over the production transport", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const text = "const x = ;";
    const cursor = "const x = ".length;
    const selection = { start: cursor, end: cursor };
    const context = {
      active: { root: 0, path: "test.ts", text, start: 0 },
      cursor,
      selection,
      diagnostics: [],
      related: [],
    };
    const snapshot = { uri: "file:///test.ts", text, version: 1, cursor, selection };
    try {
      const completion = requestCompletionResult(
        { ...context, languageId: "typescript" },
        provider,
      );
      const socket = FakeSocket.instances[0]!;
      await socket.untilSent(1);
      expect(socket.sent[0]).toMatchObject({ model: "gpt-6-luna", service_tier: "fast" });
      socket.message({ type: "response.completed", response: completed("<|no_completion|>") });
      await completion;
      const edit = generateNextEdit({ snapshot, context, history: [] }, provider);
      await socket.untilSent(2);
      expect(socket.sent[1]).toMatchObject({ model: "gpt-6.1-terra", service_tier: "fast" });
      socket.message({ type: "response.completed", response: completed('{"kind":"no_edit"}') });
      await edit;
    } finally {
      provider.dispose();
    }
  });

  it("waits for the terminal response rather than returning text deltas", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    let settled = false;
    const result = provider.request({ input: "x" }).then((outcome) => {
      settled = true;
      return outcome;
    });
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message({ type: "response.output_text.delta", delta: "partial" });
    await Promise.resolve();
    expect(settled).toBe(false);
    socket.message({ type: "response.completed", response: completed("complete") });
    expect(await result).toMatchObject({ status: "completed", text: "complete" });
    provider.dispose();
  });

  it("does not open a socket for an already aborted turn", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const controller = new AbortController();
    controller.abort();
    const transport = createResponsesSocket();
    const sent = vi.fn();
    expect(await transport.request("key", {}, controller.signal, sent)).toEqual({ kind: "error" });
    expect(FakeSocket.instances).toHaveLength(0);
    expect(sent).not.toHaveBeenCalled();
    transport.close();
  });

  it("falls back to HTTP when opening fails before sending", async () => {
    class FailedSocket extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      readonly readyState = FailedSocket.CONNECTING;
      readonly close = vi.fn();
      readonly send = vi.fn();
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event("error")));
      }
    }
    vi.stubGlobal("WebSocket", FailedSocket);
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(completed("fallback"))));
    vi.stubGlobal("fetch", fetch);
    const provider = createModelProvider({ getApiKey: () => "key" });
    expect(await provider.request({ input: "x" })).toMatchObject({
      status: "completed",
      text: "fallback",
    });
    expect(fetch).toHaveBeenCalledOnce();
    provider.dispose();
  });

  it("authenticates and reuses a connection for sequential independent requests", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const provider = createModelProvider({ getApiKey: () => "secret", model: "test-model" });
    const first = provider.request({
      input: partitionPrompt("stable", "live"),
      instructions: "guide",
      maxOutputTokens: 42,
    });
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    expect(socket.url).toBe("wss://api.openai.com/v1/responses");
    expect(socket.options).toEqual({ headers: { Authorization: "Bearer secret" } });
    expect(socket.sent[0]).toMatchObject({
      type: "response.create",
      model: "test-model",
      instructions: "guide",
      max_output_tokens: 42,
      store: false,
      service_tier: "fast",
      prompt_cache_options: { mode: "explicit" },
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "stable", prompt_cache_breakpoint: { mode: "explicit" } },
            { type: "input_text", text: "live" },
          ],
        },
      ],
    });
    expect(socket.sent[0]).not.toHaveProperty("stream");
    expect(socket.sent[0]).not.toHaveProperty("previous_response_id");
    socket.message({ type: "response.completed", response: completed("first") });
    expect(await first).toMatchObject({ status: "completed", text: "first" });
    const second = provider.request({ input: "next" });
    await socket.untilSent(2);
    expect(socket.sent[1]).toMatchObject({ type: "response.create", input: "next" });
    expect(socket.sent[1]).not.toHaveProperty("previous_response_id");
    socket.message({ type: "response.completed", response: completed("second") });
    expect(await second).toMatchObject({ status: "completed", text: "second" });
    expect(FakeSocket.instances).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
    provider.dispose();
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it.each([
    [
      {
        type: "response.incomplete",
        response: {
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [],
        },
      },
      "incomplete",
    ],
    [
      {
        type: "response.completed",
        response: {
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
      },
      "refused",
    ],
  ])("classifies terminal events", async (event, status) => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const result = provider.request({ input: "x" });
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message(event);
    expect(await result).toMatchObject({ status });
    provider.dispose();
  });

  it("isolates cancellation and late messages, without replaying the paid request", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const controller = new AbortController();
    const first = provider.request({ input: "first" }, controller.signal);
    const old = FakeSocket.instances[0]!;
    await old.untilSent(1);
    controller.abort();
    expect(await first).toMatchObject({ status: "cancelled" });
    expect(old.close).toHaveBeenCalled();
    const next = provider.request({ input: "next" });
    const fresh = FakeSocket.instances[1]!;
    await fresh.untilSent(1);
    old.message({ type: "response.completed", response: completed("stale") });
    fresh.message({ type: "response.completed", response: completed("fresh") });
    expect(await next).toMatchObject({ status: "completed", text: "fresh" });
    expect(old.sent).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
    provider.dispose();
  });

  it("closes a connection when the key changes and authenticates the next connection", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    let key = "first";
    const provider = createModelProvider({ getApiKey: () => key });
    const first = provider.request({ input: "first" });
    const old = FakeSocket.instances[0]!;
    await old.untilSent(1);
    old.message({ type: "response.completed", response: completed("one") });
    await first;
    key = "second";
    const next = provider.request({ input: "second" });
    const fresh = FakeSocket.instances[1]!;
    await fresh.untilSent(1);
    expect(old.close).toHaveBeenCalled();
    expect(fresh.options).toEqual({ headers: { Authorization: "Bearer second" } });
    fresh.message({ type: "response.completed", response: completed("two") });
    expect(await next).toMatchObject({ status: "completed", text: "two" });
    provider.dispose();
  });

  it("closes the existing connection when credentials are removed", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    let key: string | undefined = "key";
    const provider = createModelProvider({ getApiKey: () => key });
    const first = provider.request({ input: "first" });
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message({ type: "response.completed", response: completed("first") });
    await first;
    key = undefined;
    expect(await provider.request({ input: "next" })).toMatchObject({ status: "authentication" });
    expect(socket.close).toHaveBeenCalledOnce();
    expect(socket.sent).toHaveLength(1);
    provider.dispose();
  });

  it("does not retry a request after a socket closes following send", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const first = provider.request({ input: "first" });
    const old = FakeSocket.instances[0]!;
    await old.untilSent(1);
    old.dispatchEvent(new Event("close"));
    expect(await first).toMatchObject({ status: "transport_error" });
    expect(fetch).not.toHaveBeenCalled();
    const next = provider.request({ input: "next" });
    const fresh = FakeSocket.instances[1]!;
    await fresh.untilSent(1);
    fresh.message({ type: "response.completed", response: completed("fresh") });
    expect(await next).toMatchObject({ status: "completed", text: "fresh" });
    expect(old.sent).toHaveLength(1);
    provider.dispose();
  });

  it.each(["{", "null", "42", "{}", '{"type":42}'])(
    "reports malformed event %s without replay and isolates the next request",
    async (data) => {
      vi.stubGlobal("WebSocket", FakeSocket);
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const provider = createModelProvider({ getApiKey: () => "key" });
      const first = provider.request({ input: "first" });
      const old = FakeSocket.instances[0]!;
      await old.untilSent(1);
      old.dispatchEvent(new MessageEvent("message", { data }));
      expect(await first).toMatchObject({ status: "malformed" });
      expect(old.close).toHaveBeenCalledOnce();
      const next = provider.request({ input: "next" });
      const fresh = FakeSocket.instances[1]!;
      await fresh.untilSent(1);
      old.message({ type: "response.completed", response: completed("stale") });
      fresh.message({ type: "response.completed", response: completed("fresh") });
      expect(await next).toMatchObject({ status: "completed", text: "fresh" });
      expect(old.sent).toHaveLength(1);
      expect(fetch).not.toHaveBeenCalled();
      provider.dispose();
    },
  );

  it.each(["response.created", "response.completed", "response.incomplete", "response.failed"])(
    "rejects %s without a response ID after creation",
    async (type) => {
      vi.stubGlobal("WebSocket", FakeSocket);
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const provider = createModelProvider({ getApiKey: () => "key" });
      const pending = provider.request({ input: "first" });
      const socket = FakeSocket.instances[0]!;
      await socket.untilSent(1);
      socket.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "response.created", response: { id: "current" } }),
        }),
      );
      socket.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify({ type, response: {} }) }),
      );
      expect(await pending).toMatchObject({ status: "malformed" });
      expect(socket.close).toHaveBeenCalledOnce();
      expect(socket.sent).toHaveLength(1);
      expect(fetch).not.toHaveBeenCalled();
      provider.dispose();
    },
  );

  it("ignores a failure for another response and accepts the matching completion", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const pending = provider.request({ input: "x" });
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    const emit = (value: unknown) =>
      socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
    emit({ type: "response.created", response: { id: "current" } });
    emit({
      type: "response.failed",
      response: { id: "other", error: { code: "invalid_api_key" } },
    });
    emit({ type: "response.completed", response: { ...completed("good"), id: "current" } });
    expect(await pending).toMatchObject({ status: "completed", text: "good" });
    provider.dispose();
  });

  it.each([
    [{ code: "invalid_api_key" }, "authentication", 401],
    [{ code: "rate_limit_exceeded" }, "rate_limited", 429],
    [{ code: "other" }, "api_error", undefined],
    [null, "api_error", undefined],
  ])(
    "classifies response.failed errors without exposing details",
    async (error, status, httpStatus) => {
      vi.stubGlobal("WebSocket", FakeSocket);
      const provider = createModelProvider({ getApiKey: () => "key" });
      const pending = provider.request({ input: "x" });
      const socket = FakeSocket.instances[0]!;
      await socket.untilSent(1);
      socket.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "response.created", response: { id: "current" } }),
        }),
      );
      socket.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "response.failed", response: { id: "current", error } }),
        }),
      );
      const outcome = await pending;
      expect(outcome).toMatchObject({ status });
      if (httpStatus === undefined) expect(outcome).not.toHaveProperty("httpStatus");
      else expect(outcome).toMatchObject({ httpStatus });
      provider.dispose();
    },
  );

  it("reconnects after an idle socket closes", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const first = provider.request({ input: "first" });
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message({ type: "response.completed", response: completed("one") });
    await first;
    socket.readyState = 3;
    const next = provider.request({ input: "next" });
    const fresh = FakeSocket.instances[1]!;
    await fresh.untilSent(1);
    fresh.message({ type: "response.completed", response: completed("two") });
    expect(await next).toMatchObject({ status: "completed", text: "two" });
    provider.dispose();
    provider.dispose();
    expect(fresh.close).toHaveBeenCalledOnce();
  });

  it("does not fall back when send throws", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const send = vi.spyOn(FakeSocket.prototype, "send").mockImplementation(() => {
      throw new Error("failed");
    });
    const provider = createModelProvider({ getApiKey: () => "key" });
    expect(await provider.request({ input: "x" })).toMatchObject({ status: "transport_error" });
    expect(send).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    provider.dispose();
    send.mockRestore();
  });

  it.each([
    [401, "authentication"],
    [429, "rate_limited"],
    [500, "api_error"],
  ])("classifies and sanitizes API error %i", async (code, status) => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "secret" });
    const result = provider.request({ input: "x" });
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message({ type: "error", status: code, error: { message: "secret" } });
    const outcome = await result;
    expect(outcome).toMatchObject({ status, httpStatus: code });
    expect(JSON.stringify(outcome)).not.toContain("secret");
    provider.dispose();
  });

  it("closes the socket on timeout and discards its late result", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const provider = createModelProvider({ getApiKey: () => "key", timeoutMs: 10 });
    const first = provider.request({ input: "first" });
    const old = FakeSocket.instances[0]!;
    await vi.runAllTicks();
    await old.untilSent(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(await first).toMatchObject({ status: "timeout" });
    expect(old.close).toHaveBeenCalled();
    old.message({ type: "response.completed", response: completed("late") });
    expect(fetch).not.toHaveBeenCalled();
    provider.dispose();
  });

  it("ignores a previous response's late terminal event on a reused socket", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const first = provider.request({ input: "first" });
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message({ type: "response.completed", response: completed("first") });
    await first;
    const next = provider.request({ input: "next" });
    await socket.untilSent(2);
    socket.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "response.completed",
          response: { ...completed("stale"), id: "response-1" },
        }),
      }),
    );
    socket.message({ type: "response.completed", response: completed("fresh") });
    expect(await next).toMatchObject({ status: "completed", text: "fresh" });
    provider.dispose();
  });

  it("ignores delayed creation and completion events from the previous turn", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const first = provider.request({ input: "first" });
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message({ type: "response.completed", response: completed("first") });
    await first;
    const next = provider.request({ input: "next" });
    await socket.untilSent(2);
    const emit = (value: unknown) =>
      socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
    emit({ type: "response.created", response: { id: "response-1" } });
    emit({ type: "response.completed", response: { ...completed("stale"), id: "response-1" } });
    socket.message({ type: "response.completed", response: completed("fresh") });
    expect(await next).toMatchObject({ status: "completed", text: "fresh" });
    provider.dispose();
  });

  it("classifies a top-level API error code without exposing its message", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "secret" });
    const result = provider.request({ input: "x" });
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message({ type: "error", code: "invalid_api_key", message: "secret" });
    const outcome = await result;
    expect(outcome).toMatchObject({ status: "authentication", httpStatus: 401 });
    expect(JSON.stringify(outcome)).not.toContain("secret");
    provider.dispose();
  });
});
