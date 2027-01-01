import type { SlicePin } from "@prism3d/extensions/slicer";
import { createClient, type EngineSource, type JobOptions, SliceError } from "@prism3d/slicer-sdk";
import {
  type EngineDescription,
  PlateError,
  prepareRequest,
  RecipeError,
  type ResolvedSelection,
} from "@prism3d/slicer-sdk/protocol";
import { type Availability, browserPicker } from "../availability/picker";
import type { EditorPlateId } from "../open/editor-document";
import type { Input, Overrides } from "../open/plate-input";
import type { PlatePlans, Selection } from "../open/plate-plans";
import { engineVolume } from "../physical-target/reference-volume";

async function digest(value: unknown) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function refused<T extends string>(reason: T) {
  return { status: "refused", reason } as const;
}

// The verifier's combination excludes the build to avoid a circular manifest digest.
// The editor key must include it: even an adapter-only update invalidates a plate.
async function identify(selected: ResolvedSelection) {
  const { build, distribution, profiles, target, format } = selected;
  if (build.runtime !== "slice-v1") return refused("selection");
  const pin: SlicePin = {
    id: build.packageId,
    version: build.packageVersion,
    sha256: build.manifestSha256,
    runtime: build.runtime,
    adapterSha256: build.adapterSha256,
    artifactSha256: build.artifactSha256,
    distributionId: distribution.id,
    catalogSha256: profiles.catalogSha256,
    combinationSha256: await digest([distribution, profiles, target, format]),
  };
  const selection = { distributionId: distribution.id, key: await digest(selected), slots: profiles.filaments.length };
  return { status: "ready", pin: Object.freeze(pin), selection: Object.freeze(selection) } as const;
}

/** Trusted metadata only. Neither the document nor this projection authorizes execution. */
export async function describeLocal(engine: EngineDescription) {
  try {
    const listed = await prepareRequest('{"protocol":1,"id":"list","op":"describe"}', engine);
    if (listed.op !== "describe") throw new Error("Unexpected SDK operation");
    const identity = await identify(listed.description.selection);
    if (identity.status === "refused") return identity;
    const { description } = listed;
    return {
      ...identity,
      settings: structuredClone(description.settings),
      async slice(plans: PlatePlans, plate: EditorPlateId, options: LocalJob) {
        const { lifetime, cancel } = options;
        if (!lifetime) return refused("access-lost");
        const access = AbortSignal.any([lifetime, cancel]);
        if (access.aborted) return interrupted(options);
        const candidate = { ...identity, engine: description, access };
        const blocked = restriction(candidate, options);
        if (blocked) return blocked;
        return execute(plans, plate, candidate, options);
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
        const slice = JSON.stringify({ ...request, id: crypto.randomUUID(), op: "slice", recipe: response.recipe });
        return { status: "ready" as const, checked: { slice, job } };
      } catch (error) {
        return invalidPlate(error);
      }
    },
  };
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
  const { slice, job } = prepared.checked;
  try {
    const response = await client.request(slice, onEvent ? { ...job, onEvent } : job);
    return accept(response, { plans, plate, current: prepared.current, signal: job.signal }, options);
  } catch (error) {
    if (!prepared.current()) return refused("stale");
    if (access.aborted) return interrupted(options);
    return client.refusal() ?? failure(error);
  }
}
