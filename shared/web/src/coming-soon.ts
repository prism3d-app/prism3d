import { html } from "lit";

/** The display-only content of a section that has no controls yet. */
export function comingSoon(group: string, title: string, message: string) {
  return html`
    <header class="coming-soon-heading">
      <p>${group}</p>
      <h1>${title}</h1>
    </header>
    <section class="coming-soon-card">
      <h2>${title} is coming soon.</h2>
      <p>${message}</p>
    </section>
  `;
}
