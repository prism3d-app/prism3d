import { html, nothing } from "lit";

/** The display-only content of a page that has no controls yet, under its group when it has one. */
export function comingSoon(group: string | null, title: string, message: string) {
  return html`
    <header class="coming-soon-heading">
      ${group === null ? nothing : html`<p>${group}</p>`}
      <h1>${title}</h1>
    </header>
    <section class="coming-soon-card">
      <h2>${title} is coming soon.</h2>
      <p>${message}</p>
    </section>
  `;
}
