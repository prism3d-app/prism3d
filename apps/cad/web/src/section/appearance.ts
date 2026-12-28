import type { Mesh } from "@prism3d/shared/cad/result";
import type { ClipPlane, Stroke, ViewAppearance } from "@prism3d/shared/viewport";
import type { Model } from "../select/parts";
import { sectionCap } from "./cap";
import { planeOf, type Section } from "./plane";

interface CapModel {
  readonly caps: readonly Mesh[];
  readonly outlines: readonly Stroke[];
}

export interface InspectionAppearance extends ViewAppearance {
  readonly caps?: readonly Mesh[];
  readonly outlines?: readonly Stroke[];
}

const CUT_EDGE = [0.64, 0.92, 1] as const;
const NO_CAPS: CapModel = { caps: [], outlines: [] };

/** Section cuts only what the CAD draw store is showing; visibility never becomes a second model. */
export class InspectionDrawing {
  #lastModels: readonly Model[] | undefined;
  #lastSection: Section | undefined;
  #lastSee = false;
  #last: InspectionAppearance = {};
  #caps = NO_CAPS;

  show(models: readonly Model[], section: Section | undefined, seeThrough: boolean): InspectionAppearance {
    if (this.#lastModels === models && this.#lastSection === section && this.#lastSee === seeThrough) return this.#last;
    this.#last = this.#make(models, section, seeThrough);
    this.#lastModels = models;
    this.#lastSection = section;
    this.#lastSee = seeThrough;
    return this.#last;
  }

  #make(models: readonly Model[], section: Section | undefined, seeThrough: boolean): InspectionAppearance {
    const clip = section && planeOf(section);
    if (!clip) {
      this.#caps = NO_CAPS;
      return { seeThrough };
    }
    const sameCut =
      models === this.#lastModels &&
      this.#lastSection?.anchor === section?.anchor &&
      this.#lastSection?.distance === section?.distance;
    if (!sameCut) this.#caps = cutModels(models, clip);
    return { clip, seeThrough, ...this.#caps };
  }
}

function cutModels(models: readonly Model[], clip: ClipPlane): CapModel {
  const caps: Mesh[] = [];
  const outlines: Stroke[] = [];
  for (const model of models) {
    if (model.isHidden) continue;
    const cut = sectionCap(model.mesh, clip);
    if (!cut) continue;
    caps.push(cut.mesh);
    outlines.push({ points: cut.outline, width: 2.5, color: CUT_EDGE });
  }
  return { caps, outlines };
}
