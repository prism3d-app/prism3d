import type { BrowserSelection } from "@prism3d/shared/runtime";
import type { ResolvedSelection, Setting } from "@prism3d/slicer-sdk/protocol";
import { type Availability, checkSaved } from "../availability/picker";
import { nativeContext } from "../local/selection";
import { selectionKey } from "../open/editor-plan";
import type { PhysicalTargetSelection } from "../physical-target/selection";
import type { ReviewedBindings } from "../settings/intent";
import { selectedNozzle } from "./generic";
import type { Routing } from "./routing";

/** Lightweight trusted release metadata. Never read these pins or tool defaults from a model. */
export interface ProfileOffer extends ReviewedBindings {
  readonly native: ResolvedSelection;
  /** Reviewed declarations for comparison without opening either package. Not an executable grant. */
  readonly rules?: readonly Setting[];
  readonly modelId: string;
  /** Only a reviewed single-material tuple can be compared to a generic editing reference. */
  readonly materialId?: string;
  readonly materials: readonly number[];
  /** Explicitly reviewed slot capabilities for this build, target and ordered filament tuple. */
  readonly routing?: Routing;
  /** The host marks the preferred tuple per model/nozzle, independently of availability. */
  readonly preferred?: boolean;
  readonly application?: string;
}

export interface Option {
  readonly offer: ProfileOffer;
  readonly engine: string;
  readonly reason?: string;
  readonly suggested: boolean;
  readonly source: boolean;
}

export type Axis = "engine" | "machine" | "process" | number;

function mismatch(offer: ProfileOffer, target: PhysicalTargetSelection | null) {
  if (!target) return;
  if (target.modelId !== offer.modelId) return "printer";
  if (!target.nozzleId) return;
  const nozzle = selectedNozzle(target);
  if (nozzle?.diameterMicrons !== offer.native.target.nozzleMicrons) return "nozzle";
  return undefined;
}

function restriction(offer: ProfileOffer, hardware: PhysicalTargetSelection | null, input: Availability) {
  const { selection, native } = offer;
  const decision = checkSaved(input, selection, native.target);
  if (decision.status === "refused") return decision.reason;
  return mismatch(offer, hardware);
}

function fromFile(application: string | undefined, offer: ProfileOffer) {
  const generator = offer.application?.trim().toLowerCase();
  if (!generator || !application) return false;
  const hint = application.trim().toLowerCase();
  return hint.startsWith(generator) && /^(?:[ -]\d.*)?$/.test(hint.slice(generator.length));
}

export function optionsFor(
  offers: readonly ProfileOffer[],
  input: Availability,
  target: PhysicalTargetSelection | null,
  saved: BrowserSelection | null,
  application?: string,
): Option[] {
  return offers
    .map((offer) => {
      const { distributionId } = offer.selection;
      const reason = restriction(offer, target, input);
      return {
        offer,
        engine: input.distributions.get(distributionId)?.name ?? distributionId,
        ...(reason && { reason }),
        suggested: !saved && !!offer.preferred && !mismatch(offer, target),
        source: !saved && !reason && fromFile(application, offer),
      };
    })
    .sort((a, b) => Number(b.suggested) - Number(a.suggested));
}

export function exact(options: readonly Option[], selection: BrowserSelection | null) {
  return selection && options.find(({ offer }) => selectionKey(selection) === selectionKey(offer.selection));
}

function samePreset(a: ResolvedSelection["profiles"]["machine"], b: ResolvedSelection["profiles"]["machine"]) {
  return a.id === b.id && a.sha256 === b.sha256;
}

export function sameBuild(a: ProfileOffer, b: ProfileOffer) {
  return nativeContext(a.native) === nativeContext(b.native);
}

/** A process or slot picker may only vary that axis. Never construct a new tuple from individual IDs. */
export function matchesAxis(axis: Axis, current: ProfileOffer, next: ProfileOffer) {
  if (axis === "engine") return true;
  if (axis === "machine") return current.selection.distributionId === next.selection.distributionId;
  if (!sameBuild(current, next)) return false;
  const a = current.native.profiles;
  const b = next.native.profiles;
  if (!samePreset(a.machine, b.machine) || a.filaments.length !== b.filaments.length) return false;
  if (axis !== "process" && !samePreset(a.process, b.process)) return false;
  return a.filaments.every((pin, index) => {
    const other = b.filaments[index];
    return index === axis || (!!other && samePreset(pin, other));
  });
}

export function optionName({ offer, engine }: Option, axis: Axis) {
  const { profiles, distribution, build } = offer.native;
  if (axis === "process") return profiles.process.id;
  if (axis === "machine") return profiles.machine.id;
  if (axis === "engine") return `${engine} ${distribution.release} · ${build.packageVersion}`;
  return profiles.filaments[axis]?.id;
}
