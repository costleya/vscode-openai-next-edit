import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { parseArgs } from "node:util";
import ts from "typescript";
import { fixtures } from "./load-fixtures.mts";

// Production TS imports use extensionless relative paths resolved by the VS Code bundle.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!specifier.startsWith(".") || /\.[cm]?[jt]s$/.test(specifier))
      return nextResolve(specifier, context);
    try {
      return nextResolve(`${specifier}.ts`, context);
    } catch (error) {
      if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
      return nextResolve(`${specifier}/index.ts`, context);
    }
  },
});
const [context, completion, shortlist, decisions, provider, parser, syntaxGate] = await Promise.all(
  [
    import("../../src/context/index.ts"),
    import("../../src/completion/index.ts"),
    import("../../src/completion/shortlist.ts"),
    import("../../src/provider/decisions.ts"),
    import("../../src/provider/index.ts"),
    import("../../src/completion/syntax-gate/typescript.ts"),
    import("../../src/completion/syntax-gate.ts"),
  ],
).finally(() => hooks.deregister());

const { values } = parseArgs({
  options: {
    live: { type: "boolean" },
    case: { type: "string" },
    repetitions: { type: "string" },
  },
});
const repetitions = Number(values.repetitions ?? "1");
if (!Number.isSafeInteger(repetitions) || repetitions < 1)
  throw new Error("--repetitions must be a positive integer");
const selected = [...fixtures.entries()].filter(
  ([, fixture]) => values.case === undefined || fixture.id === values.case,
);
if (selected.length === 0) throw new Error(`Unknown fixture: ${values.case}`);
const getApiKey = () => (values.live ? process.env.OPENAI_API_KEY : "offline");
if (!getApiKey()) throw new Error("OPENAI_API_KEY is required for --live");

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function collectTypeScript(file, text, cursor) {
  const started = performance.now();
  const service = ts.createLanguageService({
    getScriptFileNames: () => [file],
    getScriptVersion: () => "1",
    getScriptSnapshot: (name) => (name === file ? ts.ScriptSnapshot.fromString(text) : undefined),
    getCurrentDirectory: () => "/benchmark",
    getCompilationSettings: () => ({ allowJs: true, checkJs: true, noLib: true, noResolve: true }),
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    fileExists: (name) => name === file,
    readFile: (name) => (name === file ? text : undefined),
  });
  try {
    const result = service.getCompletionsAtPosition(file, cursor, {});
    return {
      items: (result?.entries ?? []).map((candidate) => ({
        label: candidate.name,
        insertText: candidate.insertText,
      })),
      durationMs: performance.now() - started,
    };
  } finally {
    service.dispose();
  }
}

async function prepare(fixture) {
  const cursor = fixture.prefix.length;
  const text = fixture.prefix + fixture.suffix;
  const root = "file:///benchmark/";
  const snapshot = {
    uri: new URL(fixture.path, root).href,
    text,
    cursor,
    selection: { start: cursor, end: cursor },
    version: 1,
  };
  const outbound = await context.collectContext({
    getActive: () => snapshot,
    getOpenDocuments: () => [snapshot],
    getRoots: () => [root],
    getExclusions: () => [],
    getGitContextState: async () => "existing",
    getRecent: () => [],
    setRecent: () => {},
    getDiagnostics: () => [],
  });
  if (!outbound) throw new Error(`Context unavailable for ${fixture.id}`);
  const collection =
    fixture.collection === "typescript-service"
      ? collectTypeScript(`/benchmark/${fixture.path}`, text, cursor)
      : { items: fixture.candidates.map((label) => ({ label })), durationMs: null };
  const line = text.slice(text.lastIndexOf("\n", cursor - 1) + 1, text.indexOf("\n", cursor));
  const character = cursor - (text.lastIndexOf("\n", cursor - 1) + 1);
  const lineNumber = text.slice(0, cursor).split("\n").length - 1;
  const position = { line: lineNumber, character };
  const typed = /\w+$/.exec(line.slice(0, character))?.[0] ?? "";
  const wordRange = typed
    ? { start: { line: lineNumber, character: character - typed.length }, end: position }
    : undefined;
  const normalizationStarted = performance.now();
  const candidates = shortlist.collectShortlistCandidates(
    collection.items,
    line,
    position,
    wordRange,
  );
  const normalizationMs = performance.now() - normalizationStarted;
  const usefulInsertions = [fixture.expectedInsertion, ...(fixture.alternativeInsertions ?? [])];
  if (
    (["ts-console-log-call", "ts-single-relevant"].includes(fixture.id) &&
      candidates.length !== 1) ||
    (["js-many-relevant", "js-multiple-plausible"].includes(fixture.id) && candidates.length < 7) ||
    (fixture.collection === "typescript-service" &&
      usefulInsertions.some(
        (insertion) => !candidates.some((candidate) => insertion.startsWith(candidate.insertion)),
      ))
  )
    throw new Error(
      `Language-service fixture did not produce its expected shortlist for ${fixture.id}`,
    );
  return {
    fixture,
    snapshot,
    outbound: { ...outbound, languageId: fixture.language },
    candidates,
    collection: {
      source: fixture.collection,
      rawCandidateCount: collection.items.length,
      eligibleCandidateCount: candidates.length,
      durationMs: collection.durationMs,
      normalizationMs,
    },
  };
}

function grade({ fixture, snapshot }, result) {
  if (result.status !== "edit") return { syntaxSafe: null, useful: false };
  const { text: insertion, offset } = result.edit;
  const source = snapshot.text;
  if (offset !== snapshot.cursor) throw new Error(`Invalid cursor insertion for ${fixture.id}`);
  const edited = source.slice(0, offset) + insertion + source.slice(offset);
  const start = source.lastIndexOf("\n", offset - 1) + 1;
  const end = source.indexOf("\n", offset);
  const editedLine = edited.slice(start, end + insertion.length);
  const matches = !editedLine.trim().includes("\n") && fixture.expectedLine.test(editedLine);
  if (fixture.language === "python") return { syntaxSafe: null, useful: matches, insertion };
  const parsed = parser.parseTypeScript(edited, fixture.language);
  const syntaxSafe = parsed?.status === "available" && parsed.diagnostics.length === 0;
  return { syntaxSafe, useful: syntaxSafe && matches, insertion };
}

function captureUsage(data) {
  const tokenCount = (count) => (Number.isSafeInteger(count) && count >= 0 ? count : null);
  return {
    inputTokens: tokenCount(data?.input_tokens),
    outputTokens: tokenCount(data?.output_tokens),
    totalTokens: tokenCount(data?.total_tokens),
    cachedInputTokens: tokenCount(data?.input_tokens_details?.cached_tokens),
  };
}

function offlineCompletion(text) {
  return Response.json({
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
}

let offlineInsertion;
const fim = provider.createModelProvider({
  getApiKey,
  ...(values.live
    ? {}
    : {
        fetch: async (_url, init) => {
          const { input } = JSON.parse(init.body);
          const live = typeof input === "string" ? input : input[0].content.at(-1).text;
          const { before, after } = JSON.parse(live);
          if (typeof before !== "string" || typeof after !== "string")
            throw new Error("Offline FIM request is missing cursor spans");
          return offlineCompletion(before + offlineInsertion + after);
        },
      }),
});

async function runAttempt(prepared, variant) {
  const { fixture, snapshot, outbound, candidates, collection } = prepared;
  const started = performance.now();
  offlineInsertion = fixture.expectedInsertion;
  let ranked;
  let decisionsMs = null;
  let decisionsUsage = null;
  let decisionsHttpStatus = null;
  if (variant === "shortlist" && candidates.length) {
    ranked = await decisions.requestShortlist(outbound, candidates, {
      getApiKey,
      fetch: async (url, init) => {
        if (!values.live) {
          const matchingIndex = candidates.findIndex(({ insertion }) =>
            shortlist.matchesShortlistPrefix(fixture.expectedInsertion, fixture.suffix, [
              insertion,
            ]),
          );
          const choice = matchingIndex < 0 ? "none" : `candidate_${matchingIndex}`;
          return Response.json({
            answers: [
              {
                type: "choice",
                name: "completion",
                choice,
                confidence: 1,
              },
            ],
          });
        }
        const response = await fetch(url, init);
        decisionsHttpStatus = response.status;
        const read = response.json.bind(response);
        response.json = async () => {
          const data = await read();
          if (data?.usage) decisionsUsage = captureUsage(data.usage);
          return data;
        };
        return response;
      },
    });
    if (!values.live && ranked.status !== "completed")
      throw new Error(`Unexpected offline Decisions status for ${fixture.id}: ${ranked.status}`);
    decisionsMs = performance.now() - started;
  }
  let fimRequestHash;
  let fimObservation;
  const allowedPrefixes = ranked?.prefixes ?? [];
  const result = await completion.requestCompletionResult(
    { ...outbound, ...(allowedPrefixes.length ? { allowedPrefixes } : {}) },
    {
      async request(request, signal, observer, onTextDelta) {
        fimRequestHash = hash(request);
        return fim.request(
          request,
          signal,
          (observation) => {
            fimObservation = observation;
            return observer?.(observation);
          },
          onTextDelta,
        );
      },
    },
  );
  const fimFinished = performance.now();
  let syntaxGateStatus = "not_checked";
  let syntaxGateMs = null;
  if (result.status === "edit") {
    const { offset, text } = result.edit;
    try {
      const validation = await syntaxGate.compareReplacementDiagnostics({
        source: snapshot.text,
        start: offset,
        end: offset,
        insertion: text,
        languageId: outbound.languageId,
      });
      syntaxGateStatus = validation.status;
    } catch {
      // Match the session's fail-open behavior when the parser throws.
      syntaxGateStatus = "unavailable";
    }
    syntaxGateMs = performance.now() - fimFinished;
  }
  const replayElapsedMs = performance.now() - started;
  const suppressed = syntaxGateStatus === "introduced";
  const completionStatus = suppressed ? "suppressed" : result.status;
  const { useful: rubricUseful, ...quality } = grade(prepared, result);
  const useful = !suppressed && rubricUseful;
  const collectionAdjustment =
    variant === "baseline"
      ? 0
      : collection.durationMs === null
        ? null
        : collection.durationMs + collection.normalizationMs;
  return {
    completionStatus:
      result.status === "provider_failure" ? result.providerStatus : completionStatus,
    syntaxGateStatus,
    syntaxGateMs,
    decisionsStatus: ranked?.status ?? "not_requested",
    decisionsHttpStatus,
    confidence: ranked?.confidence ?? null,
    allowedPrefixes,
    decisionsMs,
    replayElapsedMs,
    replayTimeToUsefulMs: useful ? replayElapsedMs : null,
    timeToUsefulWithMeasuredCollectionMs:
      useful && collectionAdjustment !== null ? replayElapsedMs + collectionAdjustment : null,
    fimRequestHash,
    fimProviderStatus: fimObservation?.status ?? null,
    fimDispatchAttempts: fimObservation?.dispatchAttempts ?? null,
    fimDispatchToResultMs:
      fimObservation?.dispatchedAtMs === undefined
        ? null
        : fimFinished - fimObservation.dispatchedAtMs,
    usage: { decisions: decisionsUsage, fim: fimObservation?.usage ?? null },
    ...quality,
    useful,
  };
}

function difference(base, feature) {
  return typeof base === "number" && typeof feature === "number" ? feature - base : null;
}

function totalInputTokens(attempt) {
  const fimInput = attempt.usage.fim?.inputTokens;
  const decisionsInput =
    attempt.usage.decisions?.inputTokens ??
    (attempt.decisionsStatus === "not_requested" ? 0 : null);
  return typeof fimInput === "number" && typeof decisionsInput === "number"
    ? fimInput + decisionsInput
    : null;
}

function pairedDeltas(reference, feature) {
  return {
    extraFimInputTokens: difference(
      reference.usage.fim?.inputTokens,
      feature.usage.fim?.inputTokens,
    ),
    extraTotalInputTokens: difference(totalInputTokens(reference), totalInputTokens(feature)),
    pairedReplayDeltaMs: difference(reference.replayElapsedMs, feature.replayElapsedMs),
    pairedUsefulReplayDeltaMs: difference(
      reference.replayTimeToUsefulMs,
      feature.replayTimeToUsefulMs,
    ),
    pairedUsefulWithCollectionDeltaMs: difference(
      reference.timeToUsefulWithMeasuredCollectionMs,
      feature.timeToUsefulWithMeasuredCollectionMs,
    ),
  };
}

const results = [];
const referenceVariant = "baseline";
const featureVariant = "shortlist";
try {
  for (const [index, fixture] of selected) {
    const prepared = await prepare(fixture);
    for (let iteration = 0; iteration < repetitions; iteration++) {
      const order =
        (index + iteration) % 2
          ? [featureVariant, referenceVariant]
          : [referenceVariant, featureVariant];
      const observations = {};
      for (const variant of order) observations[variant] = await runAttempt(prepared, variant);
      const { baseline, shortlist } = observations;
      if (
        (baseline.fimRequestHash !== shortlist.fimRequestHash) !==
        shortlist.allowedPrefixes.length > 0
      )
        throw new Error(`Unexpected FIM request for ${fixture.id}`);
      const evidence = pairedDeltas(baseline, shortlist);
      results.push({
        id: fixture.id,
        language: fixture.language,
        iteration,
        order,
        contextHash: hash(prepared.outbound),
        collection: prepared.collection,
        candidates: prepared.candidates,
        ...evidence,
        ...observations,
      });
      process.stderr.write(`${fixture.id} #${iteration + 1} finished\n`);
    }
  }
} finally {
  fim.dispose();
}
console.log(
  JSON.stringify(
    {
      mode: values.live ? "live" : "offline",
      comparison: "baseline-vs-decisions",
      referenceVariant,
      featureVariant,
      node: process.version,
      typescript: ts.version,
      fimModel: provider.modelForRoute("continuation"),
      repetitions,
      pairs: results,
    },
    null,
    2,
  ),
);
