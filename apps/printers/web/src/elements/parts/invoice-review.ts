import { html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import type { Item } from "../../fleet-data/parts-wire";
import { TEXT_LIMITS, wholeCount } from "./form-data";
import { itemName, type ReviewDraft, type ReviewEditor, summarizeReview } from "./invoice-draft";
import { action, countField, facts, invoicePage, onValue, textAction } from "./invoice-ui";
import type { InvoiceReview, LineIndex } from "./invoice-wire";

interface ReviewActions {
  readonly back: () => void;
  readonly cancel: () => void;
  readonly advance: () => void;
  readonly edit: (editor: ReviewEditor) => void;
  readonly update: (index: LineIndex, change: Partial<Pick<ReviewDraft, "decision" | "count">>) => void;
}

interface ReviewContent {
  readonly review: InvoiceReview;
  readonly lines: readonly ReviewDraft[];
  readonly items: readonly Item[];
  readonly editor: ReviewEditor | undefined;
}

const exclusions = { filament: "Filament", equipment: "Complete equipment", fee: "Fee, shipping or warranty" };
const ordinal = (index: LineIndex) => String(index + 1).padStart(2, "0");
const originalName = (line: ReviewDraft["line"]) => (line.variant ? `${line.name} ${line.variant}` : line.name);

function reviewLabel({ line, decision }: ReviewDraft) {
  if (decision.kind === "skip") return "Skipped";
  if (decision.kind === "undecided") return "Needs a decision";
  if (decision.kind === "new") return "New item";
  return decision.id === line.suggested_item ? "Matched" : "Matched by you";
}

function chooseItem(draft: ReviewDraft, items: readonly Item[], update: ReviewActions["update"]) {
  const { line, decision } = draft;
  const choose = (value: string) => {
    const choice =
      value === "new"
        ? ({ kind: "new", name: originalName(line).slice(0, TEXT_LIMITS.name) } as const)
        : value
          ? ({ kind: "existing", id: value } as const)
          : ({ kind: "undecided" } as const);
    update(line.index, { decision: choice });
  };
  return html`<label class="text-field">
    <span>Inventory item</span>
    <select @change=${(event: Event) => onValue(event, choose)}>
      <option value="" .selected=${decision.kind !== "existing" && decision.kind !== "new"}>Choose an item</option>
      ${items.map(
        (item) => html`<option value=${item.id} .selected=${decision.kind === "existing" && item.id === decision.id}>
        ${item.name}${item.part_number ? ` · ${item.part_number}` : nothing}
      </option>`,
      )}
      <option value="new" .selected=${decision.kind === "new"}>Create new item</option>
    </select>
  </label>
  ${
    decision.kind === "new"
      ? html`<label class="text-field">
    <span>New item name</span>
    <input type="text" maxlength=${TEXT_LIMITS.name} .value=${live(decision.name)}
      @input=${(event: Event) => onValue(event, (name) => update(line.index, { decision: { kind: "new", name } }))} />
  </label>`
      : nothing
  }`;
}

function lineActions(draft: ReviewDraft, editor: ReviewEditor | undefined, actions: ReviewActions) {
  const index = draft.line.index;
  const skipped = draft.decision.kind === "skip";
  const changeMatch = draft.decision.kind === "existing" || draft.decision.kind === "new";
  return html`<div class="printers-parts-actions">
    <button type="button" data-action="secondary" aria-expanded=${editor?.kind === "item"}
      @click=${() => actions.edit({ index, kind: "item" })}>${changeMatch ? "Change match" : "Choose item"}</button>
    ${skipped ? nothing : textAction("Edit count", () => actions.edit({ index, kind: "count" }), editor?.kind === "count")}
    ${skipped ? nothing : textAction("Skip", () => actions.update(index, { decision: { kind: "skip" } }))}
  </div>`;
}

function countAdjustment({ line, decision, count }: ReviewDraft) {
  if (decision.kind === "undecided" || decision.kind === "skip") return nothing;
  const adjusted = wholeCount(count);
  return adjusted && adjusted !== line.quantity
    ? html`<p class="printers-parts-muted">${adjusted} to add</p>`
    : nothing;
}

function lineEvidence(draft: ReviewDraft, currency: InvoiceReview["currency"]) {
  const { line, decision } = draft;
  const evidence = [originalName(line), line.sku].filter(Boolean).join(" · ");
  return html`
    <p class="printers-parts-muted">
      ${decision.kind === "existing" && decision.id === line.suggested_item ? "Exact part number and variant match. " : nothing}
      ${evidence}
    </p>
    <p class="printers-parts-muted">${line.quantity} bought · ${currency ?? ""} ${line.net_total} total</p>
    ${
      line.check_pack_count && decision.kind !== "skip"
        ? html`<p class="printers-parts-reorder">Check the pack count. Enter the number of individual items to add.</p>`
        : nothing
    }
    ${countAdjustment(draft)}`;
}

function lineCard(draft: ReviewDraft, content: ReviewContent, actions: ReviewActions) {
  const { line, decision, count } = draft;
  const editor = content.editor?.index === line.index ? content.editor : undefined;
  return html`<article class="printers-parts-card" aria-label=${line.name}>
    <p class="printers-parts-eyebrow">${ordinal(line.index)} / ${reviewLabel(draft)}</p>
    <h2 class="printers-parts-title">${itemName(decision, line.name, content.items)}</h2>
    ${lineEvidence(draft, content.review.currency)}
    ${lineActions(draft, editor, actions)}
    ${editor?.kind === "item" ? chooseItem(draft, content.items, actions.update) : nothing}
    ${
      (editor?.kind === "count" || line.check_pack_count) && decision.kind !== "skip"
        ? countField("Count to add", count, count !== "" && !wholeCount(count), (value) =>
            actions.update(line.index, { count: value }),
          )
        : nothing
    }
  </article>`;
}

function excludedLines(review: InvoiceReview) {
  const excluded = review.lines.filter((line) => line.kind === "excluded");
  if (!excluded.length) return nothing;
  return html`<section class="printers-parts-card">
    <h2 class="printers-parts-title">Not added here</h2>
    <ul class="printers-parts-list" role="list">
      ${excluded.map(
        (line) => html`<li class="printers-parts-invoice-entry">
        <span>${ordinal(line.index)} / ${line.name}${line.variant ? ` · ${line.variant}` : nothing}</span>
        <span class="printers-parts-muted">${line.quantity} bought · ${exclusions[line.reason]}</span>
      </li>`,
      )}
    </ul>
  </section>`;
}

function notices({ review, lines }: ReviewContent) {
  if (review.repeat) {
    return html`<div class="printers-parts-invoice-entry" role="alert" tabindex="-1" data-invoice-repeat>
      <p class="printers-parts-reorder">This order was already added on ${review.repeat.added_on}.</p>
      <p class="printers-parts-muted">Adding it again records these parts a second time. To receive items from the previous purchase, open On order instead.</p>
    </div>`;
  }
  return lines.length && lines.every(({ line }) => line.sku === null)
    ? html`<div class="printers-parts-invoice-entry">
        <p class="printers-parts-reorder">Nothing was matched automatically.</p>
        <p class="printers-parts-muted">This invoice has no part numbers. Choose an item or skip each line.</p>
      </div>`
    : nothing;
}

function reviewSummary(content: ReviewContent, actions: ReviewActions) {
  const { review, lines, items } = content;
  const { selected, unresolved, ready } = summarizeReview(lines, items);
  const missing = unresolved.map(ordinal).join(", ");
  return html`<section class="printers-parts-card">
    <h2 class="printers-parts-title">Order</h2>
    ${facts([
      ["Purchased from", review.seller],
      ["Order number", review.order_number ?? "Not recorded"],
      ["Bought on", review.bought_on ?? "Not recorded"],
      ["Currency", review.currency ?? "Not recorded"],
    ])}
  </section>
  <section class="printers-parts-card">
    <h2 class="printers-parts-title">Summary</h2>
    ${facts([
      ["Lines to add", selected.length],
      ["Units to add", selected.reduce((total, line) => total + line.ordered, 0)],
    ])}
    <p class="printers-parts-hint">${
      missing
        ? `Review lines ${missing} to continue.`
        : selected.length
          ? "Nothing changes in stock until you confirm."
          : "No lines selected to add."
    }</p>
    <div class="printers-parts-actions">
      ${
        review.repeat
          ? html`${action("Don't add again", actions.cancel, "primary")}${action("Add again", actions.advance, "secondary", !ready)}`
          : html`${action("Continue", actions.advance, "primary", !ready)}${action("Cancel", actions.cancel)}`
      }
    </div>
  </section>`;
}

export function invoiceReviewPage(content: ReviewContent, actions: ReviewActions) {
  const body = html`${notices(content)}${repeat(
    content.lines,
    ({ line }) => line.index,
    (draft) => lineCard(draft, content, actions),
  )}${excludedLines(content.review)}`;
  return invoicePage("Review purchase", actions.back, body, {
    backLabel: "Add from invoice",
    aside: reviewSummary(content, actions),
  });
}
