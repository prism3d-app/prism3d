import { html, nothing } from "lit";
import { phases, purposes } from "./api";
import { currentInputs } from "./automation";
import { action, card, field, problem, type View } from "./controls";
import { bindings } from "./device";
import { profileLabel } from "./display";
import { type Choice, describe, type Mode, modes, sample } from "./draft";
import {
  assigned,
  effectiveLabel,
  local,
  type OverrideDraft,
  overrideEdit,
  startOverride,
  unchanged,
} from "./overrides";

const scopes = { series: "This reading", device: "This device" };
const options: readonly Mode[] = ["inherit", "off", "on_change", "interval", "full"];

function scopeControls(view: View, draft: OverrideDraft) {
  const {
    base,
    channel,
    choice: { phase, purpose },
  } = draft;
  const scope = (scope: OverrideDraft["scope"]) => {
    const select = () => {
      if (scope !== draft.scope)
        view.show({ kind: "override", draft: startOverride(base, channel, phase, purpose, scope) });
    };
    return html`<button type="button" class="chip" aria-pressed=${draft.scope === scope}
      @click=${select}>${scopes[scope]}</button>`;
  };
  return html`
    <div class="settings-page-capture-actions" role="group" aria-label="Override scope">
      ${scope("series")}${scope("device")}
    </div>
    <p class="quiet">${
      draft.scope === "series"
        ? "Only this reading changes. Inherit removes its override."
        : "Applies to every reading on this device unless the reading overrides it. Inherit removes the device choice."
    }</p>`;
}

function savedChoices(view: View, draft: OverrideDraft) {
  const {
    channel,
    base,
    choice: { phase, purpose },
  } = draft;
  const { series } = channel;
  const profile = assigned(base, series.device);
  const current = channel.effective.find((item) => item.phase === phase && item.purpose === purpose);
  const value = (scope: OverrideDraft["scope"]) =>
    describe(sample(local(base, series, scope)?.schedule ?? [], phase, purpose), false);
  return card(
    "Effective value",
    html`
    <p>${current && effectiveLabel(base, current)}</p>
    <div class="settings-page-capture-change">
      <p>This reading: ${value("series")}</p>
      <p>This device: ${value("device")}</p>
      ${profile ? html`<p>Profile ${profileLabel(base, profile.id)}: ${describe(sample(profile.schedule, phase, purpose), false)}</p>` : nothing}
      <p>Workshop default: ${describe(sample(base.workshop, phase, purpose), true)}</p>
    </div>
    ${bindings(view, channel)}
    ${currentInputs(view, channel)}
  `,
    false,
  );
}

export function overrideEditor(view: View, draft: OverrideDraft) {
  const { channel, choice } = draft;
  const { series } = channel;
  const update = (change: Partial<Pick<Choice, "mode" | "seconds">>) =>
    view.show({ kind: "override", draft: { ...draft, choice: { ...choice, ...change } } });
  const review = () => {
    const edit = overrideEdit(draft);
    if (!edit) return view.fail("interval");
    view.review({ kind: "override", draft }, edit);
  };
  return html`${card(
    `${purposes[choice.purpose]} · ${phases[choice.phase]}`,
    html`
    <p>${view.labels.reading(series)}</p>
    <p class="quiet">${view.labels.device(series.device)}</p>
    ${scopeControls(view, draft)}
    <div class="settings-page-capture-actions" role="group" aria-label="Sampling mode">
      ${options.map(
        (mode) => html`
        <button type="button" class="chip" aria-pressed=${mode === choice.mode}
          @click=${() => update({ mode })}>${modes[mode]}</button>`,
      )}
    </div>
    ${choice.mode === "interval" ? field(view, "interval", "Interval (seconds)", choice.seconds, (seconds) => update({ seconds })) : nothing}
    ${problem(view)}
    <p class="quiet">Off blocks this purpose even when the profile enables it. Re-enabling won’t fill earlier gaps.</p>
    <div class="settings-page-capture-actions">
      ${action("Review changes", "review", review, true, unchanged(draft))}
      ${action("Cancel", "cancel", view.back)}
    </div>
  `,
  )}${savedChoices(view, draft)}`;
}
