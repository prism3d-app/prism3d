import { html, nothing } from "lit";
import { access, capabilities } from "./host";

export const stockChange = (content: unknown) => (access().role === "guest" ? nothing : content);
export const withPrinters = (content: unknown) => (capabilities().printers ? content : nothing);
export const productName = () => (capabilities().product === "filament" ? "Filament by Prism3D" : "Prism3D");

const address = /(https?:\/\/[^\s)]*[^\s).,])/;

export function attribution(text: string | null) {
  if (!text) return nothing;
  const parts = text.split(address);
  return html`<footer class="attribution filament-inventory-attribution"><p>${parts.map((part, index) =>
    index % 2
      ? html`<a class="external-link" href=${part} rel="noreferrer" target="_blank">${part} <span aria-hidden="true">↗</span></a>`
      : part,
  )}</p></footer>`;
}
