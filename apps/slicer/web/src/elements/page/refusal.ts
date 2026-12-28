import { html, type TemplateResult } from "lit";
import type { OpenResult } from "../../open/open-model";
import type { ToolpathResult } from "../../toolpath/format";

type Refused = Exclude<OpenResult, { status: "ready" } | ToolpathResult>;

interface Card {
  readonly title?: string;
  readonly detail: string | TemplateResult;
}

const tooLarge = {
  title: "File is too large",
  detail: "The model exceeds the safe limit for this window. Export fewer plates or simplify the mesh, then try again.",
};

const saveAgain = {
  detail:
    "This design needs to be saved again before it can be sliced. In CAD, choose the file from this device and save it.",
};

const cards: Record<Exclude<Refused["status"], "invalid-solid">, Card> = {
  damaged: {
    title: "File is damaged",
    detail: "The model data is incomplete or damaged. Export a new copy or choose an earlier revision.",
  },
  unsafe: {
    title: "File blocked",
    detail: "The file contains unsafe data. Nothing was opened. Get a fresh export from a trusted source.",
  },
  "too-large": tooLarge,
  capacity: tooLarge,
  unreadable: { detail: "This file couldn’t be read. It may have been moved or its drive disconnected." },
  "library-access": {
    detail: "This revision is no longer available to you, or Library no longer has its original file.",
  },
  "library-unavailable": { detail: "Library couldn’t send this revision. Try again later." },
  "no-solids": {
    detail: "This STEP file has no solid parts. It only contains surfaces or lines, which can’t be printed.",
  },
  "no-result": saveAgain,
  "out-of-date": saveAgain,
  unsupported: { detail: "The slicer can open 3MF, STL, STEP and Prism3D CAD files." },
  failed: { detail: "The slicer couldn’t open this file. Try again." },
  sliced: { detail: "This file is already sliced and has no parts to edit." },
};

export function refusal(result: Refused): Card {
  if (result.status !== "invalid-solid") return cards[result.status];
  return {
    detail: html`“<bdi>${result.name ?? `Part ${result.number}`}</bdi>” couldn’t be turned into a printable shape,
      so the file wasn’t opened. Export it again from the program that made it.`,
  };
}
