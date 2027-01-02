import { html, nothing } from "lit";
import { type Phase, phases } from "./api";
import { type Channel, type Eligibility, type RuleInput, type Series, seriesKey } from "./channels";
import type { View } from "./controls";
import type { CaptureLabels } from "./display";
import { bindingMatches, type RuleImpact } from "./preview";

const statuses = {
  disabled: "Input disabled",
  too_coarse: "Insufficient detail",
  sufficient: "Sufficient detail",
};

function requirement(detail: RuleInput["required"]) {
  if (detail === "every_change") return "every change";
  if (detail === "every_reading") return "every received reading";
  return `an interval of at most ${detail.interval_seconds} s`;
}

function recovery(status: Eligibility) {
  if (status === "disabled") return "Restore ordered input for this state and review the change.";
  if (status === "too_coarse") return "Review the required detail and choose matching sampling or every reading.";
  return "Sampling meets the requirement. It cannot verify live evidence or equipment readiness.";
}

function inputStatus(labels: CaptureLabels, series: Series, id: string, input: RuleInput, impact?: RuleImpact) {
  const status = impact?.after ?? input.eligibility;
  const warning = status !== "sufficient";
  const name = labels.rule(series, input);
  return html`
    <div class="settings-page-input" role=${warning ? "alert" : "group"} aria-label=${name ?? input.rule}
      aria-describedby=${id} data-before=${impact?.before ?? nothing} data-eligibility=${status} data-interrupted=${input.interrupted}>
      <strong>${name ?? `Rule ${input.rule}`}</strong>
      <p>${labels.binding(series, input.binding)}</p>
      <p>Needs ${requirement(input.required)}.</p>
      <p>${impact ? `${statuses[impact.before]} → ` : nothing}${statuses[status]}</p>
      <div id=${id}>
        <p>${recovery(status)}</p>
        ${input.interrupted ? html`<p>Evidence interrupted. Wait for a complete new sequence of readings.</p>` : nothing}
      </div>
    </div>`;
}

export function currentInputs(view: View, channel: Channel) {
  if (!channel.rules.length) return html`<p class="quiet">No automation inputs registered for this reading.</p>`;
  const link = view.links.automations;
  return html`
    <h3>Automation inputs now · ${phases[channel.phase]}</h3>
    ${channel.rules.map((rule, index) => inputStatus(view.labels, channel.series, `${view.prefix}-input-${index}`, rule))}
    ${link ? html`<div><a class="link link-row" href=${link}>Automations</a></div>` : nothing}`;
}

export function affectedInputs(view: View, channel: Channel, rules: readonly RuleImpact[], phase: Phase) {
  return rules.map((impact, index) => {
    const input = channel.rules.find(
      (item) => item.rule === impact.rule && bindingMatches(item.binding, impact.binding),
    );
    if (!input) return nothing;
    const id = `${view.prefix}-rule-${encodeURIComponent(seriesKey(channel.series))}-${phase}-${index}`;
    return inputStatus(view.labels, channel.series, id, input, impact);
  });
}
