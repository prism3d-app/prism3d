import { isRecord } from "@prism3d/shared/cad/shape";
import type { SavedRevision } from "@prism3d/shared/library";
import type { Resource } from "@prism3d/shared/runtime";
import type { SliceSaveTarget } from "./save";
import { type Checksum, type Profile, type Server, serverName } from "./wire";

export interface SliceEstimates {
  readonly print_seconds: number | null;
  readonly filaments: readonly { readonly total_milligrams: number | null }[];
}

interface Recipe {
  readonly engine_version: string;
  readonly settings: Profile["settings"];
  readonly target: Profile["target"];
  readonly estimates: SliceEstimates;
  readonly output_sha256: Checksum;
}

export interface PreviousSlice {
  readonly revision_id: string;
  readonly file_name: string;
  readonly revision: number;
  readonly recipe: Recipe;
}

export const hexDigest = (bytes: Checksum) => bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");

function natural(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function digest(value: unknown): value is Checksum {
  return Array.isArray(value) && value.length === 32 && value.every((byte: unknown) => natural(byte) && byte <= 255);
}

function nullableCount(value: unknown): value is number | null {
  return value === null || natural(value);
}

export function readEstimates(value: unknown): SliceEstimates | undefined {
  if (!isRecord(value)) return undefined;
  const { print_seconds, filaments } = value;
  if (!nullableCount(print_seconds) || !Array.isArray(filaments) || filaments.length > 16) return undefined;
  const materials: SliceEstimates["filaments"][number][] = [];
  for (const item of filaments as unknown[]) {
    if (!isRecord(item) || !nullableCount(item["total_milligrams"])) return undefined;
    materials.push({ total_milligrams: item["total_milligrams"] });
  }
  return { print_seconds, filaments: materials };
}

function server(value: unknown): value is Server {
  return typeof value === "string" && Object.hasOwn(serverName, value);
}

const strings = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
const overrides = (value: unknown): value is Readonly<Record<string, string>> =>
  isRecord(value) && Object.values(value).every((item) => typeof item === "string");

function native(value: unknown): value is Profile["settings"] {
  if (!isRecord(value) || !server(value["slicer"]) || !isRecord(value["profiles"])) return false;
  const { printer, process, filaments, overrides: settings } = value["profiles"];
  return typeof printer === "string" && typeof process === "string" && strings(filaments) && overrides(settings);
}

function printerTarget(value: unknown): value is Profile["target"] {
  if (!isRecord(value)) return false;
  const { maker, model, nozzle_microns } = value;
  return (
    (maker === "prusa" || maker === "bambu_lab" || maker === "other") &&
    typeof model === "string" &&
    natural(nozzle_microns)
  );
}

function recipe(value: unknown): Recipe | undefined {
  if (!isRecord(value)) return undefined;
  const { engine_version, settings, target, output_sha256 } = value;
  const estimates = readEstimates(value["estimates"]);
  if (
    typeof engine_version !== "string" ||
    !native(settings) ||
    !printerTarget(target) ||
    !digest(output_sha256) ||
    !estimates
  ) {
    return undefined;
  }
  return { engine_version, settings, target, output_sha256, estimates };
}

function previous(value: unknown): PreviousSlice {
  if (!isRecord(value)) throw new Error("Invalid slice history");
  const { revision_id, file_name, revision } = value;
  const facts = recipe(value["recipe"]);
  if (typeof revision_id !== "string" || typeof file_name !== "string" || !natural(revision) || !facts) {
    throw new Error("Invalid slice history");
  }
  return { revision_id, file_name, revision, recipe: facts };
}

export function sliceHistory(
  source: SavedRevision,
  plate: SliceSaveTarget,
): Resource<readonly PreviousSlice[]> | undefined {
  if (!plate.inputChecksum || !plate.result) return undefined;
  const input_sha256 = hexDigest(plate.inputChecksum);
  const args = { input_sha256, number: String(plate.number), format: plate.result.format };
  const { projectId, revisionId } = source;
  const path = `library/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(revisionId)}/server-slice-history`;
  return {
    owner: { id: "projects" },
    key: ["slice-history", projectId, revisionId, args],
    staleTime: 0,
    oneVisit: true,
    async read({ request }) {
      const response = await request(`${path}?${new URLSearchParams(args)}`, { redirect: "error" });
      if (!response.ok) throw new Error("Could not read slice history");
      const value: unknown = await response.json();
      if (!isRecord(value) || !Array.isArray(value["previous"]) || value["previous"].length > 12) {
        throw new Error("Invalid slice history");
      }
      return value["previous"].map(previous);
    },
  };
}

const version = (value: string) => value.split("+", 1)[0];
const engine = (settings: Profile["settings"], build: string) => `${serverName[settings.slicer]} ${version(build)}`;
const printer = (info: Profile["target"]) => `${info.model} · ${info.nozzle_microns / 1_000} mm`;

function duration(value: number | null | undefined) {
  if (value == null) return "Not reported";
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  return [hours > 0 && `${hours} h`, minutes > 0 && `${minutes} min`, `${value % 60} s`].filter(Boolean).join(" ");
}

const grams = (value: number | null | undefined) => (value == null ? "Not reported" : `${value / 1_000} g`);

export function sliceDifferences(before: Recipe, after: SliceSaveTarget, estimates?: SliceEstimates) {
  const was = before.settings.profiles;
  const now = after.profile.settings.profiles;
  const overrides = new Set([...Object.keys(was.overrides), ...Object.keys(now.overrides)]);
  const overridesChanged = [...overrides].sort().flatMap((key) => {
    const oldValue = was.overrides[key] ?? "Default";
    const newValue = now.overrides[key] ?? "Default";
    return oldValue === newValue ? [] : [{ label: key, before: oldValue, after: newValue }];
  });
  return [
    {
      label: "Slicer",
      before: engine(before.settings, before.engine_version),
      after: engine(after.profile.settings, after.version),
    },
    { label: "Engine build", before: before.engine_version, after: after.version },
    { label: "Printer", before: printer(before.target), after: printer(after.profile.target) },
    { label: "Printer profile", before: was.printer, after: now.printer },
    { label: "Process profile", before: was.process, after: now.process },
    { label: "Filament profiles", before: was.filaments.join(", "), after: now.filaments.join(", ") },
    ...overridesChanged,
    {
      label: "Estimated time",
      before: duration(before.estimates.print_seconds),
      after: duration(estimates?.print_seconds),
    },
    ...Array.from(
      { length: Math.max(before.estimates.filaments.length, estimates?.filaments.length ?? 0) },
      (_, i) => ({
        label: `Filament ${i + 1}`,
        before: grams(before.estimates.filaments[i]?.total_milligrams),
        after: grams(estimates?.filaments[i]?.total_milligrams),
      }),
    ),
    {
      label: "SHA-256",
      before: hexDigest(before.output_sha256),
      after: after.result ? hexDigest(after.result.checksum) : "Not reported",
    },
  ];
}

export function previousVersionWarning(before: Recipe, offers: readonly Profile[]) {
  const found = offers.some(
    ({ server, version }) => server === before.settings.slicer && version === before.engine_version,
  );
  return found
    ? undefined
    : `${engine(before.settings, before.engine_version)} is not offered by this server. You can’t reproduce that slice here with the current catalog.`;
}
