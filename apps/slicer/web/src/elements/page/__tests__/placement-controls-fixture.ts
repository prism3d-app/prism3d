import { bodyId, type Transform } from "@prism3d/shared/viewport";
import { fireEvent, screen, within } from "@testing-library/dom";
import { html, render } from "lit";
import { EditorDocument, type EditorPlateId } from "../../../open/editor-document";
import { ModelPlacement, type PlacementScene } from "../../../open/model-placement";
import type { PartRef } from "../../../open/part-membership";
import type { PlatePreview } from "../../../open/preview";
import type { Item } from "../../../open/worker-side";
import { PlacementControls } from "../placement-controls";

export const bracket: PartRef = { source: 0, plate: 7, index: 3 };
export const spacer: PartRef = { source: 0, plate: 7, index: 5 };
const insert: PartRef = { source: 0, plate: 12, index: 3 };
const rows: readonly Item[] = [
  { index: 0, name: "Bracket", ref: bracket, printable: true },
  { index: 1, name: "Spacer", ref: spacer, printable: true },
  { index: 2, name: "Hidden clip", ref: { source: 0, plate: 7, index: 6 }, printable: false },
  { index: 3, name: "Reference", printable: false },
];
const siblingRows: readonly Item[] = [{ index: 0, name: "Insert", ref: insert, printable: true }];

export const bracketBase = bodyId("bracket-base");
export const bracketTab = bodyId("bracket-tab");
export const spacerBody = bodyId("spacer");
export const insertBody = bodyId("insert");

export function translation(x: number, y: number, z: number): Transform {
  return [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [x, y, z],
  ];
}

export const sourceScene: PlacementScene = {
  status: "ready",
  area: [
    [0, 0, 0],
    [50, 40, 7],
  ],
  bed: [
    [0, 0],
    [50, 0],
    [50, 40],
    [0, 40],
  ],
  bodies: [
    { id: bracketBase, geometry: { points: new Float32Array([4, 2, 1, 8, 2, 3, 4, 8, 1]) } },
    {
      id: bracketTab,
      geometry: { points: new Float32Array([0, 0, 0, 4, 0, 4, 0, 5, 1]) },
      transform: translation(8, 3, 3),
    },
    { id: spacerBody, geometry: { points: new Float32Array([24, 6, 2, 36, 6, 6, 24, 12, 2]) } },
  ],
  occurrences: [
    {
      part: bracket,
      name: "Bracket",
      bounds: [
        [4, 2, 1],
        [12, 8, 7],
      ],
      start: 0,
      end: 2,
    },
    {
      part: spacer,
      name: "Spacer",
      bounds: [
        [24, 6, 2],
        [36, 12, 6],
      ],
      start: 2,
      end: 3,
    },
  ],
};

export const siblingScene: PlacementScene = {
  ...sourceScene,
  bodies: [{ id: insertBody, geometry: { points: new Float32Array([1, 1, 0, 3, 1, 2, 1, 3, 0]) } }],
  occurrences: [
    {
      part: insert,
      name: "Insert",
      bounds: [
        [1, 1, 0],
        [3, 3, 2],
      ],
      start: 0,
      end: 1,
    },
  ],
};

export function mountPlacement() {
  const host = document.createElement("div");
  document.body.append(host);
  const editor = new EditorDocument(
    () => true,
    () => queueMicrotask(update),
  );
  editor.open([
    { number: 7, name: null },
    { number: 12, name: null },
  ]);
  const model = new ModelPlacement(editor);
  const controls = new PlacementControls(model, update);
  // The canvas is only a keyboard event target. Picking enters through the public body-ID boundary.
  const viewport = document.createElement("viewport-view");
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-label", "3D plate");
  canvas.tabIndex = 0;
  viewport.append(canvas);

  function update() {
    render(
      html`<div @keydown=${(event: KeyboardEvent) => controls.key(event)}>
        ${controls.tools()}
        ${rows.map((item) => controls.row("plate1", item))}
        ${siblingRows.map((item) => controls.row("plate2", item))}
        ${viewport}
        ${controls.panel()}
      </div>`,
      host,
    );
  }
  function show(plate: EditorPlateId, preview?: PlatePreview) {
    const membership = editor.read(plate)?.membership;
    // A controlled worker reply is published only when the test supplies one.
    if (preview && membership) model.observe(preview, plate, membership);
    controls.sync(plate, preview);
    update();
  }
  show("plate1", sourceScene);
  return {
    controls,
    editor,
    show,
    placements: (plate: EditorPlateId = "plate1") => editor.read(plate)?.membership.placements ?? [],
  };
}

export function row(name: string) {
  return screen.getByRole("button", { name: `Select ${name}` });
}

export function tool(name: string) {
  return within(screen.getByRole("group", { name: "Part placement" })).getByRole("button", { name });
}

export function field(name: string) {
  const input = screen.getByRole("spinbutton", { name });
  if (!(input instanceof HTMLInputElement)) throw new Error(`Missing numeric field: ${name}`);
  return input;
}

export function typeValue(input: HTMLInputElement, value: string) {
  input.focus();
  fireEvent.input(input, { target: { value } });
}

export function enter(name: string, value: string) {
  const input = field(name);
  typeValue(input, value);
  fireEvent.keyDown(input, { key: "Enter" });
}
