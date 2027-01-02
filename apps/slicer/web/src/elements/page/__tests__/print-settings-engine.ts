import { BrowserRuntime, type RuntimeOptions } from "@prism3d/shared/runtime";
import type { EngineDescription } from "@prism3d/slicer-sdk/protocol";
import { type EngineChoices, watchBrowserEngines } from "../../../availability/preferences";
import { available, catalog, description } from "../../../local/__tests__/metadata";
import { localJobsFor } from "../../../local/jobs";
import { describeLocal } from "../../../local/plate";
import { selectionKey } from "../../../open/editor-plan";
import { ModelReader } from "../../../open/model-reader";
import type { ProfileOffer } from "../../../profiles/offers";
import type { ReviewedBindings, Site } from "../../../settings/intent";
import { reviewPlateSettings } from "../../../settings/resolve";
import { previewDestination, switchProfile } from "../../../settings/switch-profile";
import { compareProfile } from "../../../settings/translation";

// Only the synthetic box worker is qualified in this isolated host. No package
// from the document, the network or an installed engine can be selected.
const engine: EngineDescription = {
  ...description,
  selection: {
    ...description.selection,
    build: { ...description.selection.build, packageId: "fixture.box-walls" },
    format: "gcode",
  },
  features: ["localSettings"],
  maxInputBytes: 12 * 36,
  maxOutputBytes: 2048,
  settings: [
    { scope: "process", key: "walls", type: "number", min: 1, max: 6, unit: "count" },
    { scope: "process", key: "outer_wall_line_width", type: "number", min: 0, max: 1, unit: "mm", default: 0 },
  ],
};

const preference = {
  profile_scope: "ab123456-1234-4567-8901-123456789abc",
  revision: "abc12345-1234-4567-8901-123456789abc",
  enabled: [engine.selection.distribution.id],
};

async function host(options: Pick<RuntimeOptions, "placeElement">) {
  const entry = await describeLocal(engine);
  if (entry.status !== "ready") throw new Error(entry.reason);
  const { selection } = entry;
  const bindings: ReviewedBindings = {
    selection,
    fields: [
      { scope: "process", key: "walls", meaning: "wall-loops", role: "shell", unit: "count", local: true },
      {
        scope: "process",
        key: "outer_wall_line_width",
        meaning: "line-width",
        role: "outer-wall",
        unit: "mm",
        automatic: 0,
      },
    ],
  };
  const lifetime = new AbortController();
  const runtime = new BrowserRuntime({
    ...options,
    installed: [
      { id: "host", apiBase: "/api/" },
      { id: "slicer", apiBase: "/api/slicer/" },
    ],
    async fetch(path, init) {
      if (!init.method || init.method === "GET") {
        if (path === "/api/slicer/browser-engines") return Response.json(preference);
        if (path === "/api/slicer/profiles") return Response.json([]);
      }
      throw new Error(`Unexpected API ${path}`);
    },
    browserEngines: () => available(selection).distributions,
    browserSlice(_, selected) {
      if (selectionKey(selected) !== selectionKey(selection)) return;
      return {
        engine,
        lifetime: lifetime.signal,
        timeoutMs: 5000,
        source: () => ({
          profiles: async () => catalog,
          worker: async () => new Worker(new URL("./print-settings.worker.ts", import.meta.url), { type: "module" }),
        }),
      };
    },
  });
  runtime.setSession({
    epoch: 1,
    access: { role: "user", profile: preference.profile_scope, version: 1, printer_ids: [] },
  });
  return { runtime, bindings, lifetime, entry };
}

export async function openPrintModel(
  name: string,
  file: Blob,
  {
    restore,
    offline,
    ...options
  }: Pick<RuntimeOptions, "placeElement"> & { readonly restore?: boolean; readonly offline?: boolean } = {},
) {
  const { runtime, bindings, lifetime, entry } = await host(options);
  const reader = ModelReader.forRuntime(runtime);
  const model = reader.open(name, file);
  const opened = await model.opened;
  const plate = model.plates[0]?.id;
  if (opened?.status !== "ready" || !plate) {
    reader.cancel();
    throw new Error(`Cannot open fixture: ${opened?.status}`);
  }
  if (!restore && !offline) model.plans.select(plate, bindings.selection);
  const selected = model.plans.read(plate)?.selection;
  if (!offline && (!selected || selectionKey(selected) !== selectionKey(bindings.selection))) {
    reader.cancel();
    throw new Error("Missing fixture engine selection");
  }
  const jobs = localJobsFor(model);
  const initial = model.editStamp;
  let choices: EngineChoices = { status: "loading" };
  const watch = watchBrowserEngines(runtime, (current) => {
    choices = current;
  });
  return {
    runtime,
    bindings,
    model,
    plate,
    entry,
    ready: () => choices.status,
    async compare(materialId: string) {
      if (choices.status !== "ready") throw new Error(choices.status);
      const offer: ProfileOffer = {
        ...bindings,
        native: engine.selection,
        modelId: "bambu-a1",
        materialId,
        materials: [0],
        rules: engine.settings,
      };
      const review = compareProfile(model, plate, undefined, offer);
      if (review?.kind !== "translate") throw new Error("Expected unpinned review");
      const request = { mode: "restore", selection: bindings.selection, translated: review.translated } as const;
      const preview = await previewDestination(model, plate, choices, request, offer, lifetime.signal);
      if (preview.status === "refused") return preview;
      return {
        status: "ready",
        review,
        accept: () => switchProfile(model, plate, choices, request, lifetime.signal),
      } as const;
    },
    unchanged: () => initial === model.editStamp,
    state: () => jobs.state(plate),
    async save() {
      const written = await model.writeEditable();
      if (written.status !== "ready") throw new Error(JSON.stringify(written));
      return written.file;
    },
    async slice(occurrences: readonly string[] = []) {
      const source = { location: "browser" as const, choices, bindings };
      const review = await reviewPlateSettings(model, plate, source, lifetime.signal);
      if (review.status !== "ready" || review.location !== "browser") throw new Error(JSON.stringify(review));
      const walls = (site: Site) => {
        const answer = review.resolve({ site, field: { meaning: "wall-loops", role: "shell" } });
        if (answer.status !== "ready") throw new Error(answer.reason);
        return answer.effective;
      };
      const effective = walls({ scope: "process" });
      const local = occurrences.map((id) => walls({ scope: "local", id }));
      await jobs.start(plate, choices);
      const slice = jobs.completed(plate);
      if (!slice) throw new Error(JSON.stringify(jobs.state(plate)));
      return {
        effective,
        local,
        reviewed: review.recipe,
        result: slice.result,
        bytes: Array.from(new Uint8Array(await slice.file.arrayBuffer())),
      };
    },
    close() {
      watch.unsubscribe();
      lifetime.abort();
      reader.cancel();
      runtime.setSession(null);
    },
  };
}
