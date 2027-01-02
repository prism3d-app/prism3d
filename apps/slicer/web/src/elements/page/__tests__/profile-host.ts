import { type BrowserDistribution, BrowserRuntime, type RuntimeOptions } from "@prism3d/shared/runtime";
import type { EngineDescription, ProfileCatalog } from "@prism3d/slicer-sdk/protocol";
import { description } from "../../../local/__tests__/metadata";
import { describeLocal } from "../../../local/plate";
import { ModelReader } from "../../../open/model-reader";
import { SlicerPage } from "../page";
import type { ProcessCatalog } from "../process-fields";

const profile = "ab123456-1234-4567-8901-123456789abc";
const pin = (id: string, digit = "a") => ({ id, sha256: digit.repeat(64) });

export async function offer(process: string, id = "one", filament = "PLA", nozzleMicrons = 400, digest = "a") {
  const base = description.selection;
  const profiles = {
    ...base.profiles,
    distributionId: id,
    machine: pin("A1 machine"),
    process: pin(process, digest),
    filaments: [pin(filament)],
  };
  const engine: EngineDescription = {
    ...description,
    settings: [
      { scope: "process", key: "walls", type: "number", min: 1, max: 6, unit: "count" },
      {
        scope: "process",
        key: id === "one" ? "outer" : "external",
        type: "number",
        min: 0,
        max: 1,
        unit: "mm",
        default: 0,
      },
    ],
    features: ["localSettings"],
    maxInputBytes: 4096,
    selection: {
      ...base,
      profiles,
      distribution: { ...base.distribution, id },
      target: { printer: "A1", nozzleMicrons },
    },
  };
  const entry = await describeLocal(engine);
  if (entry.status !== "ready") throw new Error(entry.reason);
  const catalog: ProfileCatalog = {
    distributionId: id,
    catalogSha256: profiles.catalogSha256,
    presets: [
      { scope: "machine", ...profiles.machine, values: {} },
      { scope: "process", ...profiles.process, values: { walls: process === "Fine" ? 1 : 2 } },
      { scope: "filament", ...pin(filament), values: {} },
    ],
  };
  const row: ProcessCatalog = {
    selection: entry.selection,
    fields: [
      { scope: "process", key: "walls", meaning: "wall-loops", role: "shell", unit: "count", local: true },
      {
        scope: "process",
        key: id === "one" ? "outer" : "external",
        meaning: "line-width",
        role: "outer-wall",
        unit: "mm",
        automatic: 0,
        local: true,
      },
    ],
    profile: {
      native: entry.native,
      rules: engine.settings,
      modelId: "bambu-a1",
      materialId: filament.toLowerCase(),
      materials: [0],
      preferred: process === "Balanced" && filament === "PLA" && id === "one",
      application: id === "one" ? "Bambu Studio" : "PrusaSlicer",
    },
  };
  return { row, entry, engine, catalog };
}

async function pairedOffer() {
  const source = await offer("Balanced");
  const { selection } = source.engine;
  const second = pin("PETG", "2");
  const profiles = { ...selection.profiles, filaments: [...selection.profiles.filaments, second] };
  const engine: EngineDescription = {
    ...source.engine,
    selection: { ...selection, profiles },
    tools: 2,
    features: ["multiMaterial", "paint", "localSettings"],
    settings: [
      ...source.engine.settings,
      { scope: "process", key: "supports", type: "boolean", default: false },
      { scope: "process", key: "body", type: "number", unit: "slot", min: 1, max: 2 },
      { scope: "process", key: "contact", type: "number", unit: "slot", min: 1, max: 2 },
    ],
  };
  const entry = await describeLocal(engine);
  if (entry.status !== "ready" || !source.row.profile) throw new Error("Missing test profile");
  const catalog: ProfileCatalog = {
    ...source.catalog,
    presets: [...source.catalog.presets, { scope: "filament", ...second, values: {} }],
  };
  const row: ProcessCatalog = {
    ...source.row,
    selection: entry.selection,
    profile: {
      ...source.row.profile,
      native: entry.native,
      rules: engine.settings,
      materials: [0, 1],
      routing: {
        slots: [
          { tools: [0], color: "#496B99" },
          { tools: [0, 1], color: "#E38A32" },
        ],
        supports: { enabled: "supports", body: "body", contact: "contact" },
      },
    },
  };
  return { row, entry, engine, catalog };
}

export async function profileHost(
  file: Blob,
  options: Pick<RuntimeOptions, "placeElement"> & {
    readonly remembered?: boolean;
    readonly pair?: boolean;
    readonly enabled?: readonly string[];
    readonly beforeProfiles?: (signal: AbortSignal) => Promise<void>;
  } = {},
) {
  const stock = options.pair ? await pairedOffer() : await offer("Balanced");
  const fine = await offer("Fine", "one", "PLA", 400, "b");
  const material = await offer("Balanced", "one", "PETG");
  const other = await offer("Fast", "two");
  const entries = [stock, fine, material, other];
  const distributions = new Map<string, BrowserDistribution>();
  for (const { row, engine } of entries) {
    const { key, slots, distributionId } = row.selection;
    const previous = distributions.get(distributionId)?.builds ?? [];
    const build = { key, slots, ...engine.selection.target, approved: true, qualified: true, browserSupported: true };
    distributions.set(distributionId, {
      name: distributionId === "one" ? "Example" : "Other",
      allowed: true,
      builds: [...previous, build],
    });
  }
  const reads: string[] = [];
  const lifetime = new AbortController();
  const runtime = new BrowserRuntime({
    ...(options.placeElement && { placeElement: options.placeElement }),
    installed: [
      { id: "slicer", apiBase: "/api/slicer/" },
      { id: "host", apiBase: "/api/" },
    ],
    async fetch(url, init) {
      if (init.method && init.method !== "GET") throw new Error("Unexpected write");
      if (url.endsWith("/profiles")) return new Response(null, { status: 503 });
      if (!url.endsWith("/browser-engines")) throw new Error(url);
      return Response.json({
        profile_scope: profile,
        revision: "bf123456-1234-4567-8901-123456789abc",
        enabled: options.enabled ?? ["one", "two"],
      });
    },
    browserEngines: () => distributions,
    browserSlice(_, selection) {
      const exact = entries.find(({ row }) => row.selection.key === selection.key);
      if (!exact) return;
      return {
        engine: exact.engine,
        timeoutMs: 5000,
        lifetime: lifetime.signal,
        source: () => ({
          async profiles(_, signal) {
            reads.push(exact.catalog.distributionId);
            await options.beforeProfiles?.(signal);
            return exact.catalog;
          },
          async worker() {
            throw new Error("Unexpected slice");
          },
        }),
      };
    },
  });
  runtime.setSession({
    epoch: 1,
    ...(options.remembered && { remembered: true }),
    access: { role: "user", profile, version: 1, printer_ids: [] },
  });
  const reader = ModelReader.forRuntime(runtime);
  const model = reader.open("Example.3mf", file);
  const opened = await model.opened;
  if (opened?.status !== "ready") throw new Error(opened?.status);
  const page = new SlicerPage(entries.map(({ row }) => row));
  page.runtime = runtime;
  return {
    page,
    runtime,
    model,
    reader,
    distributions,
    reads,
    stock,
    fine,
    material,
    other,
    close() {
      page.remove();
      lifetime.abort();
      reader.cancel();
      runtime.setSession(null);
    },
  };
}
