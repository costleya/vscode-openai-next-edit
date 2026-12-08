import { describe, expect, it, vi } from "vite-plus/test";
import { generateNextEdits } from "../../src/edits";

const uri = "file:///main.ts";
function fixture(text: string, window = text, start = 0) {
  return {
    snapshot: { uri, text, cursor: start, selection: { start, end: start }, version: 7 },
    context: {
      active: { root: 0, path: "main.ts", text: window, start },
      cursor: start,
      selection: { start, end: start },
      diagnostics: [],
      related: [],
    },
    history: [],
  };
}
const edit = (anchor: string, replacement: string) => ({
  kind: "edit",
  anchor,
  occurrence: 0,
  replacement,
});
const envelope = (edits: unknown) => JSON.stringify({ edits });

describe("generateNextEdits", () => {
  it("requests a strict schema for the ordered sequence", async () => {
    const service = {
      request: vi.fn().mockResolvedValue({ status: "completed", text: envelope([]) }),
    };
    await generateNextEdits(fixture("x"), service, vi.fn());
    expect(service.request.mock.calls[0]![0]).toMatchObject({
      responseSchema: {
        name: "next_edit_sequence",
        strict: true,
        schema: {
          type: "object",
          required: ["edits"],
          additionalProperties: false,
          properties: { edits: { type: "array", maxItems: 3 } },
        },
      },
    });
  });
  it("delivers complete objects before the terminal response, in evolved document order", async () => {
    const values = [edit("old", 'new "{x}"'), edit('new "{x}"', "done")];
    const raw = envelope(values);
    let finish!: (value: { status: "completed"; text: string }) => void;
    const service = {
      request: vi.fn(
        (_input: unknown, _signal: unknown, _observer: unknown, delta?: (text: string) => void) => {
          for (const character of raw.slice(0, raw.indexOf("},") + 1)) delta?.(character);
          return new Promise<{ status: "completed"; text: string }>((resolve) => {
            finish = resolve;
          });
        },
      ),
    };
    const delivered = vi.fn();
    const pending = generateNextEdits(fixture("old"), service, delivered);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered.mock.calls[0]![0]).toMatchObject({
      start: 0,
      end: 3,
      text: 'new "{x}"',
      version: 7,
    });
    finish({ status: "completed", text: raw });
    const result = await pending;
    expect(result).toMatchObject({
      status: "completed",
      edits: [
        { expectedText: "old", text: 'new "{x}"', version: 7 },
        { expectedText: 'new "{x}"', text: "done", version: 8 },
      ],
    });
    expect(delivered).toHaveBeenCalledTimes(2);
  });

  it.each([
    [[], "no_edit"],
    [[edit("x", "y")], "completed"],
    [[edit("x", "y"), edit("y", "z"), edit("z", "w")], "completed"],
    [[edit("x", "y"), edit("y", "z"), edit("z", "w"), edit("w", "q")], "invalid"],
    [{ kind: "no_edit" }, "invalid"],
    [[{ kind: "no_edit" }], "invalid"],
  ])("validates array length and abstention", async (value, status) => {
    const delivered = vi.fn();
    const service = {
      request: vi.fn().mockResolvedValue({ status: "completed", text: envelope(value) }),
    };
    expect(await generateNextEdits(fixture("x"), service, delivered)).toMatchObject({ status });
    if (status !== "completed") expect(delivered).not.toHaveBeenCalled();
  });

  it("rejects a later anchor outside the evolving outbound window", async () => {
    const delivered = vi.fn();
    const service = {
      request: vi.fn().mockResolvedValue({
        status: "completed",
        text: envelope([edit("visible", "changed"), edit("secret", "leaked")]),
      }),
    };
    expect(
      await generateNextEdits(fixture("secret visible", "visible", 7), service, delivered),
    ).toMatchObject({ status: "invalid" });
    expect(delivered).not.toHaveBeenCalled();
  });

  it("does not deliver later edits whose coordinates depend on a suppressed deletion", async () => {
    const delivered = vi.fn();
    const service = {
      request: vi.fn().mockResolvedValue({
        status: "completed",
        text: envelope([edit("todo();\n", ""), edit("next();", "done();")]),
      }),
    };
    await generateNextEdits(fixture("todo();\nnext();"), service, delivered);
    expect(delivered).not.toHaveBeenCalled();
  });

  it("reports an invalid streamed suffix before the terminal response", async () => {
    let finish!: (value: { status: "completed"; text: string }) => void;
    const service = {
      request: vi.fn(
        (_input: unknown, _signal: unknown, _observer: unknown, delta?: (text: string) => void) => {
          delta?.(
            `{"edits":[${JSON.stringify(edit("x", "y"))},${JSON.stringify(edit("missing", "z"))}`,
          );
          return new Promise<{ status: "completed"; text: string }>((resolve) => {
            finish = resolve;
          });
        },
      ),
    };
    const delivered = vi.fn();
    const invalid = vi.fn();
    const pending = generateNextEdits(fixture("x"), service, delivered, undefined, invalid);
    expect(delivered).toHaveBeenCalledOnce();
    expect(invalid).toHaveBeenCalledOnce();
    finish({ status: "completed", text: envelope([edit("x", "y"), edit("missing", "z")]) });
    expect(await pending).toMatchObject({ status: "invalid" });
  });

  it.each(["!", "] trailing"])("invalidates malformed streamed array suffix %s", async (suffix) => {
    const invalid = vi.fn();
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          const text = `{"edits":[${JSON.stringify(edit("x", "y"))}${suffix}`;
          delta?.(text);
          return { status: "completed" as const, text };
        },
      ),
    };
    expect(
      await generateNextEdits(fixture("x"), service, vi.fn(), undefined, invalid),
    ).toMatchObject({ status: "invalid" });
    expect(invalid).toHaveBeenCalledOnce();
  });

  it("invalidates provisional edits when the terminal response disagrees", async () => {
    const delivered = vi.fn();
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          delta?.(envelope([edit("x", "y")]));
          return { status: "completed" as const, text: envelope([edit("x", "z")]) };
        },
      ),
    };
    expect(await generateNextEdits(fixture("x"), service, delivered)).toEqual({
      status: "invalid",
    });
    expect(delivered).toHaveBeenCalledOnce();
  });

  it("rejects a terminal response whose bytes differ from the streamed prefix", async () => {
    const value = edit("x", "y");
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          delta?.(` {"edits":[${JSON.stringify(value)}`);
          return { status: "completed" as const, text: envelope([value]) };
        },
      ),
    };
    expect(await generateNextEdits(fixture("x"), service, vi.fn())).toEqual({ status: "invalid" });
  });

  it("rejects a duplicate root edits key in a terminal-only response without delivery", async () => {
    const text = `{"edits":[${JSON.stringify(edit("x", "y"))}],"edits":[]}`;
    const service = { request: vi.fn().mockResolvedValue({ status: "completed", text }) };
    const delivered = vi.fn();
    expect(await generateNextEdits(fixture("x"), service, delivered)).toEqual({
      status: "invalid",
    });
    expect(delivered).not.toHaveBeenCalled();
  });

  it("invalidates a streamed duplicate root key before completion", async () => {
    const prefix = `{"edits":[${JSON.stringify(edit("x", "y"))}],`;
    let finish!: (value: { status: "completed"; text: string }) => void;
    const service = {
      request: vi.fn(
        (_input: unknown, _signal: unknown, _observer: unknown, delta?: (text: string) => void) => {
          delta?.(prefix);
          return new Promise<{ status: "completed"; text: string }>((resolve) => {
            finish = resolve;
          });
        },
      ),
    };
    const delivered = vi.fn();
    const invalid = vi.fn();
    const pending = generateNextEdits(fixture("x"), service, delivered, undefined, invalid);
    expect(delivered).toHaveBeenCalledOnce();
    expect(invalid).toHaveBeenCalledOnce();
    finish({ status: "completed", text: `${prefix}"edits":[]}` });
    expect(await pending).toEqual({ status: "invalid" });
    expect(delivered).toHaveBeenCalledOnce();
  });

  it("rejects a duplicate key in the terminal suffix without delivering buffered edits", async () => {
    const prefix = '{"edits":[';
    const text = `${prefix}${JSON.stringify(edit("x", "y"))}],"edits":[]}`;
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          delta?.(prefix);
          return { status: "completed" as const, text };
        },
      ),
    };
    const delivered = vi.fn();
    expect(await generateNextEdits(fixture("x"), service, delivered)).toEqual({
      status: "invalid",
    });
    expect(delivered).not.toHaveBeenCalled();
  });

  it("rejects an unterminated streamed array at completion", async () => {
    const text = `{"edits":[${JSON.stringify(edit("x", "y"))}`;
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          delta?.(text);
          return { status: "completed" as const, text };
        },
      ),
    };
    expect(await generateNextEdits(fixture("x"), service, vi.fn())).toEqual({ status: "invalid" });
  });

  it("rejects a completed provider outcome without text", async () => {
    const service = { request: vi.fn().mockResolvedValue({ status: "completed" }) };
    expect(await generateNextEdits(fixture("x"), service, vi.fn())).toEqual({ status: "invalid" });
  });

  it("accepts a streamed empty array as abstention", async () => {
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          delta?.('{"edits":[ ]}');
          return { status: "completed" as const, text: '{"edits":[ ]}' };
        },
      ),
    };
    const delivered = vi.fn();
    expect(await generateNextEdits(fixture("x"), service, delivered)).toEqual({
      status: "no_edit",
    });
    expect(delivered).not.toHaveBeenCalled();
  });

  it("preserves a surrogate pair split across streamed UTF-16 deltas", async () => {
    const text = envelope([edit("x", "😀")]);
    const split = text.indexOf("😀") + 1;
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          delta?.(text.slice(0, split));
          delta?.(text.slice(split));
          return { status: "completed" as const, text };
        },
      ),
    };
    const delivered = vi.fn();
    expect(await generateNextEdits(fixture("x"), service, delivered)).toMatchObject({
      status: "completed",
      edits: [{ text: "😀" }],
    });
    expect(delivered).toHaveBeenCalledOnce();
    expect(delivered.mock.calls[0]![0]).toMatchObject({ expectedText: "x", text: "😀" });
  });

  it("preserves a raw BOM within a streamed replacement", async () => {
    const replacement = "a\ufeffb";
    const text = envelope([edit("x", replacement)]);
    const split = text.indexOf("\ufeff");
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          delta?.(text.slice(0, split));
          delta?.(text.slice(split));
          return { status: "completed" as const, text };
        },
      ),
    };
    const delivered = vi.fn();
    const result = await generateNextEdits(fixture("x"), service, delivered);
    expect(delivered).toHaveBeenCalledOnce();
    expect(delivered.mock.calls[0]![0].text).toBe(replacement);
    expect(result).toMatchObject({ status: "completed", edits: [{ text: replacement }] });
  });

  it("preserves a raw BOM in an anchor and rejects it in the root key", async () => {
    const anchor = "a\ufeffb";
    const value = edit(anchor, "changed");
    const delivered = vi.fn();
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          const text = envelope([value]);
          delta?.(text);
          return { status: "completed" as const, text };
        },
      ),
    };
    expect(await generateNextEdits(fixture(anchor), service, delivered)).toMatchObject({
      status: "completed",
      edits: [{ expectedText: anchor }],
    });
    expect(delivered.mock.calls[0]![0].expectedText).toBe(anchor);

    const invalid = vi.fn();
    const rejected = vi.fn();
    const bad = `{"ed\ufeffits":[${JSON.stringify(value)}]}`;
    const badService = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          delta?.(bad);
          return { status: "completed" as const, text: bad };
        },
      ),
    };
    expect(
      await generateNextEdits(fixture(anchor), badService, rejected, undefined, invalid),
    ).toEqual({ status: "invalid" });
    expect(rejected).not.toHaveBeenCalled();
    expect(invalid).toHaveBeenCalledOnce();
  });

  it.each(["\udc00", "\ud800x"])(
    "rejects an unpaired raw surrogate in streamed text",
    async (invalidText) => {
      const streamed = `{"edits":[{"kind":"edit","anchor":"x","occurrence":0,"replacement":"${invalidText}"}]}`;
      const terminal = envelope([edit("x", "\ufffd")]);
      const service = {
        request: vi.fn(
          async (
            _input: unknown,
            _signal: unknown,
            _observer: unknown,
            delta?: (text: string) => void,
          ) => {
            delta?.(streamed);
            return { status: "completed" as const, text: terminal };
          },
        ),
      };
      const delivered = vi.fn();
      const invalid = vi.fn();
      expect(await generateNextEdits(fixture("x"), service, delivered, undefined, invalid)).toEqual(
        { status: "invalid" },
      );
      expect(delivered).not.toHaveBeenCalled();
      expect(invalid).toHaveBeenCalledOnce();
    },
  );

  it("invalidates as soon as a fourth streamed object begins", async () => {
    const values = [edit("x", "y"), edit("y", "z"), edit("z", "w")];
    const prefix = `${envelope(values).slice(0, -2)},{`;
    let finish!: (value: { status: "completed"; text: string }) => void;
    const service = {
      request: vi.fn(
        (_input: unknown, _signal: unknown, _observer: unknown, delta?: (text: string) => void) => {
          delta?.(prefix);
          return new Promise<{ status: "completed"; text: string }>((resolve) => {
            finish = resolve;
          });
        },
      ),
    };
    const delivered = vi.fn();
    const invalid = vi.fn();
    const pending = generateNextEdits(fixture("x"), service, delivered, undefined, invalid);
    expect(delivered).toHaveBeenCalledTimes(3);
    expect(invalid).toHaveBeenCalledOnce();
    finish({ status: "completed", text: prefix });
    expect(await pending).toEqual({ status: "invalid" });
  });

  it.each(["[", '"', '"\\', "n", "1", "-"])(
    "invalidates a non-object member as soon as %s arrives",
    async (opening) => {
      const base = `{"edits":[${JSON.stringify(edit("x", "y"))},`;
      const prefix = `${base}${opening}`;
      let finish!: (value: { status: "completed"; text: string }) => void;
      const service = {
        request: vi.fn(
          (
            _input: unknown,
            _signal: unknown,
            _observer: unknown,
            delta?: (text: string) => void,
          ) => {
            delta?.(base);
            delta?.(opening);
            return new Promise<{ status: "completed"; text: string }>((resolve) => {
              finish = resolve;
            });
          },
        ),
      };
      const delivered = vi.fn();
      const invalid = vi.fn();
      const pending = generateNextEdits(fixture("x"), service, delivered, undefined, invalid);
      expect(delivered).toHaveBeenCalledOnce();
      expect(invalid).toHaveBeenCalledOnce();
      finish({ status: "completed", text: prefix });
      expect(await pending).toEqual({ status: "invalid" });
    },
  );

  it("invalidates a fourth scalar before it completes", async () => {
    const values = [edit("x", "y"), edit("y", "z"), edit("z", "w")];
    const prefix = `${envelope(values).slice(0, -2)},n`;
    let finish!: (value: { status: "completed"; text: string }) => void;
    const service = {
      request: vi.fn(
        (_input: unknown, _signal: unknown, _observer: unknown, delta?: (text: string) => void) => {
          delta?.(prefix);
          return new Promise<{ status: "completed"; text: string }>((resolve) => {
            finish = resolve;
          });
        },
      ),
    };
    const invalid = vi.fn();
    const pending = generateNextEdits(fixture("x"), service, vi.fn(), undefined, invalid);
    expect(invalid).toHaveBeenCalledOnce();
    finish({ status: "completed", text: prefix });
    expect(await pending).toEqual({ status: "invalid" });
  });

  it("invalidates trailing garbage after whitespace in the same chunk", async () => {
    const text = `${envelope([edit("x", "y")])} \t garbage`;
    let finish!: (value: { status: "completed"; text: string }) => void;
    const service = {
      request: vi.fn(
        (_input: unknown, _signal: unknown, _observer: unknown, delta?: (text: string) => void) => {
          delta?.(text);
          return new Promise<{ status: "completed"; text: string }>((resolve) => {
            finish = resolve;
          });
        },
      ),
    };
    const invalid = vi.fn();
    const pending = generateNextEdits(fixture("x"), service, vi.fn(), undefined, invalid);
    expect(invalid).toHaveBeenCalledOnce();
    finish({ status: "completed", text });
    expect(await pending).toEqual({ status: "invalid" });
  });

  it.each([
    [' \t\r\n{"edits":[ ]} \t\r\n', "no_edit"],
    ['{"edits":[]}\u00a0', "invalid"],
    ['{"edits":[]} true', "invalid"],
  ])("handles streamed JSON whitespace and trailing data", async (text, status) => {
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          for (const char of text) delta?.(char);
          return { status: "completed" as const, text };
        },
      ),
    };
    expect(await generateNextEdits(fixture("x"), service, vi.fn())).toMatchObject({ status });
  });

  it("ignores provider callbacks after the terminal result", async () => {
    let lateDelta: ((text: string) => void) | undefined;
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          lateDelta = delta;
          return { status: "completed" as const, text: envelope([]) };
        },
      ),
    };
    const delivered = vi.fn();
    const invalid = vi.fn();
    expect(await generateNextEdits(fixture("x"), service, delivered, undefined, invalid)).toEqual({
      status: "no_edit",
    });
    lateDelta?.(envelope([edit("x", "y")]));
    expect(delivered).not.toHaveBeenCalled();
    expect(invalid).not.toHaveBeenCalled();
  });

  it("honors cancellation even if the provider completes", async () => {
    const controller = new AbortController();
    const service = {
      request: vi.fn(async () => {
        controller.abort();
        return { status: "completed" as const, text: envelope([]) };
      }),
    };
    expect(await generateNextEdits(fixture("x"), service, vi.fn(), controller.signal)).toEqual({
      status: "provider_failure",
      providerStatus: "cancelled",
    });
  });

  it.each([
    "not an array",
    '{"edits":[1]}',
    '{"edits":[{}]}',
    '{"edits":[{"kind":"edit"}]}',
    '{"edits":[{"kind":"edit"}]} trailing',
    '{"edits":[{"kind":"edit",}]}',
    '{"edits":[{"kind":"edit","extra":[}]}',
    '{"edits":[{"kind":"edit"},]}',
    "[]",
    '{"other":[]}',
    '{"edits":[],"extra":true}',
  ])("rejects malformed streamed input %s", async (text) => {
    const invalid = vi.fn();
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          for (const char of text) delta?.(char);
          return { status: "completed" as const, text };
        },
      ),
    };
    expect(
      await generateNextEdits(fixture("x"), service, vi.fn(), undefined, invalid),
    ).toMatchObject({ status: "invalid" });
    expect(invalid).toHaveBeenCalledOnce();
  });

  it("stops streaming after three edits and invalidates a fourth", async () => {
    const values = [edit("x", "y"), edit("y", "z"), edit("z", "w"), edit("w", "q")];
    const text = envelope(values);
    const delivered = vi.fn();
    const invalid = vi.fn();
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          delta?.(text);
          return { status: "completed" as const, text };
        },
      ),
    };
    expect(await generateNextEdits(fixture("x"), service, delivered, undefined, invalid)).toEqual({
      status: "invalid",
    });
    expect(delivered).toHaveBeenCalledTimes(3);
    expect(invalid).toHaveBeenCalledOnce();
  });

  it("does not deliver later edits after cancellation in the first callback", async () => {
    const controller = new AbortController();
    const text = envelope([edit("x", "y"), edit("y", "z")]);
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          delta?.(text);
          return { status: "completed" as const, text };
        },
      ),
    };
    const delivered = vi.fn(() => controller.abort());
    expect(await generateNextEdits(fixture("x"), service, delivered, controller.signal)).toEqual({
      status: "provider_failure",
      providerStatus: "cancelled",
    });
    expect(delivered).toHaveBeenCalledOnce();
  });

  it.each(["busy", "malformed", "timeout"] as const)(
    "preserves provider failure %s",
    async (status) => {
      const service = { request: vi.fn().mockResolvedValue({ status }) };
      expect(await generateNextEdits(fixture("x"), service, vi.fn())).toEqual({
        status: "provider_failure",
        providerStatus: status,
      });
    },
  );

  it("classifies a thrown provider error", async () => {
    const service = { request: vi.fn().mockRejectedValue(new Error("transport")) };
    expect(await generateNextEdits(fixture("x"), service, vi.fn())).toEqual({
      status: "provider_failure",
      providerStatus: "transport_error",
    });
  });

  it("classifies a thrown error after cancellation as cancelled", async () => {
    const controller = new AbortController();
    const service = {
      request: vi.fn(async () => {
        controller.abort();
        throw new Error("cancelled");
      }),
    };
    expect(await generateNextEdits(fixture("x"), service, vi.fn(), controller.signal)).toEqual({
      status: "provider_failure",
      providerStatus: "cancelled",
    });
  });

  it("stops delivering terminal-only edits after cancellation", async () => {
    const controller = new AbortController();
    const service = {
      request: vi.fn().mockResolvedValue({
        status: "completed",
        text: envelope([edit("x", "y"), edit("y", "z")]),
      }),
    };
    const delivered = vi.fn(() => controller.abort());
    expect(await generateNextEdits(fixture("x"), service, delivered, controller.signal)).toEqual({
      status: "provider_failure",
      providerStatus: "cancelled",
    });
    expect(delivered).toHaveBeenCalledOnce();
  });

  it("rejects an object with a balanced nested array as an invalid edit", async () => {
    const text = '{"edits":[{"kind":"edit","extra":[1]}]}';
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          delta?.(text);
          return { status: "completed" as const, text };
        },
      ),
    };
    expect(await generateNextEdits(fixture("x"), service, vi.fn())).toEqual({ status: "invalid" });
  });

  it("does not request for a stale snapshot or pre-aborted signal", async () => {
    const service = { request: vi.fn() };
    const stale = fixture("text", "different");
    expect(await generateNextEdits(stale, service, vi.fn())).toEqual({ status: "invalid" });
    const controller = new AbortController();
    controller.abort();
    expect(await generateNextEdits(fixture("x"), service, vi.fn(), controller.signal)).toEqual({
      status: "provider_failure",
      providerStatus: "cancelled",
    });
    expect(service.request).not.toHaveBeenCalled();
  });

  it("suppresses unchanged sequential edits", async () => {
    const service = {
      request: vi.fn().mockResolvedValue({ status: "completed", text: envelope([edit("x", "x")]) }),
    };
    const delivered = vi.fn();
    expect(await generateNextEdits(fixture("x"), service, delivered)).toEqual({
      status: "suppressed",
    });
    expect(delivered).not.toHaveBeenCalled();
  });

  it("reports a suppressed streamed edit immediately", async () => {
    const text = envelope([edit("x", "x")]);
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          delta?.(text);
          return { status: "completed" as const, text };
        },
      ),
    };
    const invalid = vi.fn();
    const delivered = vi.fn();
    expect(await generateNextEdits(fixture("x"), service, delivered, undefined, invalid)).toEqual({
      status: "suppressed",
    });
    expect(invalid).toHaveBeenCalledExactlyOnceWith({ status: "suppressed" });
    expect(delivered).not.toHaveBeenCalled();
  });

  it("reports a destructive first streamed edit before publishing any sequence", async () => {
    const text = envelope([edit("before\ntodo();\nafter", "before\nafter")]);
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          delta?.(text);
          return { status: "completed" as const, text };
        },
      ),
    };
    const invalid = vi.fn();
    const delivered = vi.fn();
    const failure = { status: "suppressed", reason: "destructive" };
    expect(
      await generateNextEdits(
        fixture("before\ntodo();\nafter"),
        service,
        delivered,
        undefined,
        invalid,
      ),
    ).toEqual(failure);
    expect(invalid).toHaveBeenCalledExactlyOnceWith(failure);
    expect(delivered).not.toHaveBeenCalled();
  });

  it("reports only the first failure when a suppressed edit is followed by malformed syntax", async () => {
    const text = `{"edits":[${JSON.stringify(edit("x", "x"))}!`;
    const service = {
      request: vi.fn(
        async (
          _input: unknown,
          _signal: unknown,
          _observer: unknown,
          delta?: (text: string) => void,
        ) => {
          delta?.(text);
          return { status: "completed" as const, text };
        },
      ),
    };
    const invalid = vi.fn();
    expect(await generateNextEdits(fixture("x"), service, vi.fn(), undefined, invalid)).toEqual({
      status: "suppressed",
    });
    expect(invalid).toHaveBeenCalledExactlyOnceWith({ status: "suppressed" });
  });
});
