import { afterEach, beforeEach } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { BrowserRuntime, type BrowserSliceGrant } from "@prism3d/shared/runtime";
import type { EngineDescription, ProfileCatalog } from "@prism3d/slicer-sdk/protocol";
import type { EngineChoices } from "../../availability/preferences";
import { twoPlates } from "../../local/__tests__/jobs-fixture";
import { available, catalog, description } from "../../local/__tests__/metadata";
import { describeLocal } from "../../local/plate";
import type { ProfileRequest } from "../../open/editor-profile";
import { OpenModel } from "../../open/open-model";
import { switchProfile } from "../switch-profile";

const { selection } = description;
const { profiles } = selection;
const standard: EngineDescription = {
  ...description,
  features: ["localSettings", "multiMaterial", "layerHeights", "paint"],
  tools: 2,
  settings: [
    ...description.settings,
    { scope: "machine", key: "fan", type: "boolean" },
    { scope: "filament", key: "heat", type: "number", min: 180, max: 260, unit: "C" },
    { scope: "process", key: "supports", type: "boolean", default: false },
    { scope: "process", key: "style", type: "choice", choices: ["tree"], requires: { key: "supports", equals: true } },
    { scope: "process", key: "purge01", type: "number", min: 0, max: 400, unit: "mm3" },
    { scope: "process", key: "purge10", type: "number", min: 0, max: 400, unit: "mm3" },
  ],
};

function twoSlots(engine: EngineDescription): EngineDescription {
  const { selection } = engine;
  const { profiles } = selection;
  const filaments = [...profiles.filaments, ...profiles.filaments];
  return { ...engine, selection: { ...selection, profiles: { ...profiles, filaments } } };
}

const fine = { ...profiles, process: { ...profiles.process, sha256: "1".repeat(64) } };
const builds = {
  standard,
  fine: { ...standard, selection: { ...selection, profiles: fine } },
  updated: {
    ...standard,
    selection: { ...selection, build: { ...selection.build, adapterSha256: "9".repeat(64) } },
  },
  other: {
    ...standard,
    selection: {
      ...selection,
      distribution: { ...selection.distribution, id: "two" },
      profiles: { ...profiles, distributionId: "two" },
    },
  },
};

async function offer(engine: EngineDescription) {
  const entry = await describeLocal(engine);
  if (entry.status === "refused") throw new Error(entry.reason);
  const { distributionId, process } = engine.selection.profiles;
  const data: ProfileCatalog = {
    ...catalog,
    distributionId,
    presets: catalog.presets.map((row) =>
      row.scope === "process" && process === fine.process ? { ...row, ...process, values: { walls: 1 } } : row,
    ),
  };
  const access = new AbortController();
  const item = {
    ...entry,
    engine,
    access,
    lifetime: access.signal,
    timeoutMs: 5000,
    profiles: async () => data,
    source: () => ({
      profiles: item.profiles,
      async worker() {
        throw new Error("Unexpected slice");
      },
    }),
    pause() {
      const start = Promise.withResolvers<void>();
      const done = Promise.withResolvers<ProfileCatalog>();
      item.profiles = () => {
        start.resolve();
        return done.promise;
      };
      return { started: start.promise, resume: () => done.resolve(data) };
    },
  };
  return item;
}

const cleanup: (() => void)[] = [];

export function profileFixtures() {
  const original = globalThis.Blob;
  // The real model worker needs transferable Blobs.
  beforeEach(() => Object.assign(globalThis, { Blob: NativeBlob }));
  afterEach(() => {
    for (const close of cleanup.splice(0)) close();
    Object.assign(globalThis, { Blob: original });
  });
}

export async function setup(file?: Blob) {
  const model = file ? new OpenModel("saved.3mf", file) : await twoPlates();
  const opened = await model.opened;
  if (opened?.status !== "ready") throw new Error(opened?.status);
  const [standard, fine, multi, updated, other, multiOther] = await Promise.all([
    offer(builds.standard),
    offer(builds.fine),
    offer(twoSlots(builds.standard)),
    offer(builds.updated),
    offer(builds.other),
    offer(twoSlots(builds.other)),
  ]);
  const picker = available(standard.selection, other.selection);
  const grants = new Map<string, BrowserSliceGrant>();
  for (const item of [standard, fine, updated, other, multi, multiOther]) {
    const { key, slots } = item.selection;
    grants.set(key, item);
    const rows = picker.distributions.get(item.selection.distributionId)?.builds;
    const row = rows?.[0];
    if (rows && row && row.key !== key) rows.push({ ...row, key, slots });
  }
  const runtime = new BrowserRuntime({
    installed: [{ id: "slicer", apiBase: "/api/slicer/" }],
    browserSlice: (_, selection) => grants.get(selection.key),
  });
  runtime.setSession({ epoch: 1, access: { role: "user", profile: "maker", version: 1, printer_ids: [] } });
  runtime.openWork.hold(model);
  cleanup.push(() => {
    runtime.openWork.close(model);
    runtime.setSession(null);
  });
  const choices: EngineChoices = {
    status: "ready",
    runtime,
    enabled: picker.enabled,
    availability: () => picker,
    setEnabled: async () => "invalid",
  };
  const cancel = new AbortController();
  const apply = (request: ProfileRequest) => switchProfile(model, "plate1", choices, request, cancel.signal);
  return {
    model,
    plans: model.plans,
    choices,
    picker,
    cancel,
    runtime,
    grants,
    apply,
    standard,
    fine,
    multi,
    multiOther,
    updated,
    other,
  };
}
