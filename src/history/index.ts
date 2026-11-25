export type HistoryKind =
  | "insertion"
  | "replacement"
  | "deletion"
  | "selection"
  | "undo"
  | "redo"
  | "assistant";
export interface HistoryRecord {
  readonly fileId: string;
  readonly beforeText: string;
  readonly afterText: string;
  readonly kind: HistoryKind;
  readonly changes: readonly RecordedChange[];
}
interface RetainedHistoryRecord extends HistoryRecord {
  kind: HistoryKind;
}
export interface RecordedChange {
  readonly offset: number;
  readonly removedText: string;
  readonly insertedText: string;
}
export interface HistoryChange {
  readonly offset: number;
  readonly length: number;
  readonly text: string;
}
declare const receiptBrand: unique symbol;
export interface HistoryReceipt {
  readonly [receiptBrand]: true;
}

export interface HistoryEvent {
  readonly fileId: string;
  /** Pass changes in VS Code event order. At the same old offset, edits appear in reverse order in the resulting text. */
  readonly changes: readonly HistoryChange[];
  readonly afterText: string;
  readonly origin?: "undo" | "redo" | "assistant";
  readonly selection?: boolean;
  readonly provisional?: boolean;
  readonly timestamp?: number;
}
export interface HistoryOptions {
  readonly maxRecords?: number;
  readonly maxCharacters?: number;
}

/** Tracks observed document snapshots; offsets use JavaScript's UTF-16 units. */
export class HistoryTracker {
  private readonly documents = new Map<string, string>();
  private records: RetainedHistoryRecord[] = [];
  // Only retained records own snapshots. A receipt held by a caller cannot keep one alive.
  private readonly receipts = new WeakMap<
    RetainedHistoryRecord,
    { receipt: HistoryReceipt; lifecycle: object }
  >();
  private readonly lifecycles = new Map<string, object>();
  private lastInsertion:
    | {
        fileId: string;
        end: number;
        timestamp: number;
        record: HistoryRecord;
        change: RecordedChange;
      }
    | undefined;
  private readonly maxRecords: number;
  private readonly maxCharacters: number;

  constructor(options: HistoryOptions = {}) {
    this.maxRecords = Number.isFinite(options.maxRecords)
      ? Math.max(0, Math.floor(options.maxRecords!))
      : 15;
    this.maxCharacters = Number.isFinite(options.maxCharacters)
      ? Math.max(0, Math.floor(options.maxCharacters!))
      : 12000;
  }

  open(fileId: string, text: string): void {
    const latest = this.records.findLast((record) => record.fileId === fileId);
    if (latest && latest.afterText !== text) this.clearFile(fileId);
    if (!this.lifecycles.has(fileId)) this.lifecycles.set(fileId, {});
    this.documents.set(fileId, text);
    this.lastInsertion = undefined;
  }
  close(fileId: string): void {
    this.documents.delete(fileId);
    this.lifecycles.delete(fileId);
    this.lastInsertion = undefined;
  }
  purge(fileId: string): void {
    this.documents.delete(fileId);
    this.lifecycles.delete(fileId);
    this.clearFile(fileId);
  }
  getRecords(): readonly HistoryRecord[] {
    return this.records.map((record) => ({
      ...record,
      changes: record.changes.map((change) => ({ ...change })),
    }));
  }
  switchActiveFile(): void {
    this.lastInsertion = undefined;
  }

  private clearFile(fileId: string): void {
    this.records = this.records.filter((record) => record.fileId !== fileId);
    if (this.lastInsertion?.fileId === fileId) this.lastInsertion = undefined;
  }

  classifyAssistant(receipt: HistoryReceipt): boolean {
    const record = this.records.find((record) => {
      const entry = this.receipts.get(record);
      return (
        entry && entry.receipt === receipt && entry.lifecycle === this.lifecycles.get(record.fileId)
      );
    });
    if (!record) return false;
    record.kind = "assistant";
    return true;
  }

  record(event: HistoryEvent): HistoryReceipt | undefined {
    const before = this.documents.get(event.fileId);
    this.documents.set(event.fileId, event.afterText);
    if (!this.lifecycles.has(event.fileId)) this.lifecycles.set(event.fileId, {});
    if (before === undefined) {
      this.clearFile(event.fileId);
      return;
    }
    if (this.maxRecords === 0 || this.maxCharacters === 0) {
      this.lastInsertion = undefined;
      return;
    }
    const changes = event.changes
      .map((change, index) => ({ change, index }))
      .sort((a, b) => a.change.offset - b.change.offset || b.index - a.index)
      .map(({ change }) => change);
    let cursor = 0;
    let computed = "";
    for (const change of changes) {
      if (
        !Number.isSafeInteger(change.offset) ||
        !Number.isSafeInteger(change.length) ||
        change.offset < cursor ||
        change.length < 0 ||
        change.offset + change.length > before.length
      ) {
        this.clearFile(event.fileId);
        return;
      }
      computed += before.slice(cursor, change.offset) + change.text;
      cursor = change.offset + change.length;
    }
    computed += before.slice(cursor);
    if (computed !== event.afterText) {
      this.clearFile(event.fileId);
      return;
    }
    if (before === event.afterText) {
      this.lastInsertion = undefined;
      return;
    }
    const hasRemoved = changes.some((change) => change.length > 0);
    const hasAdded = changes.some((change) => change.text.length > 0);
    const kind: HistoryKind =
      event.origin ??
      (event.selection
        ? "selection"
        : hasRemoved
          ? hasAdded
            ? "replacement"
            : "deletion"
          : "insertion");
    const change = changes[0];
    const details = changes.map((item) => ({
      offset: item.offset,
      removedText: before.slice(item.offset, item.offset + item.length),
      insertedText: item.text,
    }));
    // An oversized event cannot be represented within the budget. Preserve other files.
    if (
      details.reduce(
        (total, item) => total + item.removedText.length + item.insertedText.length,
        0,
      ) > this.maxCharacters
    ) {
      this.clearFile(event.fileId);
      return;
    }
    const last = this.lastInsertion;
    let record: RetainedHistoryRecord;
    if (
      !event.provisional &&
      kind === "insertion" &&
      changes.length === 1 &&
      change &&
      last &&
      event.timestamp !== undefined &&
      last.fileId === event.fileId &&
      last.end === change.offset &&
      event.timestamp >= last.timestamp &&
      event.timestamp - last.timestamp <= 1000 &&
      last.record.afterText === before &&
      last.change.insertedText.length + change.text.length <= this.maxCharacters
    ) {
      record = {
        ...last.record,
        afterText: event.afterText,
        changes: [{ ...last.change, insertedText: last.change.insertedText + change.text }],
      };
      this.records[this.records.length - 1] = record;
    } else {
      record = {
        fileId: event.fileId,
        beforeText: before,
        afterText: event.afterText,
        kind,
        changes: details,
      };
      this.records.push(record);
    }
    const recordedChange = record.changes[0];
    this.lastInsertion =
      !event.provisional &&
      kind === "insertion" &&
      changes.length === 1 &&
      change &&
      recordedChange &&
      event.timestamp !== undefined
        ? {
            fileId: event.fileId,
            end: change.offset + change.text.length,
            timestamp: event.timestamp,
            record,
            change: recordedChange,
          }
        : undefined;
    while (
      this.records.length > this.maxRecords ||
      this.records.reduce(
        (sum, record) =>
          sum +
          record.changes.reduce(
            (total, item) => total + item.removedText.length + item.insertedText.length,
            0,
          ),
        0,
      ) > this.maxCharacters
    )
      this.records.shift();
    const receipt = {} as HistoryReceipt;
    if (event.provisional === true && kind !== "undo" && kind !== "redo") {
      this.receipts.set(record, { receipt, lifecycle: this.lifecycles.get(event.fileId)! });
    }
    return receipt;
  }
}
