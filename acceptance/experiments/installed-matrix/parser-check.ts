import assert from "node:assert/strict";
import cases from "./parser-cases.json";
import editorScenarios from "./editor-scenarios.json";
import transportFixtures from "./transport-fixtures.json";
import { install } from "./transport";
import { createModelProvider } from "../../../src/provider/index";
import { requestCompletionResult } from "../../../src/completion/index";
import { generateNextEdit } from "../../../src/edits/index";
(async () => {
  const events: { name: string; [key: string]: unknown }[] = [];
  const originalWebSocket = globalThis.WebSocket;
  let nativeSocketAttempts = 0;
  class SentinelWebSocket {
    constructor() {
      nativeSocketAttempts++;
      throw new Error("Unexpected native WebSocket");
    }
  }
  globalThis.WebSocket = SentinelWebSocket as unknown as typeof WebSocket;
  const transport = install(
    (name, details) => events.push({ name, ...details }),
    () => true,
  );
  const provider = createModelProvider({
    getApiKey: () => "fixture-only-no-network",
    fetch: (url, init) => globalThis.fetch(url, init),
  });
  try {
    const defaultProvider = createModelProvider({ getApiKey: () => "fixture-only-no-network" });
    try {
      transport.select("continuation");
      const eventStart = events.length;
      const result = await defaultProvider.request({ input: "synthetic" });
      assert.equal(result.status, "completed");
      assert.equal(
        events.slice(eventStart).filter((event) => event.name === "transportRequest").length,
        1,
      );
      assert.equal(nativeSocketAttempts, 0, "default provider must use the fixture guard");
    } finally {
      defaultProvider.dispose();
    }
    for (const [variant, expectedStatus] of Object.entries(cases.providerStatuses)) {
      transport.select(variant);
      const eventStart = events.length;
      const result = await provider.request({ input: "synthetic" });
      assert.equal(result.status, expectedStatus, variant);
      const requests = events
        .slice(eventStart)
        .filter((event) => event.name === "transportRequest");
      assert.equal(requests.length, 1, variant);
      assert.equal(requests[0].serviceTierFast, true, variant);
      if (variant === "cachedContinuation") {
        assert.ok(result.usage);
        assert.equal(result.usage.cachedInputTokens, 4);
      }
      process.stdout.write(`${variant}: provider ${expectedStatus}\n`);
    }
    const neutralScenario = editorScenarios.variants.queuedInsertion;
    const noSuggestionVariant = neutralScenario.defaultTransportResult;
    assert.equal(noSuggestionVariant, "noSuggestion");
    const neutralText = neutralScenario.text;
    const neutralCursor = neutralText.indexOf(neutralScenario.cursorMarker);
    const neutralContext = {
      languageId: "plaintext",
      active: {
        root: 0,
        path: "synthetic.txt",
        languageId: "plaintext",
        text: neutralText,
        start: 0,
      },
      cursor: neutralCursor,
      selection: { start: neutralCursor, end: neutralCursor },
      related: [],
      diagnostics: [],
    };
    transport.select(noSuggestionVariant, { matchRoute: true });
    const completionEventStart = events.length;
    const noSuggestionCompletion = await requestCompletionResult(neutralContext, provider);
    assert.equal(noSuggestionCompletion.status, "no_edit");
    const completionRequests = events
      .slice(completionEventStart)
      .filter((event) => event.name === "transportRequest");
    assert.equal(completionRequests.length, 1);
    assert.equal(completionRequests[0].variant, noSuggestionVariant);
    assert.equal(completionRequests[0].routeContract, "continuation");
    assert.equal(completionRequests[0].spanContract, true);
    assert.equal(completionRequests[0].modelExpected, true);
    assert.equal(transportFixtures.noSuggestionContinuation, "<|no_completion|>");

    transport.select(noSuggestionVariant, { matchRoute: true });
    const nextEditEventStart = events.length;
    const noSuggestionEdit = await generateNextEdit(
      {
        snapshot: {
          uri: "file:///synthetic.txt",
          text: neutralText,
          cursor: neutralCursor,
          selection: { start: neutralCursor, end: neutralCursor },
          version: 1,
        },
        context: neutralContext,
        history: [],
      },
      provider,
    );
    assert.equal(noSuggestionEdit.status, "no_edit");
    const nextEditRequests = events
      .slice(nextEditEventStart)
      .filter((event) => event.name === "transportRequest");
    assert.equal(nextEditRequests.length, 1);
    assert.equal(nextEditRequests[0].variant, noSuggestionVariant);
    assert.equal(nextEditRequests[0].routeContract, "next-edit");
    assert.equal(nextEditRequests[0].spanContract, false);
    assert.equal(nextEditRequests[0].modelExpected, true);
    process.stdout.write("noSuggestion: no_edit on continuation and next-edit routes\n");

    for (const { variant, languageId, path, text, cursor, insertion, expected } of [
      {
        variant: "continuation",
        languageId: "typescript",
        path: "synthetic.ts",
        text: "const value = Math.max(0);\n",
        cursor: 24,
        insertion: ", 2",
        expected: "const value = Math.max(0, 2);\n",
      },
      {
        variant: "rustMember",
        languageId: "rust",
        path: "synthetic.rs",
        text: "fn read() {\r\n    let item = bin.sot();\r\n}\r\n",
        cursor: 33,
        insertion: "l",
        expected: "fn read() {\r\n    let item = bin.slot();\r\n}\r\n",
      },
    ]) {
      transport.select(variant);
      const result = await requestCompletionResult(
        {
          languageId,
          active: { root: 0, path, text, start: 0 },
          cursor,
          selection: { start: cursor, end: cursor },
          related: [],
          diagnostics: [],
        },
        provider,
      );
      assert.deepEqual(result, { status: "edit", edit: { offset: cursor, text: insertion } });
      assert.equal(text.slice(0, cursor) + result.edit.text + text.slice(cursor), expected);
      process.stdout.write(`${variant}: anchored completion\n`);
    }

    transport.select("multilinePython");
    const pythonPrefix = "def double(value):\n    ";
    const pythonContext = {
      languageId: "python",
      active: {
        root: 0,
        path: "synthetic.py",
        languageId: "python",
        text: pythonPrefix + "\n",
        start: 0,
      },
      cursor: pythonPrefix.length,
      selection: { start: pythonPrefix.length, end: pythonPrefix.length },
      related: [],
      diagnostics: [],
    };
    const pythonCompletion = await requestCompletionResult(pythonContext, provider);
    assert.equal(pythonCompletion.status, "edit");
    assert.equal(pythonCompletion.edit.text, "doubled = value * 2\n    return doubled");
    process.stdout.write("multilinePython: completion\n");
    transport.select("widgetMultiline");
    const widgetText = "// MATRIX_WIDGET_CONTROLLED_V1\nfunction example() {\n    fet\n}\n";
    const widgetCursor = 59;
    const widgetContext = {
      languageId: "typescript",
      active: {
        root: 0,
        path: "synthetic.ts",
        languageId: "typescript",
        text: widgetText,
        start: 0,
      },
      cursor: widgetCursor,
      selection: { start: widgetCursor, end: widgetCursor },
      related: [],
      diagnostics: [],
    };
    const widgetCompletion = await requestCompletionResult(widgetContext, provider);
    assert.equal(widgetCompletion.status, "edit");
    assert.equal(widgetCompletion.edit.offset, widgetCursor);
    assert.equal(widgetCompletion.edit.text, 'ch("/api");\n    return true;');
    assert.equal(
      widgetText.slice(0, widgetCursor) +
        widgetCompletion.edit.text +
        widgetText.slice(widgetCursor),
      '// MATRIX_WIDGET_CONTROLLED_V1\nfunction example() {\n    fetch("/api");\n    return true;\n}\n',
    );
    process.stdout.write("widgetMultiline: completion\n");
    transport.select("scrollableMultiline");
    const before = Array.from(
      { length: 120 },
      (_, i) => `// before ${String(i + 1).padStart(3, "0")}\n`,
    ).join("");
    const after = Array.from(
      { length: 120 },
      (_, i) => `// after ${String(i + 1).padStart(3, "0")}\n`,
    ).join("");
    const scrollText = before + "function double(value: number) {\n    \n}\n" + after;
    const scrollCursor = scrollText.indexOf("\n}");
    const scrollContext = {
      languageId: "typescript",
      active: {
        root: 0,
        path: "synthetic.ts",
        languageId: "typescript",
        text: scrollText,
        start: 0,
      },
      cursor: scrollCursor,
      selection: { start: scrollCursor, end: scrollCursor },
      related: [],
      diagnostics: [],
    };
    const scrollCompletion = await requestCompletionResult(scrollContext, provider);
    assert.equal(scrollCompletion.status, "edit");
    assert.equal(scrollCompletion.edit.offset, scrollCursor);
    const insertion = "const doubled = value * 2;\n    return doubled;";
    assert.equal(scrollCompletion.edit.text, insertion);
    const appliedScroll =
      scrollText.slice(0, scrollCursor) + insertion + scrollText.slice(scrollCursor);
    assert.equal(
      appliedScroll,
      before + "function double(value: number) {\n    " + insertion + "\n}\n" + after,
    );
    const scrollFinalCursor = scrollCompletion.edit.offset + scrollCompletion.edit.text.length;
    assert.equal(scrollFinalCursor, appliedScroll.indexOf("\n}", before.length));
    assert.equal(appliedScroll.slice(0, scrollCursor), scrollText.slice(0, scrollCursor));
    assert.equal(appliedScroll.slice(scrollFinalCursor), scrollText.slice(scrollCursor));
    process.stdout.write("scrollableMultiline: completion\n");
    transport.select("multilinePythonEdit");
    const pythonText = pythonPrefix + "\n";
    const pythonSnapshot = {
      uri: "file:///synthetic.py",
      text: pythonText,
      languageId: "python",
      cursor: pythonPrefix.length,
      selection: { start: pythonPrefix.length, end: pythonPrefix.length },
      version: 1,
    };
    const pythonEdit = await generateNextEdit(
      { snapshot: pythonSnapshot, context: pythonContext, history: [] },
      provider,
    );
    if (pythonEdit.status !== "edit") throw new Error("Expected multiline Python edit");
    assert.equal(pythonEdit.status, "edit");
    assert.equal(pythonEdit.edit.expectedText, pythonText);
    assert.equal(
      pythonEdit.edit.text,
      "def double(value):\n    doubled = value * 2\n    return doubled\n",
    );
    process.stdout.write("multilinePythonEdit: edit\n");
    const callRequest = {
      input: JSON.stringify({
        prefix: "",
        before: "function double(value: number) {\n    ",
        after: "\n}\nconst follow = old;",
        suffix: "\n",
      }),
      instructions: "<|no_completion|>",
    };
    const expectedCallSpan =
      "function double(value: number) {\n    calculate()\n}\nconst follow = old;";
    transport.select("callThenFollowup");
    const followResponse = await provider.request(callRequest);
    assert.equal(followResponse.status, "completed");
    assert.equal(followResponse.text, expectedCallSpan);
    transport.select("callThenRewrite");
    const callResponse = await provider.request(callRequest);
    assert.equal(callResponse.status, "completed");
    assert.equal(callResponse.text, expectedCallSpan);
    process.stdout.write("callThenRewrite: continuation completed\n");
    transport.select("callThenFollowupHold");
    const heldContinuation = await provider.request(callRequest);
    assert.equal(heldContinuation.text, expectedCallSpan);
    const heldText = "function double(value: number) {\n    calculate()\n}\nconst follow = old;\n";
    const heldSnapshot = {
      uri: "file:///synthetic.ts",
      text: heldText,
      languageId: "typescript",
      cursor: 0,
      selection: { start: 0, end: 0 },
      version: 1,
    };
    const heldContext = {
      active: { root: 0, path: "synthetic.ts", languageId: "typescript", text: heldText, start: 0 },
      cursor: 0,
      selection: { start: 0, end: 0 },
      related: [],
      diagnostics: [],
    };
    const controller = new AbortController();
    const fixtureFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => fixtureFetch(url, { ...init, signal: controller.signal });
    const eventStart = events.length;
    const pending = generateNextEdit(
      { snapshot: heldSnapshot, context: heldContext, history: [] },
      provider,
    );
    // The transport records the hold synchronously as the request is sent.
    assert.equal(
      events.slice(eventStart).filter((event) => event.name === "transportHeld").length,
      1,
    );
    controller.abort();
    assert.equal(
      events.slice(eventStart).filter((event) => event.name === "transportAborted").length,
      1,
    );
    transport.select("noEdit");
    assert.equal(transport.release(), true);
    const heldResult = await pending;
    globalThis.fetch = fixtureFetch;
    assert.equal(heldResult.status, "edit");
    assert.equal(heldResult.edit.expectedText, "old");
    assert.equal(heldResult.edit.text, "new");
    assert.equal(
      events.slice(eventStart).filter((event) => event.name === "transportRequest").length,
      1,
    );
    const cancelled = new AbortController();
    cancelled.abort();
    const cancelledResult = await generateNextEdit(
      { snapshot: heldSnapshot, context: heldContext, history: [] },
      provider,
      cancelled.signal,
    );
    assert.equal(cancelledResult.status, "provider_failure");
    assert.equal(cancelledResult.providerStatus, "cancelled");
    process.stdout.write("callThenFollowupHold: released edit\n");
    for (const {
      variant,
      text,
      status,
      reason,
      expected,
      replacement,
      finalText,
      cursorBefore,
    } of cases.nextEdits) {
      transport.select(variant);
      const snapshot = {
        uri: "file:///synthetic.ts",
        text,
        languageId: "typescript",
        cursor: 0,
        selection: { start: 0, end: 0 },
        version: 1,
      };
      const context = {
        active: { root: 0, path: "synthetic.ts", languageId: "typescript", text, start: 0 },
        cursor: 0,
        selection: { start: 0, end: 0 },
        related: [],
        diagnostics: [],
      };
      const result = await generateNextEdit({ snapshot, context, history: [] }, provider);
      assert.equal(result.status, status, variant);
      if (status === "suppressed") assert.deepEqual(result, { status, reason }, variant);
      if (status === "edit") {
        if (result.status !== "edit") throw new Error(`Expected edit result: ${variant}`);
        assert.equal(result.edit.expectedText, expected, variant);
        assert.equal(result.edit.text, replacement, variant);
        if (finalText !== undefined) {
          const { start, end } = result.edit;
          assert.ok(start >= 0 && start <= end && end <= text.length, variant);
          assert.equal(text.slice(start, end), expected, variant);
          const applied = text.slice(0, start) + replacement + text.slice(end);
          assert.equal(applied, finalText, variant);
          const defaultCursor = start + replacement.length;
          assert.ok(defaultCursor >= 0 && defaultCursor <= applied.length, variant);
          assert.ok(cursorBefore, variant);
          assert.equal(defaultCursor, finalText.indexOf(cursorBefore), variant);
        }
      }
      process.stdout.write(`${variant}: ${reason ? `${status} (${reason})` : status}\n`);
    }
  } finally {
    provider.dispose();
    transport.dispose();
    try {
      assert.equal(nativeSocketAttempts, 0, "fixture provider must not reach the native WebSocket");
      assert.equal(globalThis.WebSocket, SentinelWebSocket, "fixture must restore the WebSocket");
    } finally {
      globalThis.WebSocket = originalWebSocket;
    }
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
