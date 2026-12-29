import { isRecord } from "@prism3d/shared/cad/shape";

export type Server = "orca_slicer" | "bambu_studio" | "prusa_slicer";
export type Maker = "other" | "bambu_lab" | "prusa";
export type Encoding = "stl" | "three_mf";
export type Format = "gcode" | "bgcode" | "sliced_three_mf";
export type JobId = string;
export type PlateId = string;
export type Checksum = readonly number[];

export interface Profile {
  readonly server: Server;
  readonly version: string;
  readonly target: { readonly maker: Maker; readonly model: string; readonly nozzle_microns: number };
  readonly settings: {
    readonly slicer: Server;
    readonly profiles: {
      readonly printer: string;
      readonly process: string;
      readonly filaments: readonly string[];
      readonly overrides: Readonly<Record<string, string>>;
    };
  };
}

export type Source =
  | { readonly device: string }
  | { readonly library: { readonly project: string; readonly file: string; readonly revision: string } };

interface Notice {
  readonly level: "note" | "warning";
  readonly text: string;
}

export interface ResultFile {
  readonly checksum: Checksum;
  readonly size: number;
  readonly format: Format;
  readonly messages: readonly Notice[];
}

type State =
  | { readonly status: "waiting" }
  | { readonly status: "running"; readonly progress: number }
  | { readonly status: "sliced"; readonly result: ResultFile }
  | { readonly status: "failed"; readonly reason: string }
  | { readonly status: "cancelled" | "unavailable" };

export interface Job {
  readonly id: JobId;
  readonly attempt: string;
  readonly server: Server;
  readonly version: string;
  readonly state: State;
}

export function jobInProgress(job: Job) {
  return job.state.status === "waiting" || job.state.status === "running";
}

export const serverName: Readonly<Record<Server, string>> = {
  orca_slicer: "OrcaSlicer",
  bambu_studio: "Bambu Studio",
  prusa_slicer: "PrusaSlicer",
};

function server(value: unknown): value is Server {
  return value === "orca_slicer" || value === "bambu_studio" || value === "prusa_slicer";
}

function maker(value: unknown): value is Maker {
  return value === "other" || value === "bambu_lab" || value === "prusa";
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function uuid(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
}

function target(value: unknown): value is Profile["target"] {
  if (!isRecord(value)) return false;
  const { maker: brand, model, nozzle_microns: nozzle } = value;
  return maker(brand) && text(model) && integer(nozzle) && nozzle > 0;
}

function settings(value: unknown, selected: Server): value is Profile["settings"] {
  if (!isRecord(value) || value["slicer"] !== selected || !isRecord(value["profiles"])) return false;
  const { printer, process, filaments, overrides } = value["profiles"];
  return (
    text(printer) &&
    text(process) &&
    Array.isArray(filaments) &&
    filaments.length >= 1 &&
    filaments.length <= 16 &&
    filaments.every(text) &&
    isRecord(overrides) &&
    Object.values(overrides).every((item) => typeof item === "string")
  );
}

function profile(value: unknown): value is Profile {
  if (!isRecord(value)) return false;
  const { server: selected, version, target: printer, settings: native } = value;
  return server(selected) && text(version) && target(printer) && settings(native, selected);
}

export function readProfiles(value: unknown): readonly Profile[] | undefined {
  return Array.isArray(value) && value.every(profile) ? value : undefined;
}

function notice(value: unknown): value is Notice {
  return (
    isRecord(value) && (value["level"] === "note" || value["level"] === "warning") && typeof value["text"] === "string"
  );
}

function resultFile(value: unknown): ResultFile | undefined {
  if (!isRecord(value) || !isRecord(value["summary"])) return;
  const { checksum, size } = value;
  const { format, messages } = value["summary"];
  if (
    !integer(size) ||
    size === 0 ||
    !Array.isArray(checksum) ||
    checksum.length !== 32 ||
    !checksum.every((byte: unknown) => integer(byte) && byte <= 255) ||
    (format !== "gcode" && format !== "bgcode" && format !== "sliced_three_mf") ||
    !Array.isArray(messages) ||
    !messages.every(notice)
  ) {
    return;
  }
  return { size, checksum, format, messages };
}

function state(value: unknown): State | undefined {
  if (value === "waiting" || value === "cancelled") return { status: value };
  if (value === "edited" || value === "superseded" || value === "slice_again") return { status: "unavailable" };
  if (!isRecord(value)) return;
  const { running, sliced, failed } = value;
  if (integer(running) && running <= 100) return { status: "running", progress: running };
  if (typeof failed === "string" || isRecord(failed)) {
    return { status: "failed", reason: typeof failed === "string" ? failed : "unavailable" };
  }
  const result = resultFile(sliced);
  return result && { status: "sliced", result };
}

export function readJob(value: unknown, id: JobId, plate: PlateId): Job | undefined {
  if (!isRecord(value)) return;
  const { request, attempt, server: selected, version, plates } = value;
  if (!isRecord(request) || request["id"] !== id || !uuid(attempt) || !server(selected) || !text(version)) return;
  const reply: unknown =
    Array.isArray(plates) && plates.find((item: unknown) => isRecord(item) && item["id"] === plate);
  const status = isRecord(reply) ? state(reply["state"]) : undefined;
  return status && { id, attempt, server: selected, version, state: status };
}

/** UUID v4 also works on the plain-HTTP Workshop origin. */
export function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
