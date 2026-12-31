import { html, nothing } from "lit";
import type { AgentTurn } from "../../agent/turn";
import { extrudeInputOf } from "../../build/extrude";
import type { Shown } from "../../open/worker-messages";

const messages = new Map([
  ["access_lost", "Access to the session or connection was lost."],
  ["design_access", "CAD could not confirm editing access to this design."],
  ["design_changed", "The design changed or is not ready to edit."],
  ["edit_refused", "CAD refused the proposed depth edit."],
  ["invalid_turn", "The Host refused this request."],
  ["key_refused", "The provider rejected its connection key."],
  ["no_settings_key", "The Host cannot open the saved connection key. Ask an Admin to check it."],
  ["not_local", "The shared service is no longer reachable at a local address."],
  ["provider_changed", "The connection changed. Refresh connections and choose the model again."],
  ["provider_unavailable", "The chosen connection is no longer available."],
  ["plan_not_shared", "The connected ChatGPT plan does not allow requests from Prism3D."],
  ["refused", "The model refused the request."],
  ["sign_in_again", "Reconnect this provider in Settings → General → AI providers."],
  ["timeout", "The provider did not finish in time."],
  ["too_large", "The message is too large."],
  ["unreadable_answer", "The model did not return a complete, readable reply."],
  ["unreachable", "CAD could not reach the provider."],
  ["unsupported_edit", "Only a depth change to the selected one-sided New body Extrude is supported."],
  ["unsupported_tool", "This turn does not support that tool."],
  ["unsupported_tools", "The selected model does not support tool calls."],
  ["unsupported_streaming", "The selected model does not support streaming."],
  ["unsupported_images", "The selected model does not support image input."],
  ["usage_limit", "The provider reported a usage limit."],
]);

export const refusalMessage = (code: string) =>
  messages.get(code) ?? "The chosen provider could not complete the request.";

type Exchange = Exclude<AgentTurn["state"], { status: "idle" }>;

export const headings = {
  idle: "Private",
  working: "Working",
  applying: "Applying",
  stopped: "Stopped",
  refused: "Stopped",
  finished: "Finished",
};

export function exchangeView(state: Exchange, shown: Shown) {
  return html`
    <p class="cad-editor-agent-tag">${state.model} · ${state.provider}</p>
    <p><strong>You</strong></p><p class="cad-editor-agent-text">${state.message}</p>
    ${state.text ? html`<p><strong>Agent</strong></p><p class="cad-editor-agent-text">${state.text}</p>` : nothing}
    ${outcome(state, shown)}`;
}

function outcome(state: Exchange, shown: Shown) {
  switch (state.status) {
    case "working":
      return html`<p role="status">Editing is locked. You can still look around and measure.</p>`;
    case "applying":
      return html`<p role="status">CAD is applying the depth edit.</p>`;
    case "stopped":
      return html`<p role="status">Stopped. No step was changed. You can edit now.</p>`;
    case "refused":
      return html`<p role="alert">${refusalMessage(state.code)} No step was changed.</p>`;
    case "finished":
      return html`
        ${state.edit ? review(state.edit, shown) : html`<p role="status">Finished. No step was changed.</p>`}
        ${state.usage ? html`<p>Usage · ${state.usage.input} input / ${state.usage.output} output tokens</p>` : nothing}`;
    default: {
      const impossible: never = state;
      return impossible;
    }
  }
}

function review(edit: NonNullable<Extract<AgentTurn["state"], { status: "finished" }>["edit"]>, shown: Shown) {
  const step = shown.state.design.steps.find(({ id }) => id === edit.step);
  const depth = step && extrudeInputOf(step)?.distance;
  const current = depth === edit.after && shown.state.agentEdited?.includes(edit.step);
  if (!current)
    return html`<p role="status">${edit.name} · ${depth === edit.before ? "Undone" : "No longer current"}</p>`;
  const needsRebuild = !shown.isBuilding && shown.view?.number !== shown.state.number;
  return html`
    <p role="status">${edit.name} · Edited by Agent</p>
    ${needsRebuild ? html`<p>The design did not rebuild. See Steps or use Undo.</p>` : nothing}
    <details @toggle=${focusReview}>
      <summary>Review change</summary>
      <p tabindex="-1">Extrude depth: ${edit.before} → ${edit.after}</p>
      <p>The sketch and the other step settings were not changed. Use the normal Undo button to undo the edit.</p>
    </details>`;
}

function focusReview({ currentTarget }: Event) {
  if (currentTarget instanceof HTMLDetailsElement && currentTarget.open)
    currentTarget.querySelector<HTMLElement>("[tabindex]")?.focus();
}
