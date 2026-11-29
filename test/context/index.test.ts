import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vite-plus/test";
import { createTestFaker } from "../fixtures/faker";
import {
  collectContext,
  DEFERRED_DOCUMENT,
  DiagnosticSeverity,
  isAllowed,
  type ContextHost,
  type DocumentSnapshot,
  type EditorSnapshot,
} from "../../src/context/index";

const roots = ["file:///workspace/one", "file:///workspace/two"];
const doc = (name: string, text = name): DocumentSnapshot => ({
  uri: `file:///workspace/${name}`,
  text,
});
const editor = (name = "one/main.ts", text = "before😀after"): EditorSnapshot => ({
  ...doc(name, text),
  cursor: 8,
  selection: { start: 6, end: 8 },
});
function host(overrides: Partial<ContextHost> = {}): ContextHost {
  return {
    getActive: () => editor(),
    getOpenDocuments: () => [],
    getRoots: () => roots,
    getExclusions: () => [],
    getRecent: () => [],
    setRecent: vi.fn(),
    getDiagnostics: () => [],
    getGitContextState: async () => "unavailable",
    ...overrides,
  };
}

describe("context exclusion policy", () => {
  it.each([
    ".env",
    ".env.local",
    ".dev.vars",
    "secrets.yml",
    "server.pem",
    "server.key",
    "server.p12",
    "server.pfx",
    "server.crt",
    "server.cer",
  ])("excludes default secret %s at any depth", (name) => {
    expect(isAllowed(`file:///workspace/one/nested/${name}`, roots, [])).toBe(false);
  });
  it("enforces roots, file scheme and configured globs", () => {
    expect(isAllowed("file:///workspace/one/src/code.ts", roots, ["**/private/**"])).toBe(true);
    expect(isAllowed("file:///workspace/one/src/private/key.ts", roots, ["**/private/**"])).toBe(
      false,
    );
    expect(isAllowed("file:///workspace/one-sibling/code.ts", roots, [])).toBe(false);
    expect(isAllowed("untitled:code.ts", roots, [])).toBe(false);
    expect(isAllowed("file:///workspace/one/code.ts", [], [])).toBe(false);
  });
  it("fails closed on malformed exclusions and malformed identities", () => {
    for (const pattern of ["", "/absolute", "../escape", "[abc]"]) {
      expect(isAllowed("file:///workspace/one/code.ts", roots, [pattern])).toBe(false);
    }
    for (const uri of [
      "not a URI",
      "file:///workspace/one/code.ts?query",
      "file:///workspace/one/code.ts#fragment",
      "file://other/workspace/one/code.ts",
    ]) {
      expect(isAllowed(uri, roots, [])).toBe(false);
    }
  });
  it("matches basename and path patterns and selects the most specific workspace root", async () => {
    expect(isAllowed("file:///workspace/one/src/test1.ts", roots, ["test?.ts"])).toBe(false);
    expect(isAllowed("file:///workspace/one/src/test.ts", roots, ["src/*.ts"])).toBe(false);
    expect(
      (await collectContext(
        host({
          getActive: () => editor("one/nested/main.ts"),
          getRoots: () => [roots[0], "file:///workspace/one/nested"],
        }),
      ))!.active,
    ).toMatchObject({ root: 1, path: "main.ts" });
  });
});

describe("collectContext", () => {
  it("serializes unsaved active text, coordinates, diagnostics and distinct multi-root identities", async () => {
    const faker = createTestFaker("context active text and multi-root identities");
    const secondText = faker.lorem.words(4);
    const visibleMessage = `Visible: ${faker.lorem.sentence(3)}`;
    const outsideMessage = `Outside: ${faker.lorem.sentence(3)}`;
    const active = editor();
    const second = doc("two/main.ts", secondText);
    const context = await collectContext(
      host({
        getActive: () => active,
        getOpenDocuments: () => [second, doc("one/.env", "SECRET_CONTENT")],
        getDiagnostics: () => [
          { message: visibleMessage, start: 6, end: 8 },
          { message: outsideMessage, start: 0, end: 2 },
        ],
      }),
      { before: 4, after: 4 },
    );
    expect(context).toEqual({
      active: { root: 0, path: "main.ts", text: "re😀afte", start: 4 },
      cursor: 8,
      selection: { start: 6, end: 8 },
      diagnostics: [{ message: visibleMessage, start: 6, end: 8 }],
      related: [
        {
          root: 1,
          path: "main.ts",
          text: secondText,
          start: 0,
        },
      ],
    });
    expect(JSON.stringify(context)).not.toContain("SECRET_CONTENT");
  });
  it("honors default and configurable budgets without splitting surrogate pairs", async () => {
    const faker = createTestFaker("context active text budget and Unicode");
    const text = `${faker.string.alphanumeric(24001)}😀${faker.string.alphanumeric(8001)}`;
    const active = {
      ...editor("one/long.ts", text),
      cursor: 24003,
      selection: { start: 24001, end: 24003 },
    };
    const result = (await collectContext(host({ getActive: () => active })))!;
    expect(result.active.start).toBe(3);
    expect(result.active.text).toBe(text.slice(3, 32003));
    expect(result.active.text.length).toBe(32000);
    const unicode = (await collectContext(host({ getActive: () => ({ ...editor(), cursor: 8 }) }), {
      before: 1,
      after: 1,
    }))!;
    expect(unicode.active.text).toBe("a");
    expect(unicode.active.start).toBe(8);
  });
  it("does not collect when the active document is unavailable, excluded, outside a root or non-file", async () => {
    for (const active of [
      undefined,
      editor("one/.env"),
      editor("other/file.ts"),
      { ...editor(), uri: "untitled:buffer" },
    ]) {
      const h = host({ getActive: () => active });
      expect(await collectContext(h)).toBeUndefined();
      expect(h.setRecent).not.toHaveBeenCalled();
    }
  });
  it("caps related files and filters excluded, missing and non-file identities", async () => {
    const faker = createTestFaker("context related file filtering and cap");
    const files = Array.from({ length: 7 }, (_, index) => ({
      path: `${faker.string.alphanumeric(8)}-${index}.ts`,
      text: faker.lorem.sentence(),
    }));
    const open = files.map(({ path, text }) => doc(`one/${path}`, text));
    const h = host({
      getOpenDocuments: () => [...open, doc("one/private.ts", "LEAK")],
      getExclusions: () => ["private.ts"],
      getRecent: () => ["file:///workspace/one/missing.ts", "untitled:other"],
    });
    const result = (await collectContext(h, { related: 99 }))!;
    expect(result.related).toEqual(
      files.slice(0, 5).map((file) => ({ ...file, root: 0, start: 0 })),
    );
    expect(JSON.stringify(result)).not.toContain("LEAK");
    expect((await collectContext(h, { related: 2 }))!.related).toHaveLength(2);
    expect((await collectContext(h, { related: 0 }))!.related).toHaveLength(0);
  });
  it("reads only selected eligible open documents and skips all reads when disabled", async () => {
    const selected = doc("one/selected.ts", "unsaved selected");
    const ignored = doc("one/ignored.ts", "ignored content");
    const excluded = doc("one/private.ts", "excluded content");
    const later = doc("one/later.ts", "later content");
    const documents = [ignored, excluded, selected, later];
    const reads = new Map(documents.map((document) => [document.uri, vi.fn(() => document.text)]));
    const h = host({
      getOpenDocuments: () => documents.map(({ uri }) => ({ uri, read: reads.get(uri)! })),
      getExclusions: () => ["private.ts"],
      getGitContextState: async (uri) => (uri === ignored.uri ? "ignored" : "existing"),
    });

    const disabled = await collectContext(h, { related: 0 });
    expect(disabled?.related).toEqual([]);
    for (const read of reads.values()) expect(read).not.toHaveBeenCalled();

    const result = await collectContext(h, { related: 1 });
    expect(result?.related).toEqual([
      { root: 0, path: "selected.ts", text: "unsaved selected", start: 0 },
    ]);
    expect(reads.get(selected.uri)).toHaveBeenCalledOnce();
    expect(reads.get(selected.uri)).toHaveBeenCalledWith(selected.uri, { start: 0, end: 8001 });
    for (const document of [ignored, excluded, later])
      expect(reads.get(document.uri)).not.toHaveBeenCalled();
  });
  it.each(["missing", "throws"] as const)(
    "omits a related open buffer if its bounded read %s",
    async (failure) => {
      const uri = doc("one/unavailable.ts").uri;
      const read = vi.fn(() => {
        if (failure === "throws") throw new Error("closed");
        return undefined;
      });
      const setRecent = vi.fn();
      const result = await collectContext(
        host({ getOpenDocuments: () => [{ uri, read }], getRecent: () => [uri], setRecent }),
      );
      expect(result?.related).toEqual([]);
      expect(read).toHaveBeenCalledOnce();
      expect(setRecent.mock.calls[0][0]).toContain(uri);
    },
  );
  it("revalidates recent identities and reads current content after reload and configuration changes", async () => {
    let exclusions: string[] = [];
    let recent = ["file:///workspace/one/recent.ts", "file:///workspace/one/deleted.ts"];
    let current = doc("one/recent.ts", "current unsaved content");
    const h = host({
      getRecent: () => recent,
      setRecent: (value) => {
        recent = value;
      },
      getExclusions: () => exclusions,
      getOpenDocuments: () => [current],
    });
    expect((await collectContext(h))!.related[0].text).toBe("current unsaved content");
    current = doc("one/recent.ts", "updated content");
    expect((await collectContext(h))!.related[0].text).toBe("updated content");
    exclusions = ["recent.ts"];
    expect(JSON.stringify(await collectContext(h))).not.toContain("updated content");
    expect(recent).not.toContain(current.uri);
  });
  it("does not let an older collection overwrite newer recent identities", async () => {
    const older = editor("one/older.ts");
    const newer = editor("one/newer.ts");
    let active = older;
    let releaseOlder!: () => void;
    const olderState = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    const setRecent = vi.fn<(uris: string[]) => void>();
    const h = host({
      getActive: () => active,
      setRecent,
      getGitContextState: async (uri) => {
        if (uri === older.uri) await olderState;
        return "existing";
      },
    });
    const olderCollection = collectContext(h);
    active = newer;
    await collectContext(h);
    expect(setRecent).toHaveBeenLastCalledWith([newer.uri]);
    releaseOlder();
    await olderCollection;
    expect(setRecent).toHaveBeenCalledTimes(1);
    expect(setRecent).toHaveBeenLastCalledWith([newer.uri]);
  });
  it("restores recent identities from current documents after reload and drops deleted files", async () => {
    const recentUri = "file:///workspace/one/recent.ts";
    const deletedUri = "file:///workspace/one/deleted.ts";
    const secretUri = "file:///workspace/one/.env";
    const getDocument = vi.fn((uri: string) =>
      uri === recentUri ? doc("one/recent.ts", "fresh disk text") : undefined,
    );
    const setRecent = vi.fn<(uris: string[]) => void>();
    const h = host({ getRecent: () => [recentUri, deletedUri, secretUri], getDocument, setRecent });
    const result = (await collectContext(h))!;
    expect(result.related.map((file) => [file.path, file.text])).toEqual([
      ["recent.ts", "fresh disk text"],
    ]);
    expect(getDocument).not.toHaveBeenCalledWith(secretUri);
    expect(setRecent.mock.calls[0][0]).not.toContain(deletedUri);
    expect(JSON.stringify(result)).not.toContain(secretUri);
  });
  it("bounds related content and does not split a surrogate pair at its limit", async () => {
    const faker = createTestFaker("context related content budget and Unicode");
    const excerpt = faker.string.alphanumeric(7999);
    const text = `${excerpt}😀tail`;
    const result = (await collectContext(
      host({ getOpenDocuments: () => [doc("one/long.ts", text)] }),
    ))!;
    expect(result.related[0].text).toBe(excerpt);
    expect(result.related[0].start).toBe(0);
  });
  it("clamps negative budgets and coordinates", async () => {
    const active = { ...editor(), cursor: -5, selection: { start: -1, end: 100 } };
    const result = (await collectContext(host({ getActive: () => active }), {
      before: -1,
      after: -1,
      related: -1,
    }))!;
    expect(result.active).toMatchObject({ start: 0, text: "" });
    expect(result.cursor).toBe(0);
    expect(result.selection).toEqual({ start: 0, end: active.text.length });
    expect(result.related).toEqual([]);
  });
  it("excludes literal percent-encoded filenames and deduplicates URI aliases", async () => {
    const secret = {
      ...doc("one/unused", "PRIVATE CONTENT"),
      uri: "file:///workspace/one/secret%252Etxt",
    };
    const allowed = {
      ...doc("one/unused", "allowed content"),
      uri: "file:///workspace/one/literal%252Etxt",
    };
    const alias = { ...allowed, uri: "file:///workspace/one/%6Citeral%252Etxt" };
    const h = host({
      getOpenDocuments: () => [secret, allowed, alias],
      getExclusions: () => ["secret%2Etxt"],
    });
    expect(isAllowed(secret.uri, roots, ["secret%2Etxt"])).toBe(false);
    const result = (await collectContext(h))!;
    expect(result.related).toEqual([
      {
        root: 0,
        path: "literal%2Etxt",
        text: "allowed content",
        start: 0,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("PRIVATE CONTENT");
  });
  it("applies path globs to filenames containing newlines", async () => {
    const uri = "file:///workspace/one/private/a%0Ab.ts";
    expect(isAllowed(uri, roots, ["private/**"])).toBe(false);
    expect(
      JSON.stringify(
        await collectContext(
          host({
            getOpenDocuments: () => [{ ...doc("one/file.ts", "PRIVATE CONTENT"), uri }],
            getExclusions: () => ["private/**"],
          }),
        ),
      ),
    ).not.toContain("PRIVATE CONTENT");
  });
  it("serializes only diagnostic fields and truncates messages without splitting Unicode", async () => {
    const faker = createTestFaker("context diagnostic fields and Unicode truncation");
    const excerpt = faker.string.alphanumeric(999);
    const diagnostic = {
      message: `${excerpt}😀tail`,
      start: 0,
      end: 1,
      severity: DiagnosticSeverity.Warning,
      relatedInformation: [{ uri: "file:///workspace/one/.env", message: "SECRET_CONTENT" }],
    };
    const result = (await collectContext(host({ getDiagnostics: () => [diagnostic] })))!;
    expect(result.diagnostics).toEqual([
      { message: excerpt, start: 0, end: 1, severity: DiagnosticSeverity.Warning },
    ]);
    expect(JSON.stringify(result)).not.toContain("SECRET_CONTENT");
    expect(JSON.stringify(result)).not.toContain(".env");
  });
  it("handles failed recent-document lookup and removes the stale identity", async () => {
    const uri = "file:///workspace/one/deleted.ts";
    const setRecent = vi.fn<(uris: string[]) => void>();
    const result = (await collectContext(
      host({
        getRecent: () => [uri],
        setRecent,
        getDocument: () => {
          throw new Error("missing");
        },
      }),
    ))!;
    expect(result.related).toEqual([]);
    expect(setRecent.mock.calls[0][0]).not.toContain(uri);
  });
  it("ignores malformed and unsafe recent identities while preserving valid files under a trailing-slash root", async () => {
    const setRecent = vi.fn<(uris: string[]) => void>();
    const valid = doc("one/valid.ts", "valid content");
    const invalidUris = [
      "not a URI",
      "file:///workspace/one/",
      "file:///workspace/one/unsafe%5Cname.ts",
    ];
    const result = (await collectContext(
      host({
        getRoots: () => ["file:///workspace/one/"],
        getRecent: () => invalidUris,
        getOpenDocuments: () => [
          valid,
          { ...valid, uri: "file:///workspace/one/bad%ZZ.ts", text: "MALFORMED CONTENT" },
        ],
        setRecent,
      }),
    ))!;
    expect(result.related.map((file) => file.path)).toEqual(["valid.ts"]);
    expect(JSON.stringify(result)).not.toContain("MALFORMED CONTENT");
    for (const uri of invalidUris) expect(setRecent.mock.calls[0][0]).not.toContain(uri);
  });
  it("retains deferred recent identities in order, then includes fresh content on a later collection", async () => {
    const deferred = doc("one/deferred.ts", "fresh content");
    const missing = "file:///workspace/one/missing.ts";
    const other = doc("one/other.ts", "other content");
    let recent = [deferred.uri, missing, other.uri];
    let ready = false;
    const getDocument = vi.fn<NonNullable<ContextHost["getDocument"]>>((uri) => {
      if (uri === deferred.uri) return ready ? deferred : DEFERRED_DOCUMENT;
      if (uri === other.uri) return other;
      return undefined;
    });
    const h = host({
      getRecent: () => recent,
      setRecent: (uris) => {
        recent = uris;
      },
      getDocument,
    });
    const first = (await collectContext(h))!;
    expect(first.related.map((file) => file.path)).toEqual(["other.ts"]);
    expect(JSON.stringify(first)).not.toContain("fresh content");
    expect(recent).toEqual([editor().uri, deferred.uri, other.uri]);
    ready = true;
    const second = (await collectContext(h))!;
    expect(second.related.map(({ path, text }) => ({ path, text }))).toEqual([
      { path: "deferred.ts", text: "fresh content" },
      { path: "other.ts", text: "other content" },
    ]);
  });
  it("never looks up excluded or outside-workspace recent identities even when reads can defer", async () => {
    const excluded = "file:///workspace/one/.env";
    const outside = "file:///workspace/other/private.ts";
    const allowed = "file:///workspace/one/allowed.ts";
    const getDocument = vi.fn<NonNullable<ContextHost["getDocument"]>>(() => DEFERRED_DOCUMENT);
    const setRecent = vi.fn<(uris: string[]) => void>();
    const result = (await collectContext(
      host({ getRecent: () => [excluded, outside, allowed], getDocument, setRecent }),
    ))!;
    expect(getDocument).toHaveBeenCalledExactlyOnceWith(allowed);
    expect(result.related).toEqual([]);
    expect(setRecent).toHaveBeenCalledExactlyOnceWith([editor().uri, allowed]);
    expect(JSON.stringify(result)).not.toContain("private.ts");
  });
  it("bounds deferred identities and related files while prioritizing open unsaved snapshots", async () => {
    const deferred = "file:///workspace/one/deferred.ts";
    const open = Array.from({ length: 6 }, (_, i) => doc(`one/open${i}.ts`, `unsaved ${i}`));
    const remaining = Array.from({ length: 55 }, (_, i) => `file:///workspace/one/recent${i}.ts`);
    const getDocument = vi.fn<NonNullable<ContextHost["getDocument"]>>(() => DEFERRED_DOCUMENT);
    const setRecent = vi.fn<(uris: string[]) => void>();
    const result = (await collectContext(
      host({
        getRecent: () => [deferred, ...open.map((file) => file.uri), ...remaining],
        getOpenDocuments: () => open,
        getDocument,
        setRecent,
      }),
      { related: 99 },
    ))!;
    expect(result.related.map(({ path, text }) => ({ path, text }))).toEqual(
      open.slice(0, 5).map(({ uri, text }) => ({ path: uri.split("/").pop(), text })),
    );
    expect(getDocument).toHaveBeenCalledExactlyOnceWith(deferred);
    expect(setRecent).toHaveBeenCalledExactlyOnceWith([
      editor().uri,
      deferred,
      ...open.map((file) => file.uri),
      ...remaining.slice(0, 42),
    ]);
  });
});

describe("asynchronous Git policy", () => {
  it.each(["roots", "exclusions"] as const)(
    "discards a request when %s mutate during its active Git check",
    async (changed) => {
      const currentRoots = [...roots];
      const exclusions: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const getDocument = vi.fn(() => doc("one/recent.ts", "closed content"));
      const h = host({
        getRoots: () => currentRoots,
        getExclusions: () => exclusions,
        getRecent: () => ["file:///workspace/one/recent.ts"],
        getDocument,
        getGitContextState: async () => {
          await gate;
          return "existing";
        },
      });
      const pending = collectContext(h);
      if (changed === "roots") currentRoots.splice(0, currentRoots.length, "file:///elsewhere");
      else exclusions.push("main.ts");
      release();
      expect(await pending).toBeUndefined();
      expect(getDocument).not.toHaveBeenCalled();
      expect(h.setRecent).not.toHaveBeenCalled();
    },
  );
  it("discards a superseded collection after its in-flight batch without starting more Git checks or reading files", async () => {
    const recent = Array.from({ length: 20 }, (_, i) => `file:///workspace/one/${i}.ts`);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const batchStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const getDocument = vi.fn(() => doc("one/0.ts", "stale closed content"));
    let active: EditorSnapshot | undefined = editor();
    const getGitContextState = vi.fn<NonNullable<ContextHost["getGitContextState"]>>(
      async (uri) => {
        if (uri !== editor().uri) {
          started();
          await gate;
        }
        return "existing";
      },
    );
    const h = host({
      getActive: () => active,
      getRecent: () => recent,
      getDocument,
      getGitContextState,
    });
    const older = collectContext(h);
    await batchStarted;
    active = undefined;
    expect(await collectContext(h)).toBeUndefined();
    release();
    expect(await older).toBeUndefined();
    expect(getGitContextState).toHaveBeenCalledTimes(9);
    expect(getDocument).not.toHaveBeenCalled();
    expect(h.setRecent).not.toHaveBeenCalled();
  });

  it("discards a request when exclusions change during a related Git batch", async () => {
    const exclusions: string[] = [];
    const recent = Array.from({ length: 12 }, (_, i) => `file:///workspace/one/${i}.ts`);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const batchStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const getGitContextState = vi.fn<NonNullable<ContextHost["getGitContextState"]>>(
      async (uri) => {
        if (uri !== editor().uri) {
          started();
          await gate;
        }
        return "existing";
      },
    );
    const getDocument = vi.fn(() => doc("one/0.ts", "closed content"));
    const h = host({
      getExclusions: () => exclusions,
      getRecent: () => recent,
      getGitContextState,
      getDocument,
    });
    const pending = collectContext(h);
    await batchStarted;
    exclusions.push("0.ts");
    release();
    expect(await pending).toBeUndefined();
    expect(getGitContextState).toHaveBeenCalledTimes(9);
    expect(getDocument).not.toHaveBeenCalled();
    expect(h.setRecent).not.toHaveBeenCalled();
  });
  it.each(["document", "diagnostics", "recent"] as const)(
    "discards output if the %s callback changes exclusions",
    async (callback) => {
      const exclusions: string[] = [];
      const related = doc("one/related.ts", "closed content");
      const change = () => {
        exclusions.push("related.ts");
      };
      const setRecent = vi.fn(() => {
        if (callback === "recent") change();
      });
      const h = host({
        getExclusions: () => exclusions,
        getRecent: () => [related.uri],
        getDocument: () => {
          if (callback === "document") change();
          return related;
        },
        getDiagnostics: () => {
          if (callback === "diagnostics") change();
          return [];
        },
        setRecent,
      });
      expect(await collectContext(h)).toBeUndefined();
      if (callback !== "recent") expect(setRecent).not.toHaveBeenCalled();
      else expect(setRecent).toHaveBeenCalledOnce();
    },
  );

  it("stops launching Git checks in a batch when a host callback changes exclusions", async () => {
    const exclusions: string[] = [];
    const candidates = ["file:///workspace/one/first.ts", "file:///workspace/one/second.ts"];
    const getGitContextState = vi.fn<NonNullable<ContextHost["getGitContextState"]>>(
      async (uri) => {
        if (uri === candidates[0]) exclusions.push("*.ts");
        return "existing";
      },
    );
    const getDocument = vi.fn();
    const h = host({
      getExclusions: () => exclusions,
      getRecent: () => candidates,
      getGitContextState,
      getDocument,
    });
    expect(await collectContext(h)).toBeUndefined();
    expect(getGitContextState.mock.calls.map(([uri]) => uri)).toEqual([
      editor().uri,
      candidates[0],
    ]);
    expect(getDocument).not.toHaveBeenCalled();
    expect(h.setRecent).not.toHaveBeenCalled();
  });
  it("discards a request when recent identities change policy without any related candidates", async () => {
    const exclusions: string[] = [];
    const getDiagnostics = vi.fn(() => []);
    const h = host({
      getExclusions: () => exclusions,
      getRecent: () => {
        exclusions.push("main.ts");
        return [];
      },
      getDiagnostics,
    });
    expect(await collectContext(h)).toBeUndefined();
    expect(getDiagnostics).not.toHaveBeenCalled();
    expect(h.setRecent).not.toHaveBeenCalled();
  });
  it("stops reading related files when an earlier read changes policy", async () => {
    const exclusions: string[] = [];
    const first = doc("one/first.ts", "first content");
    const second = doc("one/second.ts", "second content");
    const getDocument = vi.fn((uri: string) => {
      if (uri === first.uri) {
        exclusions.push("first.ts");
        return first;
      }
      return second;
    });
    const h = host({
      getExclusions: () => exclusions,
      getRecent: () => [first.uri, second.uri],
      getDocument,
    });
    expect(await collectContext(h)).toBeUndefined();
    expect(getDocument).toHaveBeenCalledExactlyOnceWith(first.uri);
    expect(h.setRecent).not.toHaveBeenCalled();
  });
  it("bounds Git work when all related candidates are ignored or checks throw", async () => {
    const candidates = Array.from({ length: 90 }, (_, i) => `file:///workspace/one/${i}.ts`);
    let inFlight = 0;
    let peak = 0;
    const getGitContextState = vi.fn<NonNullable<ContextHost["getGitContextState"]>>(
      async (uri) => {
        if (uri === editor().uri) return "existing";
        inFlight++;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        inFlight--;
        if (uri.endsWith("1.ts")) throw new Error("Git unavailable");
        return "ignored";
      },
    );
    const getDocument = vi.fn();
    const h = host({ getRecent: () => candidates, getDocument, getGitContextState });
    const result = await collectContext(h);
    expect(result?.related).toEqual([]);
    expect(getGitContextState).toHaveBeenCalledTimes(50);
    expect(getGitContextState.mock.calls.slice(1).map(([uri]) => uri)).toEqual(
      candidates.slice(0, 49),
    );
    expect(peak).toBeLessThanOrEqual(8);
    expect(getDocument).not.toHaveBeenCalled();
    expect(h.setRecent).toHaveBeenCalledExactlyOnceWith([editor().uri]);
  });
  it("fails closed when the active Git check throws", async () => {
    const h = host({
      getGitContextState: async () => {
        throw new Error("Git failed");
      },
    });
    expect(await collectContext(h)).toBeUndefined();
    expect(h.setRecent).not.toHaveBeenCalled();
  });
});

describe("Git context policy", () => {
  it("applies ignore rules and distinguishes new sensitive files from committed files", async () => {
    const directory = mkdtempSync(join(tmpdir(), "context-git-"));
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
    );
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: directory, env, stdio: "pipe" });
    const write = (name: string, content = name) => {
      const path = join(directory, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    };
    const uri = (name: string) => pathToFileURL(join(directory, name)).href;
    try {
      git("init", "-q");
      git("config", "user.name", "Context Test");
      git("config", "user.email", "context@example.invalid");
      write(".gitignore", "ignored.txt\nnested/*.txt\n!nested/allowed.txt\n:ignored.txt\n");
      write("ignored.txt", "ignored tracked content");
      write(".env", "committed sensitive content");
      write(".env.removed", "previously committed content");
      git("add", ".gitignore", ".env", ".env.removed");
      git("add", "-f", "ignored.txt");
      git(
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "-qm",
        "fixture",
      );
      git("rm", "-q", ".env.removed");
      write(".env.removed", "recreated sensitive content");
      if (process.platform !== "win32") write(":ignored.txt", "ignored colon content");
      write("secrets.yml", "untracked sensitive content");
      write("server.key", "staged sensitive content");
      git("add", "server.key");
      write("normal.ts", "normal content");
      write("nested/ignored.txt", "nested ignored content");
      write("nested/allowed.txt", "negated content");

      const makeHost = (name: string, overrides: Partial<ContextHost> = {}): ContextHost => {
        const active = { uri: uri(name), text: name, cursor: 0, selection: { start: 0, end: 0 } };
        const h = host({
          getActive: () => active,
          getRoots: () => [pathToFileURL(directory).href],
          ...overrides,
        });
        delete h.getGitContextState;
        return h;
      };
      for (const name of [
        "ignored.txt",
        "nested/ignored.txt",
        "secrets.yml",
        "server.key",
        ".env.removed",
      ]) {
        expect(await collectContext(makeHost(name)), name).toBeUndefined();
      }
      if (process.platform !== "win32") {
        expect(await collectContext(makeHost(":ignored.txt"))).toBeUndefined();
      }
      for (const name of [".env", "normal.ts", "nested/allowed.txt"]) {
        expect((await collectContext(makeHost(name)))?.active.path, name).toBe(name);
      }
      expect(
        await collectContext(makeHost(".env", { getExclusions: () => [".env"] })),
      ).toBeUndefined();
      const getDocument = vi.fn(() => ({
        uri: uri("ignored.txt"),
        text: "ignored tracked content",
      }));
      const result = await collectContext(
        makeHost("normal.ts", { getRecent: () => [uri("ignored.txt")], getDocument }),
      );
      expect(result?.related).toEqual([]);
      expect(getDocument).not.toHaveBeenCalled();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
