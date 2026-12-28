import { html, nothing } from "lit";

export interface MeasureValue {
  readonly label: string;
  /** The formatted value and unit, also used when copying. */
  readonly text: string;
}

interface MeasurePanel {
  readonly names: readonly string[];
  readonly values: readonly MeasureValue[];
  readonly note?: string | undefined;
  readonly copy: (value: MeasureValue) => void;
  readonly copied?: string | undefined;
}

/** The same measurement card for solid CAD geometry and Slicer meshes. The owner supplies the results. */
export function measurePanel({ names, values, note, copy, copied }: MeasurePanel) {
  return html`<section class="viewport-view-measure" aria-label="Measure">
    <h2 class="viewport-view-measure-title">Measure</h2>
    ${names.map((name) => html`<p class="viewport-view-measure-part">${name}</p>`)}
    <div aria-live="polite" aria-atomic="true">
      ${
        values.length
          ? html`<dl class="viewport-view-measure-values">
              ${values.map(
                (value) => html`<div class="viewport-view-measure-row">
                  <dt class="viewport-view-measure-label">${value.label}</dt>
                  <dd class="viewport-view-measure-value">${value.text}</dd>
                  <dd class="viewport-view-measure-value">
                    <button type="button" class="viewport-view-measure-copy" aria-label=${`Copy ${value.label.toLowerCase()}`}
                      @click=${() => copy(value)}>Copy</button>
                  </dd>
                </div>`,
              )}
            </dl>`
          : nothing
      }
      ${note ? html`<p class="viewport-view-measure-note">${note}</p>` : nothing}
    </div>
    ${copied ? html`<p class="viewport-view-measure-note" role="status">${copied}</p>` : nothing}
  </section>`;
}
