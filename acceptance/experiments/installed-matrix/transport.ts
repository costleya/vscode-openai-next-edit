// A deny-by-default in-process transport for a disposable extension host.
import fixtures from "./transport-fixtures.json";
import { modelForRoute } from "../../../src/provider";

function outputText(value: string | Record<string, unknown>): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function spanAnchors(input: unknown) {
  const live = Array.isArray(input) ? input[0]?.content?.at(-1)?.text : input;
  if (typeof live !== "string") return undefined;
  try {
    const { before, after, suffix, prefix, prefixBeforeStable, prefixAfterStable } =
      JSON.parse(live);
    if (
      typeof before !== "string" ||
      typeof after !== "string" ||
      typeof suffix !== "string" ||
      (typeof prefix !== "string" &&
        (typeof prefixBeforeStable !== "string" || typeof prefixAfterStable !== "string"))
    )
      return undefined;
    return { before, after };
  } catch {
    return undefined;
  }
}

export function install(
  record: (name: string, details: Record<string, unknown>) => void,
  allowed: () => boolean,
) {
  const original = globalThis.fetch;
  const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  // The provider falls back to the controlled fetch after this deliberate
  // connection failure. Never allow a fixture to open a real socket.
  class DeniedWebSocket {
    constructor(url: string | URL) {
      if (String(url) !== "wss://api.openai.com/v1/responses")
        record("transportRejectedOtherEndpoint", {});
      throw Error("Fixture WebSocket unavailable");
    }
  }
  Object.defineProperty(globalThis, "WebSocket", {
    value: DeniedWebSocket,
    configurable: true,
    writable: true,
  });
  let variant = "continuation";
  let matchRoute = false;
  let count = 0;
  let active = true;
  const held = new Set<{ reject: (reason: Error) => void; release?: () => void }>();
  const wrapper: typeof fetch = async (url, init = {}) => {
    if (!active) throw Error("Fixture transport stopped");
    if (String(url) === "https://api.openai.com/v1/responses")
      record("responsesEndpointAttempt", {});
    else {
      record("transportRejectedOtherEndpoint", {});
      throw Error("Unexpected fixture endpoint");
    }
    if (!allowed()) {
      record("transportRejectedContext", {});
      throw Error("Unprepared document");
    }
    if (
      init.method !== "POST" ||
      new Headers(init.headers).get("Authorization") !== "Bearer fixture-only-no-network"
    ) {
      record("transportRejected", {});
      throw Error("Unexpected fixture transport request");
    }
    if (++count > 40) {
      record("transportCap", {});
      throw Error("Fixture transport cap exceeded");
    }
    let body;
    try {
      if (typeof init.body !== "string") throw Error("Invalid request body");
      body = JSON.parse(init.body);
    } catch {
      record("transportInvalidBody", {});
      throw Error("Invalid request body");
    }
    const input = JSON.stringify(body.input);
    const instructions = typeof body.instructions === "string" ? body.instructions : "";
    const continuationContract = instructions.includes("<|no_completion|>");
    const formatName = body.text?.format?.name;
    const nextEditContract = formatName === "next_edit" || formatName === "next_edit_sequence";
    const anchors = continuationContract ? spanAnchors(body.input) : undefined;
    const sequence = count;
    const selected = variant;
    const selectedMatchRoute = matchRoute;
    const requestRoute =
      continuationContract === nextEditContract
        ? "unknown"
        : continuationContract
          ? "continuation"
          : "next-edit";
    record("transportRequest", {
      sequence,
      variant: selected,
      routeContract: requestRoute,
      spanContract: anchors !== undefined && body.text?.format === undefined,
      containsExcludedRunbookMarker: input.includes("SYNTHETIC_EXCLUDED_MARKER_30_91E6"),
      methodPost: true,
      modelExpected: requestRoute !== "unknown" && body.model === modelForRoute(requestRoute),
      streamFalse: body.stream === false,
      storeFalse: body.store === false,
      reasoningNone: body.reasoning?.effort === "none",
      serviceTierFast: body.service_tier === "fast",
      cachePartition: body.prompt_cache_options?.mode === "explicit",
      containsSynthetic: /Math\.max|double|subtotal|SYNTHETIC/.test(input),
      containsForbiddenSentinel: input.includes("MATRIX_FORBIDDEN_SENTINEL"),
    });
    const matchDefaultPayload = (payload: string | Record<string, unknown>) => {
      const isEditPayload = typeof payload !== "string";
      if (
        !selectedMatchRoute ||
        (requestRoute !== "unknown" &&
          !(
            (requestRoute === "continuation" && isEditPayload) ||
            (requestRoute === "next-edit" && !isEditPayload)
          ))
      )
        return payload;
      record("transportDefaultRouteMismatch", { sequence });
      return requestRoute === "next-edit"
        ? fixtures.texts.noEdit
        : fixtures.noSuggestionContinuation;
    };
    const formatPayload = (payload: string | Record<string, unknown>) => {
      // Fixture strings represent insertions. Echo the anchors on the simulated wire.
      if (typeof payload === "string") {
        if (anchors && payload !== fixtures.noSuggestionContinuation)
          return anchors.before + payload + anchors.after;
        return payload;
      }
      if (!nextEditContract) return payload;
      const edit = payload.kind === "no_edit" ? null : payload;
      return formatName === "next_edit_sequence" ? { edits: edit ? [edit] : [] } : { edit };
    };
    if (selected === "timeout")
      return new Promise((resolve, reject) => {
        const entry = { reject };
        held.add(entry);
        const abort = () => {
          held.delete(entry);
          record("transportAborted", { sequence });
          reject(new Error("Aborted"));
        };
        if (init.signal?.aborted) abort();
        else init.signal?.addEventListener("abort", abort, { once: true });
      });
    if (selected === "hold" || (selected === "callThenFollowupHold" && nextEditContract))
      return new Promise((resolve, reject) => {
        const heldPayload = matchDefaultPayload(
          selected === "callThenFollowupHold" ? fixtures.nextEditFollowup : ", 2",
        );
        const content = [{ type: "output_text", text: outputText(formatPayload(heldPayload)) }];
        const entry = {
          reject,
          release: () => {
            const response = {
              status: fixtures.completionStatus,
              output: [{ ...fixtures.messageHeader, content }],
            };
            resolve(new Response(JSON.stringify(response), { status: 200 }));
          },
        };
        held.add(entry);
        init.signal?.addEventListener("abort", () => record("transportAborted", { sequence }), {
          once: true,
        });
        record("transportHeld", { sequence });
      });
    if (selected === "disconnect") {
      record("transportDisconnect", { sequence });
      throw Error("Controlled disconnect");
    }
    if (selected === "http401") return new Response("", { status: 401 });
    if (selected === "malformed") return new Response("{", { status: 200 });
    let payload =
      selected === "noSuggestion"
        ? nextEditContract
          ? fixtures.texts.noEdit
          : fixtures.noSuggestionContinuation
        : selected === "callThenFollowup" || selected === "callThenFollowupHold"
          ? nextEditContract
            ? fixtures.nextEditFollowup
            : "calculate()"
          : selected === "callThenRewrite"
            ? nextEditContract
              ? {
                  kind: "edit",
                  anchor: "calculate()",
                  occurrence: 0,
                  replacement: "calculateAgain()",
                }
              : "calculate()"
            : (Object.entries(fixtures.texts).find(([name]) => name === selected)?.[1] ?? ", 2");
    const text = outputText(formatPayload(matchDefaultPayload(payload)));
    const content =
      selected === "refusal"
        ? [{ type: "refusal", refusal: "Controlled refusal" }]
        : [{ type: "output_text", text }];
    record("transportResponse", {
      sequence,
      status: 200,
      usageSynthetic: true,
      cachedTokensSynthetic: selected === "cachedContinuation" ? 4 : 0,
    });
    const response = {
      status: fixtures.completionStatus,
      output: [{ ...fixtures.messageHeader, content }],
      usage: {
        ...fixtures.usage,
        input_tokens_details: { cached_tokens: selected === "cachedContinuation" ? 4 : 0 },
      },
    };
    return new Response(JSON.stringify(response), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  globalThis.fetch = wrapper;
  return {
    select: (value: string, options?: { matchRoute?: boolean }) => {
      variant = value;
      matchRoute = options?.matchRoute === true;
    },
    release: () => {
      const entry = [...held].find((item) => item.release);
      if (!entry) return false;
      held.delete(entry);
      entry.release?.();
      record("transportReleased", {});
      return true;
    },
    dispose: () => {
      if (!active) return;
      active = false;
      for (const entry of held) entry.reject(new Error("Fixture stopped"));
      held.clear();
      if (globalThis.fetch === wrapper) globalThis.fetch = original;
      if (originalWebSocket) Object.defineProperty(globalThis, "WebSocket", originalWebSocket);
      else Reflect.deleteProperty(globalThis, "WebSocket");
    },
  };
}
