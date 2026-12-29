import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, LitElement } from "lit";
import type { OpenDesign } from "../../open/open-design";

export async function cadScreen(runtime: BrowserRuntime, design: OpenDesign | undefined) {
  try {
    const screen = await runtime.place("cad", design ? "cad-editor" : "cad-start");
    const canSave = Boolean(runtime.session && runtime.apiBase("projects"));
    return Object.assign(screen, design ? { runtime, design, canSave } : { runtime });
  } catch (error) {
    console.error(error);
    return undefined;
  }
}

export async function focusScreenHeading(host: HTMLElement, screen: HTMLElement | undefined) {
  if (screen instanceof LitElement) await screen.updateComplete;
  host.querySelector<HTMLElement>("h1")?.focus();
}

export function failedScreen(retry: () => void) {
  return html`<section class="cad-page-failed" role="alert">
    <h1 class="cad-page-title" tabindex="-1">CAD could not be loaded</h1>
    <button type="button" data-action="primary" @click=${retry}>Try again</button>
  </section>`;
}
