import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import { PRINT_UPLOADS } from "../../../../../../shared/web/src/print-uploads";
import "./page.css";

export class ProductionPage extends LitElement {
  runtime?: BrowserRuntime;

  protected override createRenderRoot() {
    return this;
  }

  protected override render() {
    const runtime = this.runtime ?? runtimeFor(this.ownerDocument);
    return html`
      <header class="production-page-heading">
        <p class="production-page-label">Printers</p>
        <h1 class="production-page-title">Print queue</h1>
      </header>
      ${
        runtime.apiBase("projects")
          ? html`<section class="card production-page-card">
              <h2 class="production-page-card-title">Your print uploads</h2>
              <p class="production-page-note">Upload an already-sliced file or manage your saved uploads. Uploading does not queue or start a print.</p>
              <a class="link-chip" href=${appHref(PRINT_UPLOADS, this.ownerDocument)}>Open Print uploads</a>
            </section>`
          : nothing
      }
      <section class="card production-page-card">
        <h2 class="production-page-card-title">Scheduling is not available yet</h2>
        <p class="production-page-note">Shared print jobs will appear here when scheduling is available.</p>
      </section>`;
  }
}

export { ProductionPage as element };
