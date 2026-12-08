import { getGitContextState, type GitContextState } from "./git";

/** Host values are current editor snapshots; offsets use UTF-16 code units. */
export interface DocumentSnapshot {
  uri: string;
  text: string;
}
export type OpenDocumentReference =
  | DocumentSnapshot
  | { uri: string; read(identityUri: string, range: TextRange): string | undefined };
/** Start and end offsets in UTF-16 code units. */
export interface TextRange {
  start: number;
  end: number;
}
/** A host lookup skipped by its current collection's read budget. */
export const DEFERRED_DOCUMENT = Symbol("deferred-document");
export type DocumentLookupResult = DocumentSnapshot | typeof DEFERRED_DOCUMENT | undefined;
export interface EditorSnapshot extends DocumentSnapshot {
  cursor: number;
  selection: TextRange;
}
/** Matches VS Code's diagnostic severity values. */
export const DiagnosticSeverity = {
  Error: 0,
  Warning: 1,
  Information: 2,
  Hint: 3,
} as const;
export type DiagnosticSeverity = (typeof DiagnosticSeverity)[keyof typeof DiagnosticSeverity];

export interface Diagnostic {
  message: string;
  start: number;
  end: number;
  severity?: DiagnosticSeverity;
}

export function contextDiagnostics(
  diagnostics: readonly Diagnostic[],
  { start, end }: TextRange,
): Diagnostic[] {
  return diagnostics
    .filter(
      (diagnostic) =>
        Number.isFinite(diagnostic.start) &&
        Number.isFinite(diagnostic.end) &&
        diagnostic.start >= start &&
        diagnostic.end <= end &&
        diagnostic.end >= diagnostic.start,
    )
    .slice(0, 50)
    .map(({ message, start, end, severity }) => ({
      message: message.slice(0, boundary(message, 1000, -1)),
      start,
      end,
      ...(severity === undefined ? {} : { severity }),
    }));
}

export interface ContextHost {
  getActive(): EditorSnapshot | undefined;
  getOpenDocuments(): OpenDocumentReference[];
  getDocument?(uri: string): DocumentLookupResult;
  getRoots(): string[];
  getExclusions(): string[];
  getGitContextState?(uri: string, checkNew: boolean): Promise<GitContextState>;
  getRecent(): string[];
  setRecent(uris: string[]): void;
  getDiagnostics(uri: string): Diagnostic[];
}
export interface ContextFile {
  root: number;
  path: string;
  text: string;
  start: number;
}
export function contextFileExcerpt({ root, path, text, start }: ContextFile): ContextFile {
  return { root, path, text, start };
}
export interface OutboundContext {
  active: ContextFile;
  cursor: number;
  selection: TextRange;
  diagnostics: Diagnostic[];
  related: ContextFile[];
}
export interface ContextOptions {
  before?: number;
  after?: number;
  related?: number;
}

export const defaultActivePrefixCodeUnits = 24_000;
export const defaultActiveSuffixCodeUnits = 8_000;
const relatedExcerptCodeUnits = 8_000;
const relatedReadLookaheadCodeUnits = 1;

const newFileExclusionPatterns = [
  ".env",
  ".env.*",
  ".dev.vars",
  "secrets.yml",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "*.ppk",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.crt",
  "*.cer",
];
function location(uri: string, roots: string[]): { root: number; path: string } | undefined {
  try {
    const file = new URL(uri);
    if (file.protocol !== "file:" || file.search || file.hash || /%2f|%5c/i.test(file.pathname))
      return undefined;
    let best: { root: number; path: string; length: number } | undefined;
    roots.forEach((value, root) => {
      const base = new URL(value);
      if (base.protocol !== "file:" || base.host !== file.host || /%2f|%5c/i.test(base.pathname))
        return;
      const basePath = decodeURIComponent(base.pathname);
      const filePath = decodeURIComponent(file.pathname);
      const prefix = basePath.endsWith("/") ? basePath : `${basePath}/`;
      if (filePath.startsWith(prefix) && (!best || prefix.length > best.length)) {
        const path = filePath.slice(prefix.length);
        if (
          path &&
          !path.split("/").some((part) => part === ".." || part === "." || part.includes("\\"))
        )
          best = { root, path, length: prefix.length };
      }
    });
    return best && { root: best.root, path: best.path };
  } catch {
    return undefined;
  }
}

function patternRegex(pattern: string): RegExp {
  let result = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charAt(i);
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") {
          i++;
          result += "(?:.*/)?";
        } else result += ".*";
      } else result += "[^/]*";
    } else if (c === "?") result += "[^/]";
    else if ("[]{}!\\".includes(c)) throw new Error("Unsupported exclusion pattern");
    else result += c.replace(/[.+^$()|]/g, "\\$&");
  }
  return new RegExp(`${result}$`, "is");
}

function checkPath(
  uri: string,
  roots: string[],
  exclusions: string[],
): { sensitive: boolean } | undefined {
  const found = location(uri, roots);
  if (!found) return undefined;
  try {
    const paths = roots.flatMap((root) => {
      const match = location(uri, [root]);
      return match ? [match.path] : [];
    });
    const excluded = exclusions.some((pattern) => {
      if (!pattern || pattern.startsWith("/") || pattern.includes(".."))
        throw new Error("Invalid exclusion pattern");
      return paths.some((path) =>
        patternRegex(pattern).test(pattern.includes("/") ? path : path.split("/").pop()!),
      );
    });
    if (excluded) return undefined;
    const basename = found.path.split("/").pop()!;
    return {
      sensitive: newFileExclusionPatterns.some((pattern) => patternRegex(pattern).test(basename)),
    };
  } catch {
    return undefined;
  }
}

function allowsGitState(sensitive: boolean, state: GitContextState): boolean {
  return state === "existing" || (!sensitive && (state === "new" || state === "unavailable"));
}

export function isAllowed(
  uri: string,
  roots: string[],
  exclusions: string[],
  state: GitContextState = "unavailable",
): boolean {
  const path = checkPath(uri, roots, exclusions);
  return path !== undefined && allowsGitState(path.sensitive, state);
}

function boundary(text: string, offset: number, direction: -1 | 1): number {
  const n = Math.max(0, Math.min(text.length, Math.floor(offset)));
  if (
    n > 0 &&
    n < text.length &&
    /[\uD800-\uDBFF]/.test(text.charAt(n - 1)) &&
    /[\uDC00-\uDFFF]/.test(text.charAt(n))
  )
    return n + direction;
  return n;
}

function budget(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.max(0, Math.floor(value));
}

export function activeContextWindow(
  text: string,
  offset: number,
  { before, after }: Pick<ContextOptions, "before" | "after">,
): TextRange & { cursor: number } {
  const cursor = boundary(text, offset, -1);
  return {
    cursor,
    start: boundary(text, cursor - budget(before, defaultActivePrefixCodeUnits), 1),
    end: boundary(text, cursor + budget(after, defaultActiveSuffixCodeUnits), -1),
  };
}

const latestCollection = new WeakMap<ContextHost, symbol>();

export async function collectContext(
  host: ContextHost,
  options: ContextOptions = {},
): Promise<OutboundContext | undefined> {
  const request = Symbol();
  latestCollection.set(host, request);
  const active = host.getActive();
  const roots = [...host.getRoots()];
  const exclusions = [...host.getExclusions()];
  const isCurrent = (): boolean => {
    if (latestCollection.get(host) !== request) return false;
    const currentRoots = host.getRoots();
    const currentExclusions = host.getExclusions();
    return (
      latestCollection.get(host) === request &&
      roots.length === currentRoots.length &&
      roots.every((root, index) => root === currentRoots[index]) &&
      exclusions.length === currentExclusions.length &&
      exclusions.every((pattern, index) => pattern === currentExclusions[index])
    );
  };

  // Check workspace and explicit exclusions first. Only sensitive names need a Git status check.
  const allowsContext = async (uri: string): Promise<boolean> => {
    if (!isCurrent()) return false;
    const path = checkPath(uri, roots, exclusions);
    if (!path) return false;
    try {
      const state = host.getGitContextState
        ? await host.getGitContextState(uri, path.sensitive)
        : await getGitContextState(uri, path.sensitive);
      return allowsGitState(path.sensitive, state);
    } catch {
      // If Git cannot evaluate the policy, skip this file.
      return false;
    }
  };
  if (
    !active ||
    !Number.isFinite(active.cursor) ||
    !Number.isFinite(active.selection.start) ||
    !Number.isFinite(active.selection.end) ||
    !(await allowsContext(active.uri)) ||
    !isCurrent()
  )
    return undefined;
  const loc = location(active.uri, roots)!;
  const { cursor, start, end } = activeContextWindow(active.text, active.cursor, options);
  const documents = host.getOpenDocuments();
  const recent = host.getRecent();
  const ordered = [...recent, ...documents.map((doc) => doc.uri)];

  // Normalize equivalent URL encodings so the same document occupies one slot.
  const identity = (uri: string) => {
    try {
      const u = new URL(uri);
      u.pathname = u.pathname
        .split("/")
        .map((segment) => encodeURIComponent(decodeURIComponent(segment)))
        .join("/");
      return u.href;
    } catch {
      return uri;
    }
  };

  const activeIdentity = identity(active.uri);
  const candidates = [...new Set(ordered.map(identity))]
    .filter((uri) => uri !== activeIdentity)
    .slice(0, 49);
  const identities = [activeIdentity];

  // Keep recent files ahead of other open files while limiting concurrent Git checks.
  for (let index = 0; index < candidates.length; index += 8) {
    const batch = candidates.slice(index, index + 8);
    const allowed = await Promise.all(batch.map(allowsContext));
    if (!isCurrent()) return undefined;
    identities.push(...batch.filter((_, i) => allowed[i]));
  }

  if (!isCurrent()) return undefined;
  const missing = new Set<string>();
  const related: ContextFile[] = [];
  const limit = Math.min(5, budget(options.related, 5));
  for (const uri of identities) {
    if (!isCurrent()) return undefined;
    if (uri === activeIdentity || related.length >= limit) continue;
    // Prefer the open buffer, which can contain edits that are still unsaved.
    const openDocument = documents.find((doc) => identity(doc.uri) === uri);
    let document: DocumentSnapshot | undefined;
    if (openDocument) {
      if ("text" in openDocument) {
        document = openDocument;
      } else {
        try {
          const text = openDocument.read(uri, {
            start: 0,
            end: relatedExcerptCodeUnits + relatedReadLookaheadCodeUnits,
          });
          if (text !== undefined) document = { uri: openDocument.uri, text };
        } catch {
          // A closed or changed open buffer is omitted.
        }
      }
    } else if (host.getDocument) {
      try {
        const result = host.getDocument(uri);
        if (result === DEFERRED_DOCUMENT) continue;
        document = result;
      } catch {
        missing.add(uri);
        continue;
      }
      if (!document) missing.add(uri);
    }
    const place = location(uri, roots);
    if (!document || identity(document.uri) !== uri || !place) continue;
    const endOffset = boundary(document.text, relatedExcerptCodeUnits, -1);
    related.push({
      ...place,
      text: document.text.slice(0, endOffset),
      start: 0,
    });
  }
  if (!isCurrent()) return undefined;
  const result: OutboundContext = {
    active: { ...loc, text: active.text.slice(start, end), start },
    cursor,
    selection: {
      start: boundary(active.text, active.selection.start, -1),
      end: boundary(active.text, active.selection.end, 1),
    },
    diagnostics: contextDiagnostics(host.getDiagnostics(active.uri), { start, end }),
    related,
  };
  if (!isCurrent()) return undefined;
  host.setRecent(identities.filter((uri) => !missing.has(uri)));
  return isCurrent() ? result : undefined;
}
