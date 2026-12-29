import type { Item } from "../../fleet-data/parts-wire";
import { TEXT_LIMITS, wholeCount } from "./form-data";
import type { ConfirmAnswer, InvoiceError, ReceiptAnswer } from "./invoice-api";
import type {
  InvoiceLine,
  InvoiceReview,
  InvoiceSelection,
  ItemChoice,
  LineIndex,
  Order,
  ReceiptSelection,
} from "./invoice-wire";

type Decision = ItemChoice | { readonly kind: "undecided" } | { readonly kind: "skip" };
export interface ReviewDraft {
  readonly line: InvoiceLine;
  readonly decision: Decision;
  readonly count: string;
}

export interface SelectedLine {
  readonly index: LineIndex;
  readonly name: string;
  readonly ordered: number;
  readonly item: ItemChoice;
}

export interface Draft {
  readonly review: InvoiceReview;
  readonly lines: readonly ReviewDraft[];
}

export interface Arrivals {
  readonly kind: "arrivals";
  readonly draft: Draft;
  readonly lines: readonly SelectedLine[];
  readonly mode: ArrivalMode | undefined;
  readonly counts: ArrivalCounts;
}

export interface Receipt {
  readonly kind: "receipt";
  readonly order: Order;
  readonly counts: ArrivalCounts;
}

export type Attempt =
  | { readonly kind: "purchase"; readonly from: Arrivals; readonly selection: InvoiceSelection }
  | { readonly kind: "receipt"; readonly from: Receipt; readonly selection: ReceiptSelection };

export interface ReviewEditor {
  readonly index: LineIndex;
  readonly kind: "item" | "count";
}

export type IntakeStatus =
  { readonly kind: "choose" | "reading" } | { readonly kind: "read_error"; readonly error: InvoiceError };
export type OrderNotice = "saved" | "stale";
export type InvoiceScreen =
  | { readonly kind: "closed" }
  | { readonly kind: "added" }
  | IntakeStatus
  | { readonly kind: "review"; readonly draft: Draft; readonly editor?: ReviewEditor | undefined }
  | Arrivals
  | Receipt
  | { readonly kind: "orders"; readonly notice?: OrderNotice }
  | { readonly kind: "saving"; readonly attempt: Attempt }
  | { readonly kind: "save_error"; readonly attempt: Attempt; readonly error: InvoiceError };

export type SaveDestination = Extract<InvoiceScreen, { kind: "added" | "review" | "orders" | "save_error" }>;

export function afterPurchase(
  attempt: Extract<Attempt, { kind: "purchase" }>,
  result: ConfirmAnswer | undefined,
): SaveDestination {
  if (result?.status === "saved") return { kind: "added" };
  if (result?.status === "repeat") {
    const { draft } = attempt.from;
    return { kind: "review", draft: { ...draft, review: { ...draft.review, repeat: result.repeat } } };
  }
  return { kind: "save_error", attempt, error: result?.status ?? "save_failed" };
}

export function afterReceipt(
  attempt: Extract<Attempt, { kind: "receipt" }>,
  result: ReceiptAnswer | undefined,
): SaveDestination {
  if (result?.status === "saved" || result?.status === "stale") return { kind: "orders", notice: result.status };
  return { kind: "save_error", attempt, error: result?.status ?? "save_failed" };
}

export function prepareReview(review: InvoiceReview, items: readonly Item[]): readonly ReviewDraft[] {
  const ids = new Set(items.map(({ id }) => id));
  return review.lines.flatMap((line): ReviewDraft[] => {
    if (line.kind === "excluded") return [];
    const id = line.suggested_item;
    return [
      {
        line,
        decision: id !== null && ids.has(id) ? { kind: "existing", id } : { kind: "undecided" },
        count: line.check_pack_count ? "" : String(line.quantity),
      },
    ];
  });
}

export function itemName(decision: Decision, original: string, items: readonly Item[]) {
  if (decision.kind === "new") return decision.name.trim() || original;
  if (decision.kind === "existing") return items.find(({ id }) => id === decision.id)?.name ?? original;
  return original;
}

export function selectedLine({ line, decision, count }: ReviewDraft, items: readonly Item[]): SelectedLine | undefined {
  const ordered = wholeCount(count);
  if (!ordered || decision.kind === "undecided" || decision.kind === "skip") return undefined;
  if (decision.kind === "new") {
    const name = decision.name.trim();
    if (!name || name.length > TEXT_LIMITS.name) return undefined;
    return { index: line.index, name, ordered, item: { kind: "new", name } };
  }
  const item = items.find(({ id }) => id === decision.id);
  return item ? { index: line.index, name: item.name, ordered, item: decision } : undefined;
}

export function summarizeReview(lines: readonly ReviewDraft[], items: readonly Item[]) {
  const selected: SelectedLine[] = [];
  const unresolved: LineIndex[] = [];
  for (const draft of lines) {
    if (draft.decision.kind === "skip") continue;
    const selection = selectedLine(draft, items);
    if (selection) selected.push(selection);
    else unresolved.push(draft.line.index);
  }
  return { selected, unresolved, ready: selected.length > 0 && unresolved.length === 0 };
}

export type ArrivalMode = "all" | "some" | "none";
export type ArrivalCounts = ReadonlyMap<LineIndex, string>;
export interface ArrivalLine {
  readonly index: LineIndex;
  readonly name: string;
  readonly remaining: number;
}

export function outstanding(order: Order): readonly ArrivalLine[] {
  return order.lines
    .filter(({ ordered, received }) => ordered > received)
    .map(({ index, name, ordered, received }) => ({ index, name, remaining: ordered - received }));
}

export function arrivalCount({ index, remaining }: ArrivalLine, mode: ArrivalMode, counts: ArrivalCounts) {
  if (mode === "all") return remaining;
  if (mode === "none") return 0;
  const count = wholeCount(counts.get(index) ?? "0");
  return count !== undefined && count <= remaining ? count : undefined;
}

export function arrivalQuantities(lines: readonly ArrivalLine[], mode: ArrivalMode, counts: ArrivalCounts) {
  const quantities: { index: LineIndex; quantity: number }[] = [];
  for (const line of lines) {
    const quantity = arrivalCount(line, mode, counts);
    if (quantity === undefined) return undefined;
    quantities.push({ index: line.index, quantity });
  }
  return quantities;
}

export function toReceive(lines: readonly ArrivalLine[], counts: ArrivalCounts) {
  const quantities = arrivalQuantities(lines, "some", counts);
  const positive = quantities?.filter(({ quantity }) => quantity > 0);
  return positive?.length ? positive : undefined;
}

export function purchaseLines(lines: readonly SelectedLine[], mode: ArrivalMode | undefined, counts: ArrivalCounts) {
  if (!mode) return undefined;
  const selected: InvoiceSelection["lines"][number][] = [];
  for (const { index, ordered, name, item } of lines) {
    const arrived = arrivalCount({ index, name, remaining: ordered }, mode, counts);
    if (arrived === undefined) return undefined;
    selected.push({ index, ordered, arrived, item });
  }
  if (mode === "some" && selected.every(({ arrived }) => arrived === 0)) return undefined;
  return selected;
}
