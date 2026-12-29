import { isRecord, isText, oneOf, readShape } from "@prism3d/shared/cad/shape";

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
  readonly preview: "orca_u1_deposition" | null;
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

interface Material {
  readonly total_milligrams: number | null;
  readonly support_milligrams: number | null;
  readonly purge_milligrams: number | null;
}

interface Estimates {
  readonly print_seconds: number | null;
  readonly filaments: readonly Material[];
}

export interface ResultFile {
  readonly checksum: Checksum;
  readonly size: number;
  readonly format: Format;
  readonly messages: readonly Notice[];
  readonly estimates?: Estimates;
}

export type JobState =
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
  readonly inputChecksum?: Checksum;
  readonly expiresAt?: number;
  readonly state: JobState;
}

export function jobInProgress(job: Job) {
  return job.state.status === "waiting" || job.state.status === "running";
}

export const serverName: Readonly<Record<Server, string>> = {
  orca_slicer: "OrcaSlicer",
  bambu_studio: "Bambu Studio",
  prusa_slicer: "PrusaSlicer",
};

const server = oneOf("orca_slicer", "bambu_studio", "prusa_slicer");
const maker = oneOf("other", "bambu_lab", "prusa");
const resultFormat = oneOf("gcode", "bgcode", "sliced_three_mf");
const level = oneOf("note", "warning");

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

function filaments(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 16 && value.every(text);
}

function overrides(value: unknown): value is Readonly<Record<string, string>> {
  return isRecord(value) && Object.values(value).every(isText);
}

const nativeShape = { printer: text, process: text, filaments, overrides };

function settings(value: unknown, selected: Server): value is Profile["settings"] {
  return isRecord(value) && value["slicer"] === selected && readShape(value["profiles"], nativeShape).ok;
}

function profile(value: unknown): value is Profile {
  if (!isRecord(value)) return false;
  const { server: selected, version, preview, target: printer, settings: native } = value;
  const projection = preview === null || (selected === "orca_slicer" && preview === "orca_u1_deposition");
  return projection && server(selected) && text(version) && target(printer) && settings(native, selected);
}

export function readProfiles(value: unknown): readonly Profile[] | undefined {
  return Array.isArray(value) && value.every(profile) ? value : undefined;
}

function notice(value: unknown): value is Notice {
  return isRecord(value) && level(value["level"]) && isText(value["text"]);
}

function digest(value: unknown): value is Checksum {
  return Array.isArray(value) && value.length === 32 && value.every((byte: unknown) => integer(byte) && byte <= 255);
}

function notices(value: unknown): value is readonly Notice[] {
  return Array.isArray(value) && value.every(notice);
}

const optionalInteger = (value: unknown): value is number | null => value === null || integer(value);

function material(value: unknown): value is Material {
  return (
    isRecord(value) &&
    optionalInteger(value["total_milligrams"]) &&
    optionalInteger(value["support_milligrams"]) &&
    optionalInteger(value["purge_milligrams"])
  );
}

function estimates(value: unknown): value is Estimates {
  return (
    isRecord(value) &&
    optionalInteger(value["print_seconds"]) &&
    Array.isArray(value["filaments"]) &&
    value["filaments"].every(material)
  );
}

function resultFile(value: unknown): ResultFile | undefined {
  if (!isRecord(value)) return;
  const { checksum, size } = value;
  if (!integer(size) || size === 0 || !digest(checksum)) return;
  const summary = resultSummary(value["summary"]);
  return summary && { size, checksum, ...summary };
}

function resultSummary(value: unknown): Pick<ResultFile, "format" | "messages" | "estimates"> | undefined {
  if (!isRecord(value)) return;
  const { format, messages, estimates: metrics } = value;
  if (!resultFormat(format) || !notices(messages)) return;
  if (metrics === undefined) return { format, messages };
  return estimates(metrics) ? { format, messages, estimates: metrics } : undefined;
}

const passive = oneOf("waiting", "cancelled");
const absent = oneOf("edited", "superseded", "slice_again");

function failure(value: unknown): string | undefined {
  if (isText(value)) return value;
  return isRecord(value) ? "unavailable" : undefined;
}

function state(value: unknown): JobState | undefined {
  if (passive(value)) return { status: value };
  if (absent(value)) return { status: "unavailable" };
  if (!isRecord(value)) return;
  const { running, sliced, failed } = value;
  if (integer(running) && running <= 100) return { status: "running", progress: running };
  const reason = failure(failed);
  if (reason) return { status: "failed", reason };
  const result = resultFile(sliced);
  return result && { status: "sliced", result };
}

function matchingPlate(plates: unknown, id: PlateId) {
  if (!Array.isArray(plates)) return undefined;
  const matches: readonly unknown[] = plates.filter((item: unknown) => isRecord(item) && item["id"] === id);
  return matches.length === 1 && isRecord(matches[0]) ? matches[0] : undefined;
}

function jobIdentity(value: Record<string, unknown>, id: JobId) {
  const { request, attempt, server: selected, version } = value;
  if (!isRecord(request) || request["id"] !== id || !uuid(attempt) || !server(selected) || !text(version)) return;
  return { id, attempt, server: selected, version };
}

function readJobPlate(plates: unknown, plate: PlateId) {
  const found = matchingPlate(plates, plate);
  if (!found) return;
  const status = state(found["state"]);
  if (!status) return;
  const { checksum } = found;
  if (checksum === undefined) return { state: status };
  return digest(checksum) ? { state: status, inputChecksum: checksum } : undefined;
}

function expiry(value: unknown): { expiresAt?: number } | undefined {
  if (value == null) return {};
  if (typeof value !== "string") return undefined;
  const expiresAt = Date.parse(value);
  return Number.isFinite(expiresAt) ? { expiresAt } : undefined;
}

export function readJob(value: unknown, id: JobId, plate: PlateId): Job | undefined {
  if (!isRecord(value)) return;
  const identity = jobIdentity(value, id);
  const result = readJobPlate(value["plates"], plate);
  const lifecycle = expiry(value["expires"]);
  return identity && result && lifecycle ? { ...identity, ...result, ...lifecycle } : undefined;
}

/** UUID v4 also works on the plain-HTTP Workshop origin. */
export function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
