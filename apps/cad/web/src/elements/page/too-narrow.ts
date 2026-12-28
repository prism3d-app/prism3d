import { html } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";

export const tooNarrow = (document: Document) => html`
  <h1 class="cad-page-title">CAD</h1>
  <section class="card cad-page-narrow">
    <h2 class="cad-page-narrow-title">Use a wider screen</h2>
    <p class="cad-page-note">
      CAD isn’t available at this window size. Widen the window or open this link on a larger screen. You can still
      browse your projects in Library.
    </p>
    <a class="cad-page-link" href=${appHref("/workspace/library", document)}>Go to Library</a>
  </section>`;
