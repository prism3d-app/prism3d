import { html } from "lit";
import type { Design, Parameter } from "../../design/design";
import { parameterValues } from "../../design/formula/parameters";
import { sizeIn } from "./sketch-input";

type Kind = "angle" | "length";
const kinds = { number: "unitless", length: "length", angle: "angle" };

function choice(parameter: Parameter, value: number, design: Design, kind: Kind, use: (name: string) => void) {
  const compatible = parameter.kind === kind;
  const valid = compatible && value > 0 && (kind === "length" || value < 180);
  const measured = kind === "length" ? sizeIn(value, design.units) : `${value}°`;
  return html`<button type="button" class="cad-editor-dimension-link" data-action="secondary"
    ?disabled=${!valid} @click=${() => use(parameter.name)}>${parameter.name} · ${compatible ? measured : kinds[parameter.kind]}</button>`;
}

export function namedSizes(design: Design, use: (name: string) => void, kind: Kind) {
  const worked = parameterValues(design.parameters);
  return html`
    <h2 class="cad-editor-sketch-title">Choose a named size</h2>
    <p class="cad-editor-sketch-note">${kind === "length" ? "Only positive lengths can drive this dimension." : "Choose an angle between 0° and 180°."}</p>
    <div class="cad-editor-sketch-actions">
      ${design.parameters.map((parameter) => {
        const value = worked.ok ? worked.values.get(parameter.name)?.value : undefined;
        return choice(parameter, value ?? 0, design, kind, use);
      })}
    </div>`;
}
