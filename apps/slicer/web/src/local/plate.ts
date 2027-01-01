import type { SlicePin } from "@prism3d/extensions/slicer";
import { createClient, type EngineSource, type JobOptions, SliceError } from "@prism3d/slicer-sdk";
import { type EngineDescription, PlateError, prepareRequest, RecipeError } from "@prism3d/slicer-sdk/protocol";
import { type Availability, browserPicker } from "../availability/picker";
import type { EditorPlateId } from "../open/editor-document";
import { selectionKey } from "../open/editor-plan";
import type { ProcessProjection } from "../open/editor-process";
import type { Input, Overrides } from "../open/plate-input";
import type { PlatePlans, Selection } from "../open/plate-plans";
import { engineVolume } from "../physical-target/reference-volume";
import type { ReviewedBindings } from "../settings/intent";
import { browserReview, localTargets } from "../settings/review";
import { identify } from "./selection";

type ReviewJob = LocalJob & { readonly projection?: ProcessProjection };

function refused<T extends string>(reason: T) {
  return { status: "refused", reason } as const;
}

/** Trusted metadata only. Neither the document nor this projection authorizes execution. */
export async function describeLocal(engine: EngineDescription) {
  try {
    const listed = await prepareRequest('{"protocol":1,"id":"list","op":"describe"}', engine);
    if (listed.op !== "describe") throw new Error("Unexpected SDK operation");
    const identity = await identify(listed.description.selection);
    if (identity.status === "refused") return identity;
    const { description } = listed;
    const candidate = (options: LocalJob) => {
      if (!options.lifetime) return refused("access-lost");
      const access = AbortSignal.any([options.lifetime, options.cancel]);
      if (access.aborted) return interrupted(options);
      const entry = { ...identity, engine: description, access };
      return restriction(entry, options) ?? entry;
    };
    return {
      ...identity,
      settings: structuredClone(description.settings),
      async review(plans: PlatePlans, plate: EditorPlateId, options: ReviewJob, bindings?: ReviewedBindings) {
        const entry = candidate(options);
        if (entry.status === "refused") return entry;
        if (bindings && selectionKey(bindings.selection) !== selectionKey(identity.selection))
          return refused("selection");
        return inspect(plans, plate, entry, options, structuredClone(bindings?.fields ?? []));
      },
      async slice(plans: PlatePlans, plate: EditorPlateId, options: LocalJob) {
        const entry = candidate(options);
        return entry.status === "refused" ? entry : execute(plans, plate, entry, options);
      },
    };
  } catch (error) {
    return refused(error instanceof RecipeError ? "selection" : "unavailable");
  }
}

export interface LocalJob extends Pick<JobOptions, "timeoutMs" | "onEvent"> {
  /** Session and host grant lifetime, independent of cancellation of this one slice. */
  readonly lifetime: AbortSignal | null;
  readonly cancel: AbortSignal;
  /** No current preference or host metadata is different from choosing no engines. */
  readonly availability: () => Availability | undefined;
  /** Trusted host only: recheck eligibility and verify assets on each access, including cache hits. */
  readonly source: (pin: SlicePin) => EngineSource;
}

function invalidPlate(error: unknown) {
  if (error instanceof SliceError && error.reason === "timeout") return refused("timeout");
  if (!(error instanceof PlateError)) throw error;
  if (error.reason === "limit") return refused("too-large");
  if (error.reason === "invalid-geometry") return refused("geometry");
  if (error.reason === "invalid-material") return refused("material");
  if (error.reason === "invalid-profile") return refused("invalid-profile");
  return { ...refused("settings"), at: error.at };
}

interface Candidate {
  readonly engine: EngineDescription;
  readonly selection: Selection;
  readonly pin: SlicePin;
  readonly access: AbortSignal;
}

type Client = ReturnType<typeof createClient>;

function restriction({ selection, engine }: Candidate, options: LocalJob) {
  let availability: Availability | undefined;
  try {
    availability = options.availability();
  } catch {
    return refused("unavailable");
  }
  if (!availability) return refused("unavailable");
  const { decision } = browserPicker({
    ...availability,
    target: engine.selection.target,
    saved: selection,
    preferred: null,
  });
  return decision.status === "refused" ? decision : undefined;
}

// Both SDK operations can suspend before requesting assets. Keep the first refusal
// for the caller even when the SDK or plate validation reports a generic failure.
function checkedClient(candidate: Candidate, options: LocalJob) {
  let blocked: ReturnType<typeof restriction>;
  function check(discard?: () => void) {
    blocked ??= restriction(candidate, options);
    if (!blocked) return;
    discard?.();
    throw new SliceError("cancelled");
  }
  const client = createClient(candidate.engine, {
    profiles(selected, signal) {
      check();
      return options.source(candidate.pin).profiles(selected, signal);
    },
    async worker(selected, signal) {
      check();
      const channel = await options.source(candidate.pin).worker(selected, signal);
      check(() => channel.terminate());
      return channel;
    },
  });
  return {
    refusal: () => blocked,
    async request(...args: Parameters<Client["request"]>) {
      const response = await client.request(...args);
      if (response.op === "slice") check(() => response.file.dispose());
      return response;
    },
  };
}

function adapter({ engine, selection, access }: Candidate, client: Client, timeoutMs: number) {
  const { features, tools, maxInputBytes } = engine;
  return {
    selection,
    volume: engineVolume(engine.selection.target.printer, engine.selection.target.nozzleMicrons),
    limits: { features, tools, maxInputBytes },
    settings: engine.settings,
    async validate(input: Input, overrides: Overrides, revision: AbortSignal) {
      const signal = AbortSignal.any([revision, access]);
      const plate: unknown = JSON.parse(input.plate);
      const request = { protocol: 1, id: crypto.randomUUID(), plate, overrides };
      const control = JSON.stringify({ ...request, op: "validate", selection: engine.selection });
      const job = { signal, meshes: input.meshes, timeoutMs };
      try {
        const response = await client.request(control, job);
        if (response.op !== "validate") throw new Error("Unexpected SDK operation");
        const { settings, recipe } = response;
        return { status: "ready" as const, checked: { request, recipe, job, settings } };
      } catch (error) {
        return invalidPlate(error);
      }
    },
  };
}

async function inspect(
  plans: PlatePlans,
  plate: EditorPlateId,
  candidate: Candidate,
  options: ReviewJob,
  bindings: ReviewedBindings["fields"],
) {
  const { access, engine } = candidate;
  const client = checkedClient(candidate, options);
  const local = adapter(candidate, client, options.timeoutMs);
  const prepared = await plans.inspect(plate, local, access, options.projection);
  if (access.aborted) return interrupted(options);
  if (prepared.status === "refused") return client.refusal() ?? prepared;
  const blocked = restriction(candidate, options);
  if (blocked) return blocked;
  const { request, settings, recipe } = prepared.checked;
  const { current: unchanged, selection } = prepared;
  const current = () => unchanged() && !access.aborted && !restriction(candidate, options);
  const context = {
    settings,
    overrides: request.overrides,
    targets: localTargets(request.plate),
    plateEdits: prepared.plateEdits,
    local: engine.features.includes("localSettings"),
  };
  return { ...browserReview(plate, context, engine.settings, bindings, current), recipe, selection };
}

function interrupted({ lifetime }: LocalJob) {
  return refused(lifetime?.aborted ? "access-lost" : "cancelled");
}

type Reply = Awaited<ReturnType<Client["request"]>>;

interface Origin {
  readonly plans: PlatePlans;
  readonly plate: EditorPlateId;
  readonly current: () => boolean;
  readonly signal: AbortSignal;
}

export type LocalSlice = Extract<ReturnType<typeof accept>, { status: "complete" }>;

function accept(response: Reply, { plans, plate, current, signal }: Origin, options: LocalJob) {
  if (response.op !== "slice") throw new Error("Unexpected SDK operation");
  try {
    if (!current()) return refused("stale");
    if (signal.aborted) return interrupted(options);
    const { result, estimates, file } = response;
    const complete = Object.freeze({
      status: "complete",
      result,
      estimates,
      file: file.download(),
      signal,
      // A copy with another Blob is not the SDK completion, even if its recipe matches.
      belongsTo(owner: PlatePlans, id: EditorPlateId): boolean {
        return this === complete && owner === plans && id === plate;
      },
      current: () => !signal.aborted && current(),
    });
    return complete;
  } finally {
    response.file.dispose();
  }
}

function failure(error: unknown) {
  if (error instanceof PlateError) return refused(error.reason);
  if (!(error instanceof SliceError)) return refused("unavailable");
  if (error.diagnostic) return { ...refused(error.reason), diagnostic: error.diagnostic };
  return refused(error.reason);
}

// Begin preparation synchronously so an older click cannot supersede a newer edit or request.
async function execute(plans: PlatePlans, plate: EditorPlateId, candidate: Candidate, options: LocalJob) {
  const { onEvent, timeoutMs } = options;
  const { access } = candidate;
  const client = checkedClient(candidate, options);
  const prepared = await plans.prepare(plate, adapter(candidate, client, timeoutMs), access);
  if (prepared.status === "refused") return access.aborted ? interrupted(options) : (client.refusal() ?? prepared);
  const { request, recipe, job } = prepared.checked;
  const slice = JSON.stringify({ ...request, id: crypto.randomUUID(), op: "slice", recipe });
  try {
    const response = await client.request(slice, onEvent ? { ...job, onEvent } : job);
    return accept(response, { plans, plate, current: prepared.current, signal: job.signal }, options);
  } catch (error) {
    if (!prepared.current()) return refused("stale");
    if (access.aborted) return interrupted(options);
    return client.refusal() ?? failure(error);
  }
}
