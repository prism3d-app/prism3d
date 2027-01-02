import type { ReadValue } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { button } from "../view";
import { type Accounts, advertised, type Connection } from "./api";

export interface Summary {
  readonly message: string;
  readonly printers: readonly { name: string; location: string | null; setup: string }[];
  readonly skipped: readonly { name: string; reason: string }[];
}

/** Only presentation data, never the draft, credentials or proof of a passed check. */
export class Submission {
  readonly kind = "submitted";
  readonly account: Pick<Connection, "id" | "revision">;
  status: "saving" | "added" = "saving";

  constructor(
    { id, revision }: Connection,
    readonly summary: Summary,
  ) {
    this.account = { id, revision };
  }

  canKeep(value: ReadValue<Accounts>) {
    const { id, revision } = this.account;
    return value.status === "loading" || (value.status === "ready" && Boolean(advertised(value.data, id, revision)));
  }
}

export function submitted({ status, summary }: Submission, close: () => void) {
  if (status === "saving") return html`<p role="status" class="printers-editor-hint">Saving printers…</p>`;
  return html`<p class="printers-editor-step printers-editor-hint" tabindex="-1" data-pe-focus="added">${summary.message}</p>
    <ul class="printers-editor-list printers-editor-receipts" aria-label="Added">
      ${summary.printers.map(
        ({ name, location, setup }) => html`
        <li class="printers-editor-receipt">
          <span><span>${name}</span><small class="printers-editor-detail">${[location, "Online", setup].filter(Boolean).join(" · ")}</small></span>
        </li>`,
      )}
    </ul>
    ${
      summary.skipped.length
        ? html`
      <ul class="printers-editor-list printers-editor-detail" aria-label="Not added">
        ${summary.skipped.map(({ name, reason }) => html`<li><span>${name}</span> was not added. ${reason}.</li>`)}
      </ul>`
        : nothing
    }
    <div class="printers-editor-actions">${button("Done", close, false, "primary")}</div>`;
}
