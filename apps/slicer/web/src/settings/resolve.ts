import type { EngineChoices } from "../availability/preferences";
import { resolveLocalGrant } from "../local/jobs";
import { describeLocal } from "../local/plate";
import type { EditorPlateId } from "../open/editor-document";
import type { ProcessProjection } from "../open/editor-process";
import type { OpenModel } from "../open/open-model";
import { type Choices, profileVolume } from "../server/choices";
import type { Profile } from "../server/wire";
import type { ReviewedBindings } from "./intent";

interface ServerTarget {
  readonly location: "server";
  readonly choices: Choices;
  readonly profile: Profile;
}

interface BrowserTarget {
  readonly location: "browser";
  readonly choices: EngineChoices;
  readonly bindings?: ReviewedBindings;
}

async function reviewServer(model: OpenModel, plate: EditorPlateId, target: ServerTarget, signal: AbortSignal) {
  const review = target.choices.review(plate, target.profile, signal);
  if (review.status === "refused") return review;
  // Use the same local export checks as consented upload. Never retain or send the bytes here.
  const prepared = await model.preparePlate(plate, signal, profileVolume(review.profile));
  if (!review.current()) return { status: "refused", reason: "stale" } as const;
  if (prepared?.status !== "ready") return { status: "refused", reason: prepared?.status ?? "unavailable" } as const;
  return review;
}

/** Explicit settings inspection, not picker discovery, consent, or permission to start a job. */
export async function reviewPlateSettings(
  model: OpenModel,
  plate: EditorPlateId,
  target: BrowserTarget | ServerTarget,
  cancel: AbortSignal,
) {
  if (target.location === "browser") return reviewBrowser(model, plate, target, cancel);
  if (cancel.aborted) return { status: "refused", reason: "cancelled" } as const;
  const revision = model.plans.untilEdited(plate);
  if (!revision) return { status: "refused", reason: "selection" } as const;
  const review = await reviewServer(model, plate, target, AbortSignal.any([revision, cancel]));
  return cancel.aborted ? ({ status: "refused", reason: "cancelled" } as const) : review;
}

export async function reviewBrowser(
  model: OpenModel,
  plate: EditorPlateId,
  target: BrowserTarget,
  cancel: AbortSignal,
  projection?: ProcessProjection,
) {
  if (cancel.aborted) return { status: "refused", reason: "cancelled" } as const;
  const revision = model.plans.untilEdited(plate);
  if (!revision) return { status: "refused", reason: "selection" } as const;
  const { choices, bindings } = target;
  if (choices.status !== "ready") return { status: "refused", reason: "unavailable" } as const;
  const resolved = resolveLocalGrant(model, plate, choices);
  if (resolved.status === "refused") return resolved;
  const { grant, lifetime } = resolved;
  const entry = await describeLocal(grant.engine);
  if (entry.status === "refused") return entry;
  if (revision.aborted) return { status: "refused", reason: "stale" } as const;
  return entry.review(
    model.plans,
    plate,
    {
      lifetime,
      cancel,
      availability: choices.availability,
      source: grant.source,
      timeoutMs: grant.timeoutMs,
      ...(projection && { projection }),
    },
    bindings,
  );
}
