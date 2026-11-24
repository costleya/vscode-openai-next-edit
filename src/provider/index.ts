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

type Request = { input: string; instructions?: string; maxOutputTokens?: number };
type Options = {
  getApiKey: () => string | undefined;
  model?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

export type ModelProvider = {
  request(input: Request, signal?: AbortSignal): Promise<ProviderOutcome>;
};

const defaultModel = "gpt-6-luna";

type Job = { run: () => void };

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
    if (typeof rawUsage.input_tokens === "number") usage.inputTokens = rawUsage.input_tokens;
    if (typeof rawUsage.output_tokens === "number") usage.outputTokens = rawUsage.output_tokens;
    if (typeof rawUsage.total_tokens === "number") usage.totalTokens = rawUsage.total_tokens;
    if (typeof details?.cached_tokens === "number") usage.cachedInputTokens = details.cached_tokens;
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

export function createModelProvider(options: Options): ModelProvider {
  const model = options.model ?? defaultModel;
  let active: Job | undefined;
  let queued: Job | undefined;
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

  function request(input: Request, signal?: AbortSignal): Promise<ProviderOutcome> {
    if (signal?.aborted) return Promise.resolve({ status: "cancelled" });
    if (active && queued) return Promise.resolve({ status: "busy" });
    return new Promise((resolve) => {
      const controller = new AbortController();
      const deadline = performance.now() + (options.timeoutMs ?? 30_000);
      let settled = false;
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
      };
      const cancel = () => finish({ status: "cancelled" });
      const timer = setTimeout(() => finish({ status: "timeout" }), options.timeoutMs ?? 30_000);
      const job: Job = {
        run: () => {
          if (performance.now() >= deadline) {
            finish({ status: "timeout" });
            return;
          }
          void (async () => {
            try {
              const key = options.getApiKey();
              if (!key) {
                finish({ status: "authentication" });
                return;
              }
              const response = await (options.fetch ?? fetch)(
                "https://api.openai.com/v1/responses",
                {
                  method: "POST",
                  headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
                  body: JSON.stringify({
                    model,
                    input: input.input,
                    instructions: input.instructions,
                    max_output_tokens: input.maxOutputTokens,
                    store: false,
                    stream: false,
                    reasoning: { effort: "none" },
                    service_tier: "fast",
                  }),
                  signal: controller.signal,
                },
              );
              if (settled || !response.ok) {
                void response.body?.cancel().catch(() => {});
              }
              if (settled) return;
              if (!response.ok) {
                const status =
                  response.status === 401 || response.status === 403
                    ? "authentication"
                    : response.status === 429
                      ? "rate_limited"
                      : "api_error";
                finish({ status, httpStatus: response.status });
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
  return { request };
}
