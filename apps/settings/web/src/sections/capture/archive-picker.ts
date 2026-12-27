import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { type ArchivePicker, eligibleReadings } from "./archive-draft";
import { type Outcome, outcomes, type Reading, readingKey, samePolicy } from "./archives";
import { deviceLabel, readingLabel } from "./channels";
import { action, card, row, type View } from "./controls";

export function archiveReading(channel: Reading) {
  const series = { capability: channel.capability, channel: channel.channel, device: channel };
  return `${readingLabel(series)} · ${deviceLabel(channel)} · Binding ${channel.revision}`;
}

function policies(view: View, { editor }: ArchivePicker) {
  const { limits, options } = editor;
  return card(
    "Archive policy",
    html`
    <p class="quiet">Choose an authorized policy for new recordings. Storage locations and credentials aren’t edited here.</p>
    ${!options.policies.length ? html`<p role="alert" data-code="no-policies">No approved policies are available.</p>` : nothing}
    ${options.policies.map(({ name, policy }, i) => {
      const current = limits.policy && samePolicy(limits.policy, policy);
      return row(view, `policy-${i}`, name, current ? "Current choice" : "Available for new recordings", () =>
        view.show({ ...editor, limits: { ...limits, policy } }, "policy"),
      );
    })}
    <div>${action("Cancel", "cancel", view.back)}</div>
  `,
  );
}

function toggle<T>(items: readonly T[], item: T) {
  return items.includes(item) ? items.filter((row) => row !== item) : [...items, item];
}

function outcomeChoices(view: View, page: ArchivePicker) {
  const print = "machine" in page.editor.target;
  const choices: Outcome[] = print ? ["failed", "succeeded", "interrupted"] : ["succeeded", "interrupted"];
  return card(
    print ? "Eligible prints" : "Eligible drying sessions",
    html`
    <p class="quiet">Choose one or more recorded outcomes. This does not change which sessions qualify.</p>
    ${choices.map(
      (outcome) => html`
      <label class="checkbox"><input type="checkbox" .checked=${page.outcomes.includes(outcome)}
        @change=${() => view.show({ ...page, outcomes: toggle(page.outcomes, outcome) })}>
        <span>${outcomes[outcome]}</span></label>`,
    )}
    ${buttons(view, page, "Keep outcomes", !page.outcomes.length)}
  `,
  );
}

function buttons(view: View, page: ArchivePicker, label: string, disabled: boolean) {
  const { editor, channels, outcomes, field } = page;
  const keep = () => view.show({ ...editor, limits: { ...editor.limits, channels, outcomes } }, field);
  return html`<div class="settings-page-capture-actions">
    ${action(label, "keep", keep, true, disabled)}
    ${action("Cancel", "cancel", view.back)}
  </div>`;
}

function readings(view: View, page: ArchivePicker) {
  const { channels, editor } = page;
  const available = eligibleReadings(editor);
  const limit = editor.options.max_channels;
  const selected = new Map(channels.map((item) => [readingKey(item), item]));
  const missing = channels.filter((item) => !available.has(readingKey(item)));
  return card(
    "Selected readings",
    html`
    <p class="quiet">Choose up to ${limit} in the order they should use the session limit.
      ${"machine" in editor.target ? "Temperature readings include their targets." : nothing}</p>
    ${missing.length ? html`<p role="alert" data-code="binding">Remove unavailable readings. A replacement binding is a new choice.</p>` : nothing}
    ${repeat([...missing, ...available.values()], readingKey, (item) => {
      const saved = selected.get(readingKey(item));
      const change = () => view.show({ ...page, channels: toggle(channels, saved ?? item) });
      return html`<label class="checkbox">
        <input type="checkbox" .checked=${!!saved} ?disabled=${!saved && channels.length >= limit} @change=${change}>
        <span>${archiveReading(item)}${available.has(readingKey(item)) ? nothing : " · Unavailable"}</span>
      </label>`;
    })}
    <p role="status">${channels.length} of ${limit} selected</p>
    ${buttons(view, page, "Keep readings", !channels.length || !!missing.length || channels.length > limit)}
  `,
  );
}

export function archivePicker(view: View, page: ArchivePicker) {
  if (page.field === "policy") return policies(view, page);
  return page.field === "channels" ? readings(view, page) : outcomeChoices(view, page);
}
