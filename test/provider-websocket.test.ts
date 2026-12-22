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

type EventEmitter = (value: unknown) => void;

const emitSocketEvent =
  (socket: FakeSocket): EventEmitter =>
  (value) =>
    socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));

const emitCreated = (emit: EventEmitter, responseId = "current") =>
  emit({ type: "response.created", response: { id: responseId } });

const emitAssistantItem = (
  emit: EventEmitter,
  itemId = "item",
  outputIndex = 0,
  responseId?: string,
) =>
  emit({
    type: "response.output_item.added",
    ...(responseId ? { response_id: responseId } : {}),
    output_index: outputIndex,
    item: { id: itemId, type: "message", role: "assistant" },
  });

const emitTextDelta = (
  emit: EventEmitter,
  delta: unknown,
  itemId = "item",
  outputIndex = 0,
  contentIndex = 0,
  responseId?: string,
) =>
  emit({
    type: "response.output_text.delta",
    ...(responseId ? { response_id: responseId } : {}),
    item_id: itemId,
    output_index: outputIndex,
    content_index: contentIndex,
    delta,
  });

const emitTextDone = (
  emit: EventEmitter,
  text: unknown,
  itemId = "item",
  outputIndex = 0,
  contentIndex = 0,
) =>
  emit({
    type: "response.output_text.done",
    item_id: itemId,
    output_index: outputIndex,
    content_index: contentIndex,
    text,
  });

const beginStream = async (
  provider: ReturnType<typeof createModelProvider>,
  observer: (delta: string) => void = vi.fn(),
  input = "x",
  responseId = "current",
) => {
  const previousSocket = FakeSocket.instances.at(-1);
  const previousSent = previousSocket?.sent.length ?? 0;
  const pending = provider.request({ input }, undefined, undefined, observer);
  const socket = FakeSocket.instances.at(-1)!;
  await socket.untilSent(socket === previousSocket ? previousSent + 1 : 1);
  const emit = emitSocketEvent(socket);
  emitCreated(emit, responseId);
  return { pending, socket, emit, observer };
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  FakeSocket.instances = [];
});

describe("Responses WebSocket transport", () => {
  it("delivers only matching text fragments before the authoritative terminal response", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const delta = vi.fn();
    const { pending, emit } = await beginStream(provider, delta);
    emitAssistantItem(emit, "stale-item", 0, "stale");
    emitAssistantItem(emit);
    emitTextDelta(emit, "stale", "item", 0, 0, "stale");
    emitTextDelta(emit, "hello");
    expect(delta).toHaveBeenCalledExactlyOnceWith("hello");
    emitTextDone(emit, "hello");
    emit({
      type: "response.completed",
      response: {
        ...completed("hello"),
        id: "current",
        output: [{ ...completed("hello").output[0], id: "item" }],
      },
    });
    expect(await pending).toMatchObject({ status: "completed", text: "hello" });
    provider.dispose();
  });

  it("isolates reused item IDs and delivers the next response's text", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const emit = (value: unknown) =>
      FakeSocket.instances[0]!.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify(value) }),
      );
    const first = provider.request({ input: "first" }, undefined, undefined, vi.fn());
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    emit({ type: "response.created", response: { id: "first-response" } });
    emit({
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "reused-item", type: "message", role: "assistant" },
    });
    emit({ type: "response.completed", response: { ...completed(""), id: "first-response" } });
    expect(await first).toMatchObject({ status: "completed" });

    const delta = vi.fn();
    const second = provider.request({ input: "second" }, undefined, undefined, delta);
    await socket.untilSent(2);
    emit({ type: "response.created", response: { id: "second-response" } });
    emit({
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "reused-item", type: "message", role: "assistant" },
    });
    emit({
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "fresh-item", type: "message", role: "assistant" },
    });
    emit({
      type: "response.output_text.delta",
      item_id: "reused-item",
      output_index: 0,
      content_index: 0,
      delta: "stale",
    });
    emit({
      type: "response.output_text.delta",
      item_id: "fresh-item",
      output_index: 0,
      content_index: 0,
      delta: "fresh",
    });
    emit({
      type: "response.output_text.done",
      item_id: "fresh-item",
      output_index: 0,
      content_index: 0,
      text: "fresh",
    });
    emit({
      type: "response.completed",
      response: {
        ...completed("fresh"),
        id: "second-response",
        output: [{ ...completed("fresh").output[0], id: "fresh-item" }],
      },
    });
    expect(delta).toHaveBeenCalledExactlyOnceWith("fresh");
    expect(await second).toMatchObject({ status: "completed", text: "fresh" });
    provider.dispose();
  });

  it("ignores non-message output items before streaming the assistant message", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const delta = vi.fn();
    const { pending, emit } = await beginStream(provider, delta);
    emit({
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "reasoning", type: "reasoning" },
    });
    emitAssistantItem(emit, "item", 1);
    emitTextDelta(emit, "hello", "item", 1);
    emitTextDone(emit, "hello", "item", 1);
    emit({
      type: "response.completed",
      response: {
        ...completed("hello"),
        id: "current",
        output: [
          { id: "reasoning", type: "reasoning" },
          { ...completed("hello").output[0], id: "item" },
        ],
      },
    });
    expect(delta).toHaveBeenCalledExactlyOnceWith("hello");
    expect(await pending).toMatchObject({ status: "completed", text: "hello" });
    provider.dispose();
  });

  it("does not let a throwing text observer affect the terminal result", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const observer = vi.fn(() => {
      throw new Error("observer failed");
    });
    const { pending, emit } = await beginStream(provider, observer);
    emitAssistantItem(emit);
    emitTextDelta(emit, "hello");
    emitTextDone(emit, "hello");
    emit({
      type: "response.completed",
      response: {
        ...completed("hello"),
        id: "current",
        output: [{ ...completed("hello").output[0], id: "item" }],
      },
    });
    expect(observer).toHaveBeenCalledExactlyOnceWith("hello");
    expect(await pending).toMatchObject({ status: "completed", text: "hello" });
    provider.dispose();
  });

  it("contains observer exceptions at the socket boundary", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const transport = createResponsesSocket();
    const observer = vi.fn(() => {
      throw new Error("observer failed");
    });
    const pending = transport.request("key", {}, new AbortController().signal, vi.fn(), observer);
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    const emit = emitSocketEvent(socket);
    emitCreated(emit);
    emitAssistantItem(emit);
    expect(() =>
      emit({
        type: "response.output_text.delta",
        item_id: "item",
        output_index: 0,
        content_index: 0,
        delta: "hello",
      }),
    ).not.toThrow();
    emitTextDone(emit, "hello");
    emit({
      type: "response.completed",
      response: {
        ...completed("hello"),
        id: "current",
        output: [{ ...completed("hello").output[0], id: "item" }],
      },
    });
    expect(observer).toHaveBeenCalledExactlyOnceWith("hello");
    expect(await pending).toMatchObject({ kind: "response" });
    transport.close();
  });

  it.each([
    {
      label: "invalid assistant item",
      addItem: false,
      event: {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "item", type: "message", role: "user" },
      },
    },
    {
      label: "null output item",
      addItem: false,
      event: { type: "response.output_item.added", output_index: 0, item: null },
    },
    {
      label: "array output item",
      addItem: false,
      event: { type: "response.output_item.added", output_index: 0, item: [] },
    },
    {
      label: "text without an item",
      addItem: false,
      event: {
        type: "response.output_text.delta",
        item_id: "item",
        output_index: 0,
        content_index: 0,
        delta: "x",
      },
    },
    {
      label: "invalid content index",
      addItem: true,
      event: {
        type: "response.output_text.delta",
        item_id: "item",
        output_index: 0,
        content_index: -1,
        delta: "x",
      },
    },
    {
      label: "non-text delta",
      addItem: true,
      event: {
        type: "response.output_text.delta",
        item_id: "item",
        output_index: 0,
        content_index: 0,
        delta: 42,
      },
    },
  ])("rejects malformed streamed $label", async ({ addItem, event }) => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const { pending, socket, emit } = await beginStream(provider);
    if (addItem) {
      emitAssistantItem(emit);
    }
    emit(event);
    expect(await pending).toMatchObject({ status: "malformed" });
    expect(socket.close).toHaveBeenCalledOnce();
    provider.dispose();
  });

  it("rejects a completed streamed response that omits the text-done event", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const { pending, emit } = await beginStream(provider);
    emitAssistantItem(emit);
    emitTextDelta(emit, "partial");
    emit({
      type: "response.completed",
      response: {
        ...completed("partial"),
        id: "current",
        output: [{ ...completed("partial").output[0], id: "item" }],
      },
    });
    expect(await pending).toMatchObject({ status: "malformed" });
    provider.dispose();
  });

  it.each([
    {
      label: "a changed content identity",
      events: [
        {
          type: "response.output_text.delta",
          item_id: "item",
          output_index: 0,
          content_index: 0,
          delta: "hello",
        },
        {
          type: "response.output_text.delta",
          item_id: "item",
          output_index: 0,
          content_index: 1,
          delta: "!",
        },
      ],
    },
    {
      label: "a delta after text is done",
      events: [
        {
          type: "response.output_text.done",
          item_id: "item",
          output_index: 0,
          content_index: 0,
          text: "hello",
        },
        {
          type: "response.output_text.delta",
          item_id: "item",
          output_index: 0,
          content_index: 0,
          delta: "!",
        },
      ],
    },
    {
      label: "a text-done value that differs from its deltas",
      events: [
        {
          type: "response.output_text.delta",
          item_id: "item",
          output_index: 0,
          content_index: 0,
          delta: "hello",
        },
        {
          type: "response.output_text.done",
          item_id: "item",
          output_index: 0,
          content_index: 0,
          text: "different",
        },
      ],
    },
  ])("rejects streamed responses with $label", async ({ events }) => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const { pending, emit } = await beginStream(provider);
    emitAssistantItem(emit);
    events.forEach(emit);
    expect(await pending).toMatchObject({ status: "malformed" });
    provider.dispose();
  });

  it("rejects a second assistant message item in the same response", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const { pending, emit } = await beginStream(provider);
    emitAssistantItem(emit, "first");
    emit({
      type: "response.output_item.added",
      output_index: 1,
      item: { id: "second", type: "message", role: "assistant" },
    });
    expect(await pending).toMatchObject({ status: "malformed" });
    provider.dispose();
  });

  it.each([
    ["a non-object message item", null],
    ["missing content array", { id: "item", type: "message" }],
    ["missing text part", { id: "item", type: "message", content: [] }],
    [
      "different final text",
      { id: "item", type: "message", content: [{ type: "output_text", text: "different" }] },
    ],
    [
      "an extra terminal text part",
      {
        id: "item",
        type: "message",
        content: [
          { type: "output_text", text: "hello" },
          { type: "output_text", text: "extra" },
        ],
      },
    ],
  ])("rejects a streamed response with %s in its terminal output", async (_label, item) => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const { pending, emit } = await beginStream(provider);
    emitAssistantItem(emit);
    emitTextDelta(emit, "hello");
    emitTextDone(emit, "hello");
    emit({
      type: "response.completed",
      response: {
        ...completed("hello"),
        id: "current",
        output: [item],
      },
    });
    expect(await pending).toMatchObject({ status: "malformed" });
    provider.dispose();
  });

  it("rejects a streamed response with a non-array terminal output", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const { pending, emit } = await beginStream(provider);
    emitAssistantItem(emit);
    emitTextDelta(emit, "hello");
    emitTextDone(emit, "hello");
    emit({
      type: "response.completed",
      response: { ...completed("hello"), id: "current", output: "invalid" },
    });
    expect(await pending).toMatchObject({ status: "malformed" });
    provider.dispose();
  });

  it("stops delivering fragments after cancellation", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const controller = new AbortController();
    const delta = vi.fn();
    const pending = provider.request({ input: "x" }, controller.signal, undefined, delta);
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    const emit = (value: unknown) =>
      socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
    emit({ type: "response.created", response: { id: "current" } });
    emit({
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "item", type: "message", role: "assistant" },
    });
    controller.abort();
    emit({
      type: "response.output_text.delta",
      item_id: "item",
      output_index: 0,
      content_index: 0,
      delta: "late",
    });
    expect(await pending).toMatchObject({ status: "cancelled" });
    expect(delta).not.toHaveBeenCalled();
    provider.dispose();
  });

  it("sends the direct completion and next-edit route models over the production transport", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const provider = createModelProvider({ getApiKey: () => "key" });
    const text = "// Existing code\nconst x = ;\nconst y = x;";
    const cursor = text.indexOf(";");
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
      expect(socket.sent[0].text).toEqual({ verbosity: "low" });
      expect(socket.sent[0].text).not.toHaveProperty("format");
      expect(JSON.parse(String(socket.sent[0].input))).toEqual({
        languageId: "typescript",
        prefix: "// Existing code\n",
        before: "const x = ",
        after: ";",
        suffix: "\nconst y = x;",
      });
      socket.message({ type: "response.completed", response: completed("const x = 1;") });
      expect(await completion).toEqual({ status: "edit", edit: { offset: cursor, text: "1" } });
      const edit = generateNextEdit({ snapshot, context, history: [] }, provider);
      await socket.untilSent(2);
      expect(socket.sent[1]).toMatchObject({
        model: "gpt-6.1-terra",
        service_tier: "fast",
        text: { format: { type: "json_schema", name: "next_edit", strict: true } },
      });
      socket.message({ type: "response.completed", response: completed('{"edit":null}') });
      expect(await edit).toMatchObject({ status: "no_edit" });
    } finally {
      provider.dispose();
    }
  });

  it("sends a strict JSON schema as the WebSocket text format", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const schema = {
      type: "object",
      properties: { kind: { type: "string", enum: ["no_edit"] } },
      required: ["kind"],
      additionalProperties: false,
    };
    const provider = createModelProvider({ getApiKey: () => "key" });
    const pending = provider.request({
      input: "prompt",
      responseSchema: { name: "next_edit", schema, strict: true },
    });
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    expect(socket.sent[0]!.text).toEqual({
      verbosity: "low",
      format: { type: "json_schema", name: "next_edit", schema, strict: true },
    });
    socket.message({ type: "response.completed", response: completed('{"kind":"no_edit"}') });
    expect(await pending).toMatchObject({ status: "completed", text: '{"kind":"no_edit"}' });
    provider.dispose();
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

  it("observes WebSocket API error details without exposing the event payload", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const observe = vi.fn();
    const provider = createModelProvider({ getApiKey: () => "key" });
    const pending = provider.request({ input: "private prompt" }, undefined, observe);
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message({
      type: "error",
      status: 429,
      headers: { "x-request-id": "req_ws_123" },
      error: { code: "rate_limit_exceeded", message: "private message" },
      private: "private payload",
    });
    await pending;
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        status: "rate_limited",
        httpStatus: 429,
        errorCode: "rate_limit_exceeded",
        requestId: "req_ws_123",
      }),
    );
    expect(JSON.stringify(observe.mock.calls)).not.toMatch(/private/);
    provider.dispose();
  });

  it("does not report an inferred HTTP status when a WebSocket error omits it", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const observe = vi.fn();
    const provider = createModelProvider({ getApiKey: () => "key" });
    const pending = provider.request({ input: "x" }, undefined, observe);
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message({ type: "error", error: { code: "invalid_api_key" } });
    await pending;
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "authentication", errorCode: "invalid_api_key" }),
    );
    expect(observe.mock.calls[0]![0]).not.toHaveProperty("httpStatus");
    expect(observe.mock.calls[0]![0]).not.toHaveProperty("requestId");
    provider.dispose();
  });

  it("notifies an API failure when a WebSocket error has no metadata", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const observe = vi.fn();
    const provider = createModelProvider({ getApiKey: () => "key" });
    const pending = provider.request({ input: "x" }, undefined, observe);
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message({ type: "error" });
    expect(await pending).toMatchObject({ status: "api_error" });
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "api_error" }),
    );
    expect(observe.mock.calls[0]![0]).not.toHaveProperty("httpStatus");
    expect(observe.mock.calls[0]![0]).not.toHaveProperty("errorCode");
    expect(observe.mock.calls[0]![0]).not.toHaveProperty("requestId");
    provider.dispose();
  });

  it("observes status_code and a mixed-case request ID header on a nested WebSocket error", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const observe = vi.fn();
    const provider = createModelProvider({ getApiKey: () => "key" });
    const pending = provider.request({ input: "x" }, undefined, observe);
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message({
      type: "error",
      error: {
        code: "rate_limit_exceeded",
        status_code: 429,
        headers: { "X-Request-Id": "req_nested_123" },
      },
    });
    await pending;
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        status: "rate_limited",
        httpStatus: 429,
        errorCode: "rate_limit_exceeded",
        requestId: "req_nested_123",
      }),
    );
    provider.dispose();
  });

  it("uses explicit request_id fields before falling back to error headers", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const observe = vi.fn();
    const provider = createModelProvider({ getApiKey: () => "key" });
    const pending = provider.request({ input: "x" }, undefined, observe);
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message({
      type: "error",
      request_id: "req_explicit_123",
      headers: { "x-request-id": "req_header_456" },
      error: { request_id: "req_error_789" },
    });

    expect(await pending).toMatchObject({ status: "api_error" });
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "api_error", requestId: "req_error_789" }),
    );
    provider.dispose();
  });

  it("does not attach an error code to a failed socket response without one", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const observe = vi.fn();
    const provider = createModelProvider({ getApiKey: () => "key" });
    const pending = provider.request({ input: "x" }, undefined, observe);
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message({
      type: "response.completed",
      response: {
        status: "failed",
        error: { message: "private failure detail" },
        output: [],
      },
    });

    expect(await pending).toMatchObject({ status: "malformed" });
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "malformed" }),
    );
    expect(observe.mock.calls[0]![0]).not.toHaveProperty("errorCode");
    expect(JSON.stringify(observe.mock.calls)).not.toContain("private failure detail");
    provider.dispose();
  });

  it("observes the error code on a failed socket response", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const observe = vi.fn();
    const provider = createModelProvider({ getApiKey: () => "key" });
    const pending = provider.request({ input: "x" }, undefined, observe);
    const socket = FakeSocket.instances[0]!;
    await socket.untilSent(1);
    socket.message({
      type: "response.completed",
      response: {
        status: "failed",
        error: { code: "server_error", message: "private failure detail" },
        output: [],
      },
    });

    expect(await pending).toMatchObject({ status: "malformed" });
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: "malformed", errorCode: "server_error" }),
    );
    expect(JSON.stringify(observe.mock.calls)).not.toContain("private failure detail");
    provider.dispose();
  });
});
