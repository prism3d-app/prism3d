import { html } from "lit";
import type { DrawStore } from "../../open/drawing";
import type { OpenDesign } from "../../open/open-design";
import { bodyCount } from "../../open/saved-design";
import type { Shown } from "../../open/worker-side";
import { showDistance } from "../../section/plane";
import { namesOf } from "../../select/names";
import type { Picked } from "../../select/parts";
import { hiddenNote, namedBodies } from "./bodies";
import type { FaceRepair } from "./face-repair";
import type { CadInspection } from "./inspection";
import type { Picking } from "./picking";
import { crossesBox } from "./selection-box";

/** Longer lists end with how many more there are. */
const NAMED = 3;

const several = { face: "faces", edge: "edges", corner: "corners", body: "bodies" } as const;

/** Such as "2 faces, 1 edge". */
function countOf(picked: readonly Picked[]) {
  return (["body", "face", "edge", "corner"] as const)
    .map((kind) => ({ kind, count: picked.filter((part) => part.kind === kind).length }))
    .filter(({ count }) => count > 0)
    .map(({ kind, count }) => `${count} ${count === 1 ? kind : several[kind]}`)
    .join(", ");
}

/** The list, menu and status use the same names. */
export function selectionNames(shown: Shown, { selection: { models } }: DrawStore) {
  const bodies = new Map(
    namedBodies(
      shown,
      models.map(({ id }) => id),
    ).map(({ id, name }) => [id, name]),
  );
  const bodyOf = ({ body }: Picked) => bodies.get(body) ?? "";
  const nameOf = (part: Picked) => {
    const { body, kind, index } = part;
    if (kind === "body") return bodyOf(part);
    const parts = models.find(({ id }) => id === body)?.parts;
    return (parts && namesOf(parts)[kind][index]) ?? "";
  };
  const fullName = (part: Picked) => (part.kind === "body" ? nameOf(part) : `${nameOf(part)}, ${bodyOf(part)}`);
  return { fullName, nameOf, bodyOf };
}

/** What the status bar says of the parts that are selected and the one pointed at. */
function selectionText(shown: Shown, drawing: DrawStore, focused: Picked | undefined) {
  const { picked } = drawing.selection;
  const { fullName, nameOf, bodyOf } = selectionNames(shown, drawing);
  const pointing = hintsOf(drawing, fullName, focused);
  const [first, ...others] = picked;
  if (!first) return { title: "Nothing selected", details: pointing };
  if (!others.length) return { title: fullName(first), details: [countOf(picked), ...pointing] };
  const isOneBody = others.every(({ body }) => body === first.body);
  const named = picked.slice(0, NAMED).map(isOneBody ? nameOf : fullName);
  const more = picked.length > NAMED ? [`${picked.length - NAMED} more`] : [];
  return {
    title: countOf(picked),
    details: [[...named, ...more].join(isOneBody ? ", " : "; "), ...(isOneBody ? [bodyOf(first)] : []), ...pointing],
  };
}

function hintsOf(
  { selection: { wanted, pointed } }: DrawStore,
  fullName: (part: Picked) => string,
  focused: Picked | undefined,
) {
  if (focused) return [`Focus on ${fullName(focused)}`, wanted ? "Space adds or removes" : "Space selects"];
  const hints: string[] = [];
  if (wanted) hints.push(`Click a ${wanted} to add or remove it`);
  if (pointed) hints.push(`Pointing at ${fullName(pointed)}`);
  return hints;
}

function modelNote({ shown, drawing }: OpenDesign, isSlow: boolean) {
  const isDrawn = drawing.bodies.length > 0;
  if (isDrawn && (isSlow || shown.isPaused)) return "Last built model";
  return isDrawn && shown.failures.size ? "Last good model" : bodyCount(shown);
}

function measurementText(shown: Shown, drawing: DrawStore) {
  const names = drawing.selection.picked.map(selectionNames(shown, drawing).fullName);
  return { title: "Measure", details: names.length ? names : ["Nothing picked"] };
}

function titleOf({ shown, drawing }: OpenDesign, { box, focused }: Picking, inspection: CadInspection) {
  if (box)
    return {
      title: "Box selection",
      details: crossesBox(box)
        ? ["Right to left", "Also selects what the box touches"]
        : ["Left to right", "Selects only what's inside"],
    };
  const { section, units } = inspection;
  if (section)
    return {
      title: "Section view",
      details: [section.anchor.label, showDistance(section.distance, units)],
    };
  return drawing.selection.measuring ? measurementText(shown, drawing) : selectionText(shown, drawing, focused);
}

/** What the view is doing takes the place of how many bodies there are, but not of a warning. */
export function selectionStatus(
  design: OpenDesign,
  isSlow: boolean,
  picking: Picking,
  inspection: CadInspection,
  repair: FaceRepair,
) {
  const { shown, drawing } = design;
  const { title, details } = repairTitle(repair) ?? titleOf(design, picking, inspection);
  const note = modelNote(design, isSlow);
  const modes = inspection.seeThrough ? ["See-through on"] : [];
  const about = [...details, ...modes];
  if (!repair.phase && (!about.length || note !== bodyCount(shown))) about.push(note);
  const preview = repair.drawing;
  const hidden = hiddenNote(
    shown,
    preview ?? drawing,
    preview?.bodies.map(({ id }) => id),
  );
  const text = [...about, hidden].filter(Boolean).join(" · ");
  return html`
    <p class="cad-editor-selection" role="status" aria-label="Selection">${title}</p>
    <p class="cad-editor-note cad-editor-about">${text}</p>`;
}

function repairTitle(repair: FaceRepair) {
  const offer = repair.offer;
  if (!repair.phase || !offer) return undefined;
  const prompt = { preparing: "Preparing faces", choosing: "Click a flat face", applying: "Replacing face" }[
    repair.phase
  ];
  return {
    title: `Choose a face for ${offer.name}`,
    details: repair.phase === "applying" ? [prompt] : [prompt, "Esc cancels"],
  };
}
