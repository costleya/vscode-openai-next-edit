type SocketConstructor = new (
  url: string,
  options: { headers: Record<string, string> },
) => WebSocket;

export type SocketResult =
  | { kind: "response"; data: unknown }
  | { kind: "open_failed" }
  | { kind: "api_error"; status?: number }
  | { kind: "malformed" }
  | { kind: "error" };

/** A single-flight Responses connection. A failed turn is never replayed here. */
export function createResponsesSocket() {
  let socket: WebSocket | undefined;
  let socketKey: string | undefined;
  let seenResponses = new Set<string>();

  function close() {
    const previous = socket;
    socket = undefined;
    socketKey = undefined;
    seenResponses = new Set();
    if (previous) previous.close();
  }

  async function request(
    key: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    onSend: () => void,
  ): Promise<SocketResult> {
    if (signal.aborted) return { kind: "error" };
    if (socketKey !== key) close();
    if (socket && socket.readyState !== WebSocket.OPEN) close();
    if (!socket) {
      try {
        const Constructor = WebSocket as unknown as SocketConstructor;
        socket = new Constructor("wss://api.openai.com/v1/responses", {
          headers: { Authorization: `Bearer ${key}` },
        });
        socketKey = key;
      } catch {
        return { kind: "open_failed" };
      }
    }
    const current = socket;
    return new Promise((resolve) => {
      let sent = false;
      let responseId: string | undefined;
      const finish = (result: SocketResult, discard: boolean) => {
        current.removeEventListener("open", open);
        current.removeEventListener("message", message);
        current.removeEventListener("error", failed);
        current.removeEventListener("close", failed);
        signal.removeEventListener("abort", aborted);
        if (discard && socket === current) close();
        resolve(result);
      };
      const failed = () => finish({ kind: sent ? "error" : "open_failed" }, true);
      const aborted = () => finish({ kind: "error" }, true);
      const open = () => {
        // Mark the turn as sent before calling send: an exception cannot prove
        // that the server did not receive the request.
        sent = true;
        onSend();
        try {
          current.send(JSON.stringify({ type: "response.create", ...payload }));
        } catch {
          finish({ kind: "error" }, true);
        }
      };
      const message = (event: MessageEvent) => {
        let data: unknown;
        try {
          data = JSON.parse(String(event.data));
        } catch {
          finish({ kind: "malformed" }, true);
          return;
        }
        if (
          !data ||
          typeof data !== "object" ||
          Array.isArray(data) ||
          typeof (data as Record<string, unknown>).type !== "string"
        ) {
          finish({ kind: "malformed" }, true);
          return;
        }
        const envelope = data as Record<string, unknown>;
        if (envelope.type === "error") {
          const error = envelope.error;
          const code =
            error && typeof error === "object"
              ? ((error as Record<string, unknown>).code ?? envelope.code)
              : envelope.code;
          finish(apiError(envelope.status, code), true);
          return;
        }
        const response = envelope.response;
        const id =
          response && typeof response === "object" && "id" in response
            ? (response as { id?: unknown }).id
            : undefined;
        if (envelope.type === "response.created") {
          if (typeof id !== "string") {
            finish({ kind: "malformed" }, true);
            return;
          }
          if (!responseId && !seenResponses.has(id)) {
            responseId = id;
            seenResponses.add(id);
          }
          return;
        }
        if (
          envelope.type === "response.completed" ||
          envelope.type === "response.incomplete" ||
          envelope.type === "response.failed"
        ) {
          if (typeof id !== "string") {
            finish({ kind: "malformed" }, true);
            return;
          }
          if (id !== responseId) return;
          if (envelope.type !== "response.failed") {
            finish({ kind: "response", data: response }, false);
            return;
          }
          const error = (response as Record<string, unknown>).error;
          const code =
            error && typeof error === "object"
              ? (error as Record<string, unknown>).code
              : undefined;
          finish(apiError(envelope.status, code), true);
        }
      };
      current.addEventListener("open", open);
      current.addEventListener("message", message);
      current.addEventListener("error", failed);
      current.addEventListener("close", failed);
      signal.addEventListener("abort", aborted, { once: true });
      if (current.readyState === WebSocket.OPEN) open();
    });
  }

  return { request, close };
}

function apiError(status: unknown, code: unknown): SocketResult {
  const result =
    typeof status === "number"
      ? status
      : code === "invalid_api_key"
        ? 401
        : code === "rate_limit_exceeded"
          ? 429
          : undefined;
  return { kind: "api_error", status: result };
}
