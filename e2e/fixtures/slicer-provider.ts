import type { BrowserDistribution, RuntimeOptions } from "@prism3d/shared/runtime";
import type { ProcessCatalog } from "../../apps/slicer/web/src/elements/page/process-fields";
import type { EchoEngine } from "../../apps/slicer/web/src/local/__tests__/echo-channel";
import type { approve } from "../../apps/slicer/web/src/local/__tests__/signed";
import { describeLocal } from "../../apps/slicer/web/src/local/plate";

type Engine = EchoEngine & { name: string };

/** The release supplies only summaries and exact pins. Real SDK readers fetch the rest on demand. */
export async function provider(engines: Engine[], authority: ReturnType<typeof approve>, preferred: "one" | "two") {
  const distributions = new Map<string, BrowserDistribution>();
  const builds = new Map<string, Engine>();
  const catalogs: ProcessCatalog[] = [];
  const requests: unknown[] = [];
  for (const item of engines) {
    const entry = await describeLocal(item.engine);
    if (entry.status !== "ready") throw new Error(entry.reason);
    const { selection, native } = entry;
    const { key, slots, distributionId } = selection;
    builds.set(key, item);
    distributions.set(distributionId, {
      name: item.name,
      allowed: true,
      builds: [{ key, slots, ...native.target, approved: true, qualified: true, browserSupported: true }],
    });
    const profile = {
      native,
      materials: [0],
      modelId: "fixture",
      preferred: distributionId === preferred,
      application: distributionId === "one" ? "EchoOne" : "EchoTwo",
      rules: item.engine.settings,
    };
    catalogs.push({
      selection,
      fields: [{ scope: "process", key: "walls", meaning: "wall-loops", role: "shell", unit: "count" }],
      profile,
    });
  }

  const { signal } = new AbortController();
  let source: "release" | "cache" = "release";
  const options: Pick<RuntimeOptions, "browserEngines" | "browserSlice"> = {
    browserEngines: () => distributions,
    browserSlice(_, selected) {
      const item = builds.get(selected.key);
      if (!item || item.pin.distributionId !== selected.distributionId) return;
      return {
        engine: item.engine,
        lifetime: signal,
        timeoutMs: 5000,
        source: (pin) => ({
          async profiles(selection, signal) {
            const response = await fetch(`/fixture/${selection.distribution.id}.json`, { signal });
            return response.json();
          },
          async worker() {
            const { echoChannel } = await import("../../apps/slicer/web/src/local/__tests__/echo-channel");
            const worker = echoChannel(authority.publicKey, authority.approval, source)(item, pin, signal, item.pin);
            const send = worker.postMessage.bind(worker);
            worker.postMessage = (message) => {
              requests.push(JSON.parse(message.control));
              send(message);
            };
            return worker;
          },
        }),
      };
    },
  };
  function configure(id: string, setting: "allowed" | "approved" | "cached", value: boolean) {
    if (setting === "cached") {
      source = value ? "cache" : "release";
      return;
    }
    const row = distributions.get(id);
    if (!row) throw new Error(`Missing fixture engine ${id}`);
    if (setting === "allowed") distributions.set(id, { ...row, allowed: value });
    else distributions.set(id, { ...row, builds: row.builds.map((build) => ({ ...build, approved: value })) });
  }
  return { catalogs, options, configure, requests };
}
