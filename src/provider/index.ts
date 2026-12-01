import type { PromptPartition } from "../provider-cache";
import { createResponsesSocket } from "./websocket";

export type ProviderUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
};

export type ProviderOutcome = {
  status:
    | "completed"
    | "cancelled"
    | "timeout"
    | "busy"
    | "authentication"
    | "rate_limited"
    | "transport_error"
    | "refused"
    | "incomplete"
    | "malformed"
    | "api_error";
  text?: string;
  usage?: ProviderUsage;
  httpStatus?: number;
};

export type ProviderObservation = Readonly<{
  status: ProviderOutcome["status"];
  dispatchAttempts: number;
  /** Monotonic performance.now() timestamp in this process. */
  dispatchedAtMs?: number;
  usage?: Readonly<ProviderUsage>;
}>;
export type ProviderObserver = (observation: ProviderObservation) => void | Promise<void>;
export type ProviderTextDeltaObserver = (delta: string) => void;

function notify(
  observer: ProviderObserver | undefined,
  outcome: ProviderOutcome,
  dispatchAttempts: number,
  dispatchedAtMs?: number,
) {
  try {
    const result = observer?.({
      status: outcome.status,
      dispatchAttempts,
      ...(dispatchedAtMs === undefined ? {} : { dispatchedAtMs }),
      ...(outcome.usage ? { usage: { ...outcome.usage } } : {}),
    });
    if (result) void Promise.resolve(result).catch(() => {});
  } catch {
    /* Observers cannot affect requests. */
  }
}

function validTokens(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function apiError(httpStatus?: number): ProviderOutcome {
  const status =
    httpStatus === 401 || httpStatus === 403
      ? "authentication"
      : httpStatus === 429
        ? "rate_limited"
        : "api_error";
  return { status, ...(httpStatus === undefined ? {} : { httpStatus }) };
}

type Request = {
  input: string | PromptPartition;
  instructions?: string;
  maxOutputTokens?: number;
  model?: string;
  reasoningEffort?: "none" | "low";
  responseSchema?: { name: string; schema: Record<string, unknown>; strict: true };
};
type Options = {
  getApiKey: () => string | undefined;
  model?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

export type ModelProvider = {
  request(
    input: Request,
    signal?: AbortSignal,
    observer?: ProviderObserver,
    onTextDelta?: ProviderTextDeltaObserver,
  ): Promise<ProviderOutcome>;
};

export function modelForRoute(route: "continuation" | "next-edit"): string {
  return route === "continuation" ? "gpt-6-luna" : "gpt-6.1-terra";
}

export function reasoningEffortForRoute(route: "continuation" | "next-edit"): "none" | "low" {
  return route === "continuation" ? "low" : "none";
}

type Job = { run: () => void; cancel: () => void };

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parse(data: unknown): ProviderOutcome {
  const envelope = object(data);
  if (!envelope) return { status: "malformed" };
  const rawUsage = object(envelope.usage);
  let usage: ProviderUsage | undefined;
  if (rawUsage) {
    usage = {};
    const details = object(rawUsage.input_tokens_details);
    if (validTokens(rawUsage.input_tokens)) usage.inputTokens = rawUsage.input_tokens;
    if (validTokens(rawUsage.output_tokens)) usage.outputTokens = rawUsage.output_tokens;
    if (validTokens(rawUsage.total_tokens)) usage.totalTokens = rawUsage.total_tokens;
    if (validTokens(details?.cached_tokens)) usage.cachedInputTokens = details.cached_tokens;
  }
  const extra = usage ? { usage } : {};
  if (envelope.status === "incomplete") return { status: "incomplete", ...extra };
  if (envelope.status !== "completed" || !Array.isArray(envelope.output))
    return { status: "malformed", ...extra };
  let text = "";
  let found = false;
  for (const item of envelope.output) {
    const message = object(item);
    if (!message) return { status: "malformed", ...extra };
    if (message.type === "reasoning") continue;
    if (
      message.type !== "message" ||
      message.role !== "assistant" ||
      message.status !== "completed"
    )
      return { status: "malformed", ...extra };
    if (!Array.isArray(message.content)) return { status: "malformed", ...extra };
    for (const part of message.content) {
      const content = object(part);
      if (!content) return { status: "malformed", ...extra };
      if (content.type === "refusal") return { status: "refused", ...extra };
      if (content.type === "output_text") {
        if (typeof content.text !== "string") return { status: "malformed", ...extra };
        found = true;
        text += content.text;
      } else {
        return { status: "malformed", ...extra };
      }
    }
  }
  return found ? { status: "completed", text, ...extra } : { status: "malformed", ...extra };
}

export function createModelProvider(options: Options): ModelProvider & { dispose(): void } {
  let active: Job | undefined;
  let queued: Job | undefined;
  let disposed = false;
  const socket = createResponsesSocket();
  function advance(job: Job) {
    if (queued === job) queued = undefined;
    if (active !== job) return;
    active = undefined;
    if (queued) {
      const next = queued;
      queued = undefined;
      active = next;
      next.run();
    }
  }

  function request(
    input: Request,
    signal?: AbortSignal,
    observer?: ProviderObserver,
    onTextDelta?: ProviderTextDeltaObserver,
  ): Promise<ProviderOutcome> {
    if (disposed || signal?.aborted || (active && queued)) {
      const outcome: ProviderOutcome = {
        status: disposed || signal?.aborted ? "cancelled" : "busy",
      };
      const result = Promise.resolve(outcome);
      notify(observer, outcome, 0);
      return result;
    }
    return new Promise((resolve) => {
      const controller = new AbortController();
      const deadline = performance.now() + (options.timeoutMs ?? 30_000);
      let settled = false;
      let dispatchAttempts = 0;
      let dispatchedAtMs: number | undefined;
      const finish = (outcome: ProviderOutcome) => {
        if (settled) return;
        if (outcome.status !== "cancelled" && performance.now() >= deadline) {
          outcome = { status: "timeout" };
        }
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        if (outcome.status === "cancelled" || outcome.status === "timeout") controller.abort();
        advance(job);
        resolve(outcome);
        notify(observer, outcome, dispatchAttempts, dispatchedAtMs);
      };
      const cancel = () => finish({ status: "cancelled" });
      const timer = setTimeout(() => finish({ status: "timeout" }), options.timeoutMs ?? 30_000);
      const job: Job = {
        cancel,
        run: () => {
          if (performance.now() >= deadline) {
            finish({ status: "timeout" });
            return;
          }
          void (async () => {
            try {
              const key = options.getApiKey();
              if (settled) return;
              if (!key) {
                socket.close();
                finish({ status: "authentication" });
                return;
              }
              const partition = typeof input.input === "string" ? undefined : input.input;
              const cached = partition && partition.stablePrefix.length > 0;
              const wireInput = cached
                ? [
                    {
                      role: "user",
                      content: [
                        {
                          type: "input_text",
                          text: partition.stablePrefix,
                          prompt_cache_breakpoint: { mode: "explicit" },
                        },
                        { type: "input_text", text: partition.liveSuffix },
                      ],
                    },
                  ]
                : (partition?.liveSuffix ?? input.input);
              const payload = {
                model: options.model ?? input.model ?? modelForRoute("continuation"),
                input: wireInput,
                ...(cached ? { prompt_cache_options: { mode: "explicit" } } : {}),
                instructions: input.instructions,
                max_output_tokens: input.maxOutputTokens,
                store: false,
                reasoning: { effort: input.reasoningEffort ?? "none" },
                text: {
                  verbosity: "low",
                  ...(input.responseSchema
                    ? { format: { type: "json_schema", ...input.responseSchema } }
                    : {}),
                },
                service_tier: "fast",
              };
              const markDispatch = () => {
                dispatchedAtMs = performance.now();
                dispatchAttempts++;
              };
              if (!options.fetch) {
                const result = await socket.request(
                  key,
                  payload,
                  controller.signal,
                  markDispatch,
                  onTextDelta,
                );
                if (settled) return;
                if (result.kind === "response") {
                  finish(parse(result.data));
                  return;
                }
                if (result.kind === "error") {
                  finish({ status: "transport_error" });
                  return;
                }
                if (result.kind === "malformed") {
                  finish({ status: "malformed" });
                  return;
                }
                if (result.kind === "api_error") {
                  finish(apiError(result.status));
                  return;
                }
              }
              const dispatch = options.fetch ?? fetch;
              const init = {
                method: "POST",
                headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
                body: JSON.stringify({ ...payload, stream: false }),
                signal: controller.signal,
              };
              if (settled) return;
              markDispatch();
              const response = await dispatch("https://api.openai.com/v1/responses", init);
              if (settled || !response.ok) {
                void response.body?.cancel().catch(() => {});
              }
              if (settled) return;
              if (!response.ok) {
                finish(apiError(response.status));
                return;
              }
              let data: unknown;
              try {
                data = await response.json();
              } catch (error) {
                finish({ status: error instanceof SyntaxError ? "malformed" : "transport_error" });
                return;
              }
              finish(parse(data));
            } catch {
              finish({ status: "transport_error" });
            }
          })();
        },
      };
      signal?.addEventListener("abort", cancel, { once: true });
      if (active) queued = job;
      else {
        active = job;
        job.run();
      }
    });
  }
  return {
    request,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      queued?.cancel();
      active?.cancel();
      socket.close();
    },
  };
}
