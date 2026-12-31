import { html, nothing } from "lit";
import { type FaceMode, type FacePlacement, faceMessages } from "../../placement/face-placement";
import "./placement-inspector.css";

const modes = ["hull", "triangle"] as const;
const modeLabel = { hull: "Convex hull", triangle: "Triangular facet" } as const;

function moveMode(event: KeyboardEvent, mode: FaceMode, setMode: (mode: FaceMode) => void) {
  const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : 0;
  const back = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
  if ((step === 0 && back === 0) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  event.stopPropagation();
  const next = modes[(modes.indexOf(mode) + step + back + modes.length) % modes.length];
  if (!next || next === mode) return;
  setMode(next);
  const group = event.currentTarget;
  if (group instanceof HTMLElement)
    queueMicrotask(() => group.querySelector<HTMLInputElement>(`input[value="${next}"]`)?.focus());
}

export function layFlatPanel(
  face: FacePlacement,
  confirm: () => void,
  again: () => void,
  cancel: () => void,
  setMode: (mode: FaceMode) => void,
) {
  const message = face.message;
  return html`<div class="slicer-page-placement-overlay">
    <section class="slicer-page-placement-inspector" aria-label="Lay on Face" data-lay-flat-panel>
      <h2 class="slicer-page-placement-title">Lay on Face</h2>
      <fieldset
        class="slicer-page-lay-flat-modes"
        data-lay-on-face-mode
        role="radiogroup"
        aria-label="Mode"
        @keydown=${(event: KeyboardEvent) => moveMode(event, face.mode, setMode)}
      >
        ${modes.map(
          (mode) => html`<label class="slicer-page-lay-flat-mode"
            ><input
              type="radio"
              name="lay-on-face"
              value=${mode}
              .checked=${face.mode === mode}
              @change=${() => setMode(mode)}
            />${modeLabel[mode]}</label
          >`,
        )}
      </fieldset>
      ${
        message
          ? html`<p class="slicer-page-lay-flat-note slicer-page-lay-flat-refusal" role="status">${faceMessages[message]}</p>`
          : face.chosen
            ? html`<p class="slicer-page-lay-flat-note" role="status">Lay the highlighted face on the plate?</p>`
            : nothing
      }
      <div class="slicer-page-plate-dialog-actions">
        ${
          message
            ? html`<button type="button" data-action="primary" data-lay-flat-again @click=${again}>Choose again</button>`
            : face.chosen
              ? html`<button type="button" data-action="primary" @click=${confirm}>Lay on face</button>`
              : html``
        }
        <button type="button" data-action="secondary" @click=${cancel}>Cancel</button>
      </div>
    </section>
  </div>`;
}
