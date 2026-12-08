type SocketConstructor = new (
  url: string,
  options: { headers: Record<string, string> },
) => WebSocket;

export type SocketResult =
  | { kind: "response"; data: unknown }
  | { kind: "open_failed" }
  | {
      kind: "api_error";
      status?: number;
      httpStatus?: number;
      errorCode?: string;
      requestId?: string;
    }
  | { kind: "malformed" }
  | { kind: "error" };

/** A single-flight Responses connection. A failed turn is never replayed here. */
export function createResponsesSocket() {
  let socket: WebSocket | undefined;
  let socketKey: string | undefined;
  let seenResponses = new Set<string>();
  let seenItems = new Set<string>();

  function close() {
    const previous = socket;
    socket = undefined;
    socketKey = undefined;
    seenResponses = new Set();
    seenItems = new Set();
    if (previous) previous.close();
  }

  async function request(
    key: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    onSend: () => void,
    onTextDelta?: (delta: string) => void,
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
      let messageItem: { id: string; index: number } | undefined;
      let textIdentity: string | undefined;
      let text = "";
      let textDone = false;
      let sawDelta = false;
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
          finish(apiError(envelope, error, code), true);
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
        if (onTextDelta && envelope.type === "response.output_item.added" && responseId) {
          if (envelope.response_id !== undefined && envelope.response_id !== responseId) return;
          const item = envelope.item;
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            finish({ kind: "malformed" }, true);
            return;
          }
          const record = item as Record<string, unknown>;
          if (record.type !== "message") return;
          if (
            typeof record.id !== "string" ||
            !Number.isSafeInteger(envelope.output_index) ||
            (envelope.output_index as number) < 0 ||
            record.role !== "assistant"
          ) {
            finish({ kind: "malformed" }, true);
            return;
          }
          if (seenItems.has(record.id)) return;
          if (messageItem) {
            finish({ kind: "malformed" }, true);
            return;
          }
          seenItems.add(record.id);
          messageItem = { id: record.id, index: envelope.output_index as number };
          return;
        }
        if (
          onTextDelta &&
          (envelope.type === "response.output_text.delta" ||
            envelope.type === "response.output_text.done")
        ) {
          if (
            !responseId ||
            (envelope.response_id !== undefined && envelope.response_id !== responseId)
          )
            return;
          if (
            typeof envelope.item_id === "string" &&
            seenItems.has(envelope.item_id) &&
            envelope.item_id !== messageItem?.id
          )
            return;
          if (
            !messageItem ||
            envelope.item_id !== messageItem.id ||
            envelope.output_index !== messageItem.index
          ) {
            finish({ kind: "malformed" }, true);
            return;
          }
          if (
            !Number.isSafeInteger(envelope.content_index) ||
            (envelope.content_index as number) < 0
          ) {
            finish({ kind: "malformed" }, true);
            return;
          }
          const identity = JSON.stringify([
            envelope.item_id,
            envelope.output_index,
            envelope.content_index,
          ]);
          if ((textIdentity && identity !== textIdentity) || textDone) {
            finish({ kind: "malformed" }, true);
            return;
          }
          textIdentity = identity;
          if (envelope.type === "response.output_text.delta") {
            if (typeof envelope.delta !== "string") {
              finish({ kind: "malformed" }, true);
              return;
            }
            sawDelta = true;
            text += envelope.delta;
            try {
              onTextDelta(envelope.delta);
            } catch {
              /* Observers cannot affect requests. */
            }
          } else {
            if (typeof envelope.text !== "string" || (sawDelta && envelope.text !== text)) {
              finish({ kind: "malformed" }, true);
              return;
            }
            text = envelope.text;
            textDone = true;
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
          if (textIdentity && !textDone && envelope.type === "response.completed") {
            finish({ kind: "malformed" }, true);
            return;
          }
          if (textIdentity && envelope.type === "response.completed") {
            const output = (response as Record<string, unknown>).output;
            const item =
              Array.isArray(output) && messageItem ? output[messageItem.index] : undefined;
            const content =
              item && typeof item === "object"
                ? (item as Record<string, unknown>).content
                : undefined;
            const identity = JSON.parse(textIdentity) as [string, number, number];
            const part = Array.isArray(content) ? content[identity[2]] : undefined;
            if (
              !Array.isArray(output) ||
              output.filter(
                (entry) => entry && typeof entry === "object" && entry.type === "message",
              ).length !== 1 ||
              !item ||
              (item as Record<string, unknown>).id !== messageItem?.id ||
              !Array.isArray(content) ||
              content.length !== 1 ||
              !part ||
              typeof part !== "object" ||
              (part as Record<string, unknown>).type !== "output_text" ||
              (part as Record<string, unknown>).text !== text
            ) {
              finish({ kind: "malformed" }, true);
              return;
            }
          }
          if (envelope.type !== "response.failed") {
            finish({ kind: "response", data: response }, false);
            return;
          }
          const error = (response as Record<string, unknown>).error;
          const code =
            error && typeof error === "object"
              ? (error as Record<string, unknown>).code
              : undefined;
          finish(apiError(envelope, error, code), true);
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

function apiError(envelope: Record<string, unknown>, error: unknown, code: unknown): SocketResult {
  const detail = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const status = [envelope.status, envelope.status_code, detail.status, detail.status_code].find(
    (value) => typeof value === "number",
  );
  const requestId = [detail.request_id, envelope.request_id].find(
    (value) => typeof value === "string",
  );
  const headerRequestId = [detail.headers, envelope.headers]
    .filter((value): value is Record<string, unknown> => !!value && typeof value === "object")
    .flatMap((headers) => Object.entries(headers))
    .find(
      ([name, value]) => name.toLowerCase() === "x-request-id" && typeof value === "string",
    )?.[1];
  const result =
    typeof status === "number"
      ? status
      : code === "invalid_api_key"
        ? 401
        : code === "rate_limit_exceeded"
          ? 429
          : undefined;
  return {
    kind: "api_error",
    status: result,
    ...(typeof status === "number" ? { httpStatus: status } : {}),
    ...(typeof code === "string" ? { errorCode: code } : {}),
    ...(typeof requestId === "string"
      ? { requestId }
      : typeof headerRequestId === "string"
        ? { requestId: headerRequestId }
        : {}),
  };
}
