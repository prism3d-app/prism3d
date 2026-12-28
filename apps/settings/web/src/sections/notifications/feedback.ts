import { html, nothing } from "lit";
import type { Outcome } from "./api";
import { type Field, issues } from "./draft";

export type Notice = Outcome | Field | "idle" | "failed";
const messages = {
  ...issues,
  key: "The deployment settings key is unavailable. Ask the operator to restore it, then enter any required token again.",
  invalid: "Check the destination settings and enter any required token again. The server may reserve this topic.",
  conflict: "The destination or shared connection changed. Review the latest settings before trying again.",
  unconfirmed: "The change could not be confirmed. Check the list before making another change.",
  denied: "Access changed. Reload to verify Admin access. Draft credentials have been cleared.",
  failed: "Destinations are unavailable. Any previous list may be out of date.",
};

export function feedback(prefix: string, notice: Notice, progress: string) {
  if (notice === "idle" && !progress) return nothing;
  const error = notice !== "idle" && notice !== "saved";
  return html`<p tabindex="-1" id="${prefix}-feedback" data-key="feedback" data-code=${notice}
    class="settings-page-notification-feedback ${error ? "banner" : ""}" role=${error ? "alert" : "status"}>
    ${error ? messages[notice] : progress || "Changes saved. New destinations start disabled."}
  </p>`;
}

export function showError(root: HTMLElement, prefix: string, notice: Notice) {
  const invalid = root.querySelector<HTMLInputElement>(`[name="${notice}"]`);
  for (const field of root.querySelectorAll("input")) {
    field.removeAttribute("aria-invalid");
    field.removeAttribute("aria-describedby");
  }
  invalid?.setAttribute("aria-invalid", "true");
  invalid?.setAttribute("aria-describedby", `${prefix}-feedback`);
  return invalid;
}
