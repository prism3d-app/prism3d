import { type BrowserDistribution, BrowserRuntime, type FetchApi } from "@prism3d/shared/runtime";
import { registry } from "../../../local/__tests__/bun-registry";
import { twoPlateFile } from "../../../local/__tests__/jobs-fixture";
import { available, catalog, description } from "../../../local/__tests__/metadata";
import { fixture } from "../../../local/__tests__/signed";
import { localJobsFor } from "../../../local/jobs";
import { describeLocal } from "../../../local/plate";
import { ModelReader } from "../../../open/model-reader";
import { SlicerPage } from "../page";
import type { ProcessCatalog } from "../process-fields";

const owner = "ab123456-1234-4567-8901-123456789abc";

async function engine(id: string, percent: number) {
  const item = fixture(description, id, percent);
  const entry = await describeLocal(item.engine);
  if (entry.status !== "ready") throw new Error(entry.reason);
  const row: ProcessCatalog = {
    selection: entry.selection,
    fields: [{ scope: "process", key: "walls", meaning: "wall-loops", role: "shell", unit: "count" }],
    profile: { native: entry.native, modelId: "bambu-a1", materials: [0], preferred: id === "one" },
  };
  return { item, row };
}

function preferences(controls: { owner: string; enabled: string[] }): FetchApi {
  let revision = crypto.randomUUID();
  return async (url, init) => {
    if (url === "/api/slicer/profiles") return Response.json([]);
    if (url !== "/api/slicer/browser-engines") throw new Error(`Unexpected request ${url}`);
    if (init.method === "PUT") {
      controls.enabled = JSON.parse(String(init.body)).enabled;
      revision = crypto.randomUUID();
    }
    return Response.json({ profile_scope: controls.owner, revision, enabled: controls.enabled });
  };
}

/** Keep release authorization, engine execution and personal choices separately observable. */
export async function engineHost(enabled = ["one", "two"]) {
  const one = await engine("one", 25);
  const two = await engine("two", 50);
  const entries = [one, two];
  const { reads, channel } = registry(entries.map(({ item }) => item));
  const profiles: string[] = [];
  const grants: string[] = [];
  const workers: string[] = [];
  const lifetime = new AbortController();
  const metadata = available(one.row.selection, two.row.selection);
  const distributions = new Map<string, BrowserDistribution>();
  for (const [id, row] of metadata.distributions) distributions.set(id, { ...row, name: `Echo ${id}` });
  const controls = {
    allowed: true,
    missing: false,
    unavailable: false,
    gate: Promise.resolve(),
    offline: false,
    substitute: false,
    owner,
    enabled,
  };
  const runtime = new BrowserRuntime({
    installed: [{ id: "slicer", apiBase: "/api/slicer/" }],
    fetch: preferences(controls),
    browserEngines() {
      if (controls.unavailable) throw new Error("Metadata unavailable");
      return distributions;
    },
    browserSlice(_, selected) {
      grants.push(selected.distributionId);
      const next = entries.find(({ row }) => row.selection.key === selected.key);
      if (!controls.allowed || !next) return;
      const { item } = controls.substitute ? two : next;
      return {
        engine: item.engine,
        lifetime: lifetime.signal,
        timeoutMs: 5000,
        source: (pin) => ({
          async profiles(request) {
            profiles.push(request.distribution.id);
            await controls.gate;
            if (controls.offline) throw new Error("Offline");
            return { ...catalog, distributionId: request.distribution.id };
          },
          async worker() {
            workers.push(pin.distributionId);
            return channel(item, pin, lifetime.signal, controls.missing ? null : item.pin);
          },
        }),
      };
    },
  });
  const session = (epoch: number) =>
    runtime.setSession({
      epoch,
      access: { role: "user", profile: controls.owner, version: 1, printer_ids: [] },
    });
  session(1);
  const reader = ModelReader.forRuntime(runtime);
  const model = reader.open("triangles.3mf", await twoPlateFile());
  const opened = await model.opened;
  if (opened?.status !== "ready") throw new Error(opened?.status);
  const page = new SlicerPage(entries.map(({ row }) => row));
  page.runtime = runtime;
  return {
    page,
    runtime,
    model,
    jobs: localJobsFor(model),
    controls,
    session,
    distributions,
    one,
    two,
    grants,
    reads,
    profiles,
    workers,
    lifetime,
    close() {
      page.remove();
      reader.cancel();
      runtime.setSession(null);
    },
  };
}
