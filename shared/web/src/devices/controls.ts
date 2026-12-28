import { html, nothing, type TemplateResult } from "lit";
import type { Capability, Problem } from "./contracts";

export const roles: Record<Capability, string> = {
  temperature: "Temperature",
  humidity: "Humidity",
  power: "Power",
  energy: "Cumulative energy",
  switch: "Switch",
};

const messages: Record<Problem, string> = {
  denied: "Admin access could not be verified. Reopen Settings to verify your access.",
  changed: "The source or link changed. Reload and review the current assignments. Nothing was substituted.",
  unavailable: "Unavailable. Check the connection and try again. No other source will be used.",
  ambiguous: "Conflicting identities. Verify the physical device and its registration before choosing a source.",
  conflict: "Already assigned. Check the existing link or controller. Do not reset a paired accessory.",
  uncertain: "Result not confirmed. Check the saved links and pairing status before making another change.",
  invalid: "Check your settings and enter the credentials again.",
};

export function warning(code: Problem) {
  return html`<p class="banner" role="alert" tabindex="-1" data-code=${code}>${messages[code]}</p>`;
}

export function card(title: string, content: TemplateResult, extra: TemplateResult | typeof nothing = nothing) {
  return html`<section class="settings-page-card" aria-label=${title}>
    <header class="settings-page-heading-row"><h2 tabindex="-1">${title}</h2>
      <span class="settings-page-scope">Admin</span>${extra}</header>
    ${content}
  </section>`;
}

export function action(label: string, run: () => void, primary = false, key?: string) {
  return html`<button type="button" data-action=${primary ? "primary" : "secondary"}
    data-key=${key ?? nothing} @click=${run}>${label}</button>`;
}

export function choice(label: string, detail: string, run: () => void, key?: string) {
  return html`<button type="button" class="device-choice" data-key=${key ?? nothing}
    aria-label=${label} aria-description=${detail} @click=${run}>
    <span>${label}</span><span class="device-detail">${detail}</span>
    <span class="device-arrow" aria-hidden="true">›</span>
  </button>`;
}

export function focusStep(node: HTMLElement, key: string) {
  const opener = [...node.querySelectorAll<HTMLElement>("[data-key]")].find((item) => item.dataset["key"] === key);
  const target = opener ?? node.querySelector<HTMLElement>('[role="alert"]') ?? node.querySelector("h2");
  target?.focus();
}
