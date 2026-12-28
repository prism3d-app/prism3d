import type { RequestContext } from "@prism3d/shared/runtime";

/** Carry placement lifetime through both direct port work and runtime transport. */
export function deviceRequest(context: RequestContext, lifetime: AbortSignal): RequestContext {
  const signal = AbortSignal.any([context.signal, lifetime]);
  signal.throwIfAborted();
  return {
    session: context.session,
    signal,
    request: (path, init) =>
      context.request(path, {
        ...init,
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      }),
  };
}

// Browser projections of devices_v1. The Host owns credentials and registry
// identity; a consumer receives only a reviewed Target and display evidence.
export type Capability = "temperature" | "humidity" | "power" | "energy" | "switch";
export type Owner = "filament" | "printers";
export type ResourceId = string;
export type Revision = string;
export type SourceId = string;

export interface Endpoint {
  readonly source: SourceId;
  readonly generation: string;
  readonly device: string;
  readonly capability: Capability;
  readonly channel: string;
}

export interface Target {
  readonly endpoint: Endpoint;
  readonly revision: Revision;
}

export function sameDevice(a: Endpoint, b: Endpoint) {
  return a.source === b.source && a.generation === b.generation && a.device === b.device;
}

export interface Candidate {
  readonly target: Target;
  readonly label: string;
  readonly sourceLabel: string;
  readonly reading: string;
  /** Advisory only. Choosing one requires its own discovery. */
  readonly possibleDuplicates: readonly SourceId[];
}

export interface Assignment {
  readonly endpoint: Endpoint;
  readonly revision: Revision;
  readonly label: string;
  readonly sourceLabel: string;
  readonly state: "fresh" | "waiting" | "stale" | "missing" | "unavailable" | "conflict";
  readonly reading: string | null;
}

export interface Destination {
  readonly id: ResourceId;
  readonly name: string;
  readonly kind: "storage" | "dryer" | "printer";
  readonly assignments: readonly Assignment[];
}

export interface BindingEdit {
  readonly resource: ResourceId;
  readonly capability: Capability;
  readonly expected: Revision | null;
  readonly selection: Target | null;
}

export type Problem = "denied" | "changed" | "unavailable" | "ambiguous" | "conflict" | "uncertain" | "invalid";
export type Answer<T> = { readonly data: T } | { readonly error: Problem };

export interface BindingPort {
  readonly list: (context: RequestContext) => Promise<Answer<readonly Destination[]>>;
  readonly edit: (edit: BindingEdit, context: RequestContext) => Promise<Answer<null>>;
  /** Opt in only with an atomic compare-and-detach for all displayed assignments. */
  readonly detachGroup?: (edits: readonly BindingEdit[], context: RequestContext) => Promise<Answer<null>>;
}

export type Provider = "Home Assistant" | "Tasmota" | "MQTT" | "ESPHome" | "Matter" | "HomeKit";
export interface Connection {
  readonly source: SourceId;
  readonly revision: Revision;
  readonly generation: string;
  readonly provider: Provider;
  readonly name: string;
  readonly state: "connected" | "unavailable" | "conflict" | "missing" | "stale";
  readonly checked: string | null;
}

export type Enrollment =
  | { provider: "Tasmota"; name: string; address: string; mac: string; password: string; dedicated: boolean }
  | { provider: "ESPHome"; name: string; address: string; mac: string; key: string }
  | {
      provider: "MQTT";
      name: string;
      address: string;
      username: string;
      password: string;
      certificate: string;
      prefix: string;
      availability: string;
      topic: string;
      measurement: Exclude<Capability, "switch">;
    }
  | { provider: "Matter"; name: string; code: string; endpoint: string; dedicated: boolean }
  | { provider: "HomeKit"; name: string; address: string; port: string; code: string };

/** The Host keeps the probed descriptors and keys privately until confirmation or expiry. */
export interface SensorReview {
  readonly probe: Revision;
  readonly sensors: readonly { id: string; label: string; capability: Exclude<Capability, "switch"> }[];
}

export interface DeviceSettings {
  readonly providers: readonly Provider[];
  readonly connections: (context: RequestContext) => Promise<Answer<readonly Connection[]>>;
  readonly enroll: (input: Enrollment, context: RequestContext) => Promise<Answer<SensorReview | null>>;
  readonly confirmSensors: (
    probe: Revision,
    sensors: readonly string[],
    context: RequestContext,
  ) => Promise<Answer<null>>;
  readonly discover: (connection: Connection, context: RequestContext) => Promise<Answer<readonly Candidate[]>>;
  readonly owners: Partial<Record<Owner, BindingPort>>;
}

export interface Link {
  readonly destination: Destination;
  readonly assignments: readonly Assignment[];
}

/** Movement between Devices and a published owner, never a command grant. */
export interface BindingFlow {
  readonly candidate: Candidate | undefined;
  readonly link: Link | undefined;
  readonly open: (owner: Owner, link: Link) => void;
  readonly change: (owner: Owner, link: Link) => void;
  readonly done: () => void;
  readonly deny: () => void;
}
