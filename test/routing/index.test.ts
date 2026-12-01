import { describe, expect, it } from "vite-plus/test";
import { HistoryTracker, type HistoryEvent } from "../../src/history";
import { chooseIntent } from "../../src/routing";

const fileId = "file:///example.ts";

function editor(initial: string) {
  const history = new HistoryTracker();
  let text = initial;
  history.open(fileId, text);
  return {
    edit(
      offset: number,
      length: number,
      inserted: string,
      options: Pick<HistoryEvent, "origin" | "timestamp"> = {},
    ) {
      text = text.slice(0, offset) + inserted + text.slice(offset + length);
      history.record({
        fileId,
        changes: [{ offset, length, text: inserted }],
        afterText: text,
        ...options,
      });
    },
    intent(anchor: number, active = anchor) {
      return chooseIntent({
        fileId,
        text,
        selection: { anchor, active },
        history: history.getRecords(),
      });
    },
    get text() {
      return text;
    },
    get records() {
      return history.getRecords();
    },
  };
}

describe("intent routing", () => {
  it.each(["", "const value = ", "function build() {\n  return "])(
    "continues a fresh prefix %j",
    (prefix) => {
      const doc = editor(prefix);
      expect(doc.intent(prefix.length)).toBe("continuation");
    },
  );

  it.each([
    ["function a() {}\n\nfunction b() {}", "function a() {}\n"],
    ["function a() {}\r\n  \r\nfunction b() {}", "function a() {}\r\n  "],
    ["function a() {}\n", "function a() {}\n"],
    ["const a = 1;\n", "const a = 1;\n"],
  ])("continues on a blank code line", (text, prefix) => {
    const doc = editor(text);
    expect(doc.intent(prefix.length)).toBe("continuation");
  });

  it.each([undefined, "undo"] as const)("continues in an empty body after %s", (origin) => {
    const before = "function f() {\n  return 1;\n}";
    const doc = editor(before);
    const offset = before.indexOf("return 1;");
    doc.edit(offset, "return 1;".length, "", origin === undefined ? {} : { origin });
    expect(doc.intent(offset)).toBe("continuation");
  });

  it("routes a declaration rename to dependent edits, including after navigation to a use", () => {
    const before = "function oldName() {}\noldName();";
    const doc = editor(before);
    const offset = before.indexOf("oldName");
    doc.edit(offset, "oldName".length, "newName");
    expect(doc.intent(offset + "newName".length)).toBe("next-edit");
    expect(doc.intent(doc.text.lastIndexOf("oldName"))).toBe("next-edit");
  });

  it("routes a signature change to dependent edits", () => {
    const before = "function greet(name: string) { return name; }\ngreet('A');";
    const doc = editor(before);
    const offset = before.indexOf("name");
    doc.edit(offset, 4, "person");
    expect(doc.intent(offset + 6)).toBe("next-edit");
  });

  it.each([
    ["const count = 1;\nprint(count);", "1", "2"],
    ["const count = 10;\nprint(count);", "0", ""],
  ])("routes meaningful expression edits to next-edit", (before, removed, inserted) => {
    const doc = editor(before);
    const offset = before.indexOf(removed);
    doc.edit(offset, removed.length, inserted);
    expect(doc.intent(offset + inserted.length)).toBe("next-edit");
  });

  it("routes selected text to next-edit even on a blank line", () => {
    const doc = editor("  \n");
    expect(doc.intent(0, 2)).toBe("next-edit");
  });

  it("continues when declaration and body typing coalesce into one history record", () => {
    const doc = editor("");
    doc.edit(0, 0, "function build() {\n  ", { timestamp: 100 });
    doc.edit(doc.text.length, 0, "return ", { timestamp: 200 });
    expect(doc.records).toHaveLength(1);
    expect(doc.intent(doc.text.length)).toBe("continuation");
  });

  it("continues after inserting a fresh expression prefix", () => {
    const doc = editor("const value = ");
    doc.edit(doc.text.length, 0, "Math.");
    expect(doc.intent(doc.text.length)).toBe("continuation");
  });

  it.each([
    ["const stream = process", "process"],
    ["const stream = process;", "process"],
    ["consume(process)", "process"],
    ["const streams = [process];", "process"],
    ["const stream = 処理;", "処理"],
    ["const stream = $  ", "$"],
  ])("continues after typing a member dot in %j", (before, receiver) => {
    const doc = editor(before);
    const offset = before.indexOf(receiver) + receiver.length;
    doc.edit(offset, 0, ".");
    expect(doc.intent(offset + 1)).toBe("continuation");
  });

  it("routes an insertion within an existing declaration to dependent edits", () => {
    const doc = editor("function load() {}\nload();");
    const offset = doc.text.indexOf("load") + 4;
    doc.edit(offset, 0, "Async");
    expect(doc.intent(offset + 5)).toBe("next-edit");
  });

  it.each([
    ["  process.st", "  process.st", 0, "d", "continuation"],
    ["  process.st;", "  process.st", 0, "d", "continuation"],
    ["  process.stdout.write", "  process.std", "out.write".length, "", "continuation"],
    ["  process.stout", "  process.st", 0, "d", "next-edit"],
    ["  process.stdout.write", "  process.stdout", ".write".length, "", "next-edit"],
    ["  process.stale", "  process.st", "ale".length, "d", "next-edit"],
  ])("routes a member-name edit in %j at the end of %j", (before, prefix, length, text, route) => {
    const doc = editor(before);
    doc.edit(prefix.length, length, text);
    expect(doc.intent(prefix.length + text.length)).toBe(route);
  });

  it("keeps a member-name edit made with a second document change on the next-edit route", () => {
    const history = new HistoryTracker();
    const text = "process.std\nvalue()";
    history.open(fileId, "process.st\nvalue");
    history.record({
      fileId,
      afterText: text,
      changes: [
        { offset: "process.st".length, length: 0, text: "d" },
        { offset: "process.st\nvalue".length, length: 0, text: "()" },
      ],
    });
    const cursor = "process.std".length;
    expect(
      chooseIntent({
        fileId,
        text,
        selection: { anchor: cursor, active: cursor },
        history: history.getRecords(),
      }),
    ).toBe("next-edit");
  });

  it("continues inside an inline empty body after deletion", () => {
    const doc = editor("function f() {return 1;}");
    const offset = doc.text.indexOf("return 1;");
    doc.edit(offset, "return 1;".length, "");
    expect(doc.intent(offset)).toBe("continuation");
  });

  it("ignores another file's edit history for a fresh prefix", () => {
    const history = new HistoryTracker();
    history.open("other.ts", "const old = 1;");
    history.record({
      fileId: "other.ts",
      changes: [{ offset: 6, length: 3, text: "updated" }],
      afterText: "const updated = 1;",
    });
    const text = "const result = ";
    expect(
      chooseIntent({
        fileId,
        text,
        selection: { anchor: text.length, active: text.length },
        history: history.getRecords(),
      }),
    ).toBe("continuation");
  });

  it("does not apply stale history to a different document snapshot", () => {
    const doc = editor("const old = 1;");
    doc.edit(6, 3, "updated");
    const text = "const result = ";
    expect(
      chooseIntent({
        fileId,
        text,
        selection: { anchor: text.length, active: text.length },
        history: doc.records,
      }),
    ).toBe("continuation");
  });

  it("routes a multiline parameter insertion in an existing signature to next-edit", () => {
    const doc = editor("function greet() { return 1; }\ngreet();");
    const offset = doc.text.indexOf("(") + 1;
    doc.edit(offset, 0, "\n  name: string\n");
    expect(doc.intent(offset + "\n  name: string\n".length)).toBe("next-edit");
  });

  it("continues typing after an existing opening body brace", () => {
    const doc = editor("function greet() {}");
    const offset = doc.text.indexOf("{") + 1;
    doc.edit(offset, 0, "\n  return ");
    expect(doc.intent(offset + "\n  return ".length)).toBe("continuation");
  });

  it("routes a parameter inserted into an existing signature to next-edit", () => {
    const doc = editor("function greet() {}\ngreet();");
    const offset = doc.text.indexOf("(") + 1;
    doc.edit(offset, 0, "name: string");
    expect(doc.intent(offset + "name: string".length)).toBe("next-edit");
  });

  it("routes a sign inserted into an existing initializer to next-edit", () => {
    const doc = editor("const count = 1;\nprint(count);");
    const offset = doc.text.indexOf("1");
    doc.edit(offset, 0, "-");
    expect(doc.intent(offset + 1)).toBe("next-edit");
  });

  it("routes a parameter added to an existing class method to next-edit", () => {
    const doc = editor("class Task { run() {} }\nnew Task().run();");
    const offset = doc.text.indexOf("run(") + "run(".length;
    doc.edit(offset, 0, "option: string");
    expect(doc.intent(offset + "option: string".length)).toBe("next-edit");
  });

  it.each([
    ["const value = 1;\nprint(value);", "const value = 1;"],
    ["function f() {\n  const value = 1;\n  return value;\n}", "  const value = 1;"],
  ])("routes deleting a declaration with a remaining use to next-edit", (before, declaration) => {
    const doc = editor(before);
    const offset = before.indexOf(declaration);
    doc.edit(offset, declaration.length, "");
    expect(doc.intent(offset)).toBe("next-edit");
  });

  it.each(["function done() {}", "const previous = 1;"])(
    "continues a fresh declaration after coalesced CRLF typing following %s",
    (completed) => {
      const doc = editor("");
      doc.edit(0, 0, completed + "\r\n", { timestamp: 100 });
      doc.edit(doc.text.length, 0, "const next = ", { timestamp: 200 });
      expect(doc.records).toHaveLength(1);
      expect(doc.intent(doc.text.length)).toBe("continuation");
    },
  );

  it("routes an identifier extension at an existing use to next-edit", () => {
    const doc = editor("consume(oldName);\nlog(oldName);");
    const offset = doc.text.indexOf("oldName") + "oldName".length;
    doc.edit(offset, 0, "Suffix");
    expect(doc.intent(offset + "Suffix".length)).toBe("next-edit");
  });

  it("continues an expression when adding a call argument", () => {
    const doc = editor("const result = Math.max(0);");
    const offset = doc.text.indexOf(")");
    doc.edit(offset, 0, ", 1");
    expect(doc.intent(offset + 3)).toBe("continuation");
  });

  it("continues on an unrelated blank line after a declaration rename", () => {
    const doc = editor("function oldName() {}\n\noldName();");
    const offset = doc.text.indexOf("oldName");
    doc.edit(offset, "oldName".length, "newName");
    expect(doc.intent(doc.text.indexOf("\n") + 1)).toBe("continuation");
  });

  it("continues at the start of an initial blank line", () => {
    const doc = editor("\nconst value = 1;");
    expect(doc.intent(0)).toBe("continuation");
  });

  it("routes a completed non-prefix without history to next-edit", () => {
    const doc = editor("const value = 1;");
    expect(doc.intent(doc.text.length)).toBe("next-edit");
  });

  it("routes a navigated use after extending a declaration to next-edit", () => {
    const doc = editor("function load() {}\nload();");
    const offset = doc.text.indexOf("load") + 4;
    doc.edit(offset, 0, "Async");
    expect(doc.intent(doc.text.lastIndexOf("load"))).toBe("next-edit");
  });

  it("continues a new declaration after a semicolon-free statement and CRLF", () => {
    const doc = editor("const previous = 1");
    doc.edit(doc.text.length, 0, "\r\n", { timestamp: 100 });
    doc.edit(doc.text.length, 0, "const next = ", { timestamp: 200 });
    expect(doc.records).toHaveLength(1);
    expect(doc.intent(doc.text.length)).toBe("continuation");
  });

  it("routes a parameter added to an async class method to next-edit", () => {
    const doc = editor("class Task {\n  async run() {}\n}\nnew Task().run();");
    const offset = doc.text.indexOf("run(") + "run(".length;
    doc.edit(offset, 0, "option: string");
    expect(doc.intent(offset + "option: string".length)).toBe("next-edit");
  });
});
