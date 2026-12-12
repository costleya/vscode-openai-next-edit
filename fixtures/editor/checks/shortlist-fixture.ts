import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { collectShortlistCandidates } from "../../../src/completion/shortlist.js";
import { lookupIntelliSense } from "../../../src/platform/intellisense.js";
import javascript from "../shortlist/javascript.json";
import { until } from "../until.js";
import typescript from "../shortlist/typescript.json";
import type { FixtureSetup } from "./fixture-setup.js";

export async function runIntelliSenseShortlist({ workspace, observations }: FixtureSetup) {
  const fixtures = [typescript, javascript].flatMap(({ languageId, cases }) =>
    cases.map((fixture) => ({ ...fixture, languageId })),
  );
  for (const fixture of fixtures) {
    const uri = vscode.Uri.file(path.join(workspace, fixture.file));
    fs.writeFileSync(uri.fsPath, fixture.prefix);
    const document = await vscode.workspace.openTextDocument(uri);
    assert.equal(document.languageId, fixture.languageId);
    const position = document.positionAt(fixture.prefix.length);
    const label = (item: vscode.CompletionItem) =>
      typeof item.label === "string" ? item.label : item.label.label;
    let nativeItems: vscode.CompletionItem[] = [];
    let nativeLookupMs = 0;
    await until(async () => {
      const started = performance.now();
      const list = await vscode.commands.executeCommand<vscode.CompletionList>(
        "vscode.executeCompletionItemProvider",
        uri,
        position,
        undefined,
        24,
      );
      nativeLookupMs = performance.now() - started;
      nativeItems = list?.items ?? [];
      return nativeItems.some((item) => label(item) === fixture.expected.text);
    }, `built-in completion for ${fixture.file}`);
    const nativeIndex = nativeItems.findIndex((item) => label(item) === fixture.expected.text);
    const nativeItem = nativeItems[nativeIndex];
    assert.ok(nativeItem);
    const range = (value: vscode.Range) => ({
      start: [value.start.line, value.start.character],
      end: [value.end.line, value.end.character],
    });
    const word = document.getWordRangeAtPosition(position);
    const explicitRange = nativeItem.range;
    const shape = {
      insertText: nativeItem.insertText,
      kind: nativeItem.kind,
      tags: nativeItem.tags,
      command: nativeItem.command?.command,
      range:
        explicitRange &&
        ("inserting" in explicitRange
          ? { inserting: range(explicitRange.inserting), replacing: range(explicitRange.replacing) }
          : range(explicitRange)),
      legacyTextEdit: nativeItem.textEdit !== undefined,
      additionalTextEdits: nativeItem.additionalTextEdits?.length ?? 0,
      position: [position.line, position.character],
      wordRange: word && range(word),
      nativeIndex,
      nativeLookupMs,
      normalizedCandidates: collectShortlistCandidates(
        nativeItems,
        document.lineAt(position).text,
        position,
        word,
      ),
    };
    const started = performance.now();
    const candidates = await lookupIntelliSense(
      vscode.commands,
      document,
      fixture.prefix.length,
      new AbortController().signal,
    );
    assert.deepEqual(
      candidates.find(({ text }) => text === fixture.expected.text),
      fixture.expected,
      `Built-in ${fixture.languageId} member completion must remain eligible: ${JSON.stringify({
        ...shape,
        adapterLookupMs: performance.now() - started,
      })}`,
    );
    observations.push(
      `built-in ${fixture.languageId} member shortlisted at typed fragment: ${JSON.stringify(shape)}`,
    );
  }
}
