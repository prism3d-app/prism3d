/// <reference lib="es2024.arraybuffer" />
// The pinned slice-v1 verifier checks ArrayBuffer.resizable before accepting a worker reply.
import { browserSettings, type Distribution } from "../../../apps/slicer/web/src/availability/picker";
import { type EngineChoices, watchBrowserEngines } from "../../../apps/slicer/web/src/availability/preferences";
import { type EchoEngine, echoChannel } from "../../../apps/slicer/web/src/local/__tests__/echo-channel";
import { available, catalog } from "../../../apps/slicer/web/src/local/__tests__/metadata";
import type { approve } from "../../../apps/slicer/web/src/local/__tests__/signed";
import { describeLocal } from "../../../apps/slicer/web/src/local/plate";
import { ModelReader } from "../../../apps/slicer/web/src/open/open-model";
import { BrowserRuntime } from "./extension-store";

const triangle = `solid part
facet normal 0 0 1
outer loop
vertex 1 2 3
vertex 4 2 3
vertex 1 8 3
endloop
endfacet
endsolid part`;

async function describe(item: EchoEngine) {
  const entry = await describeLocal(item.engine);
  if (entry.status !== "ready") throw new Error(entry.reason);
  return { ...entry, item };
}

type Policy = "allowed" | "denied" | "unavailable";
interface RunOptions {
  readonly stop?: "cancel" | "edit" | "logout" | "withdraw";
  readonly source?: "release" | "cache";
}

export async function openPlate(
  engines: readonly EchoEngine[],
  authority: ReturnType<typeof approve>,
  profile?: string,
) {
  const entries = await Promise.all(engines.map(describe));
  const picker = available(...entries.map((entry) => entry.selection));
  let policy: Policy = "allowed";
  const runtime = new BrowserRuntime({
    installed: [{ id: "slicer", apiBase: "/api/slicer/" }],
    browserEngines() {
      if (policy === "unavailable") return undefined;
      const distributions = new Map<string, Distribution>(picker.distributions);
      const first = distributions.get("one");
      if (first && policy === "denied") distributions.set("one", { ...first, allowed: false });
      return distributions;
    },
  });
  runtime.setSession({
    epoch: 1,
    access: { role: "user", profile: profile ?? "fixture", version: 1, printer_ids: [] },
  });
  let choices: EngineChoices = { status: "loading" };
  const preferences = profile
    ? watchBrowserEngines(runtime, (value) => {
        choices = value;
      })
    : undefined;
  function availability() {
    if (!preferences) return picker;
    return choices.status === "ready" ? choices.availability() : undefined;
  }
  const reader = new ModelReader(runtime.openWork);
  const model = reader.open("part.stl", new File([triangle], "part.stl"));
  await model.opened;
  const profiles: string[] = [];
  return {
    profiles,
    policy(value: Policy) {
      policy = value;
    },
    settings() {
      const current = availability();
      return current && browserSettings(current);
    },
    enabled: () => (choices.status === "ready" ? [...choices.enabled] : choices.status),
    setEnabled: (id: string, enabled: boolean) =>
      choices.status === "ready" ? choices.setEnabled(id, enabled) : choices.status,
    close() {
      preferences?.unsubscribe();
      reader.cancel();
    },
    async run(id: string, options: RunOptions = {}) {
      const { stop, source } = options;
      const channel = echoChannel(authority.publicKey, authority.approval, source);
      const entry = entries.find((entry) => entry.selection.distributionId === id);
      const lifetime = runtime.sessionSignal;
      if (!entry || !lifetime || !model.plans.select(1, entry.selection)) throw new Error("No selection");
      const cancel = new AbortController();
      const progress: number[] = [];
      const reply = await entry.slice(model.plans, 1, {
        availability,
        lifetime,
        cancel: cancel.signal,
        timeoutMs: 5000,
        source: (pin) => ({
          async profiles(selected) {
            profiles.push(selected.distribution.id);
            if (stop === "withdraw") policy = "denied";
            return { ...catalog, distributionId: id };
          },
          worker: async () => channel(entry.item, pin, lifetime, entry.item.pin),
        }),
        onEvent(event) {
          if (event.op !== "progress") return;
          progress.push(event.percent);
          if (stop === "cancel") cancel.abort();
          if (stop === "edit") model.plans.edit(1, { materials: [0], layerHeights: [] });
          if (stop === "logout") runtime.setSession(null);
        },
      });
      if (reply.status === "refused") return { progress, ...reply };
      const vertices = Array.from(new Float32Array(await reply.file.arrayBuffer()));
      return { progress, vertices, distribution: reply.result.recipe.selection.distribution.id };
    },
  };
}
