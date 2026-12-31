import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { isRecord } from "@prism3d/shared/cad/shape";
import { revisionOriginal, type SavedRevision } from "@prism3d/shared/library";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { fireEvent, screen } from "@testing-library/dom";
import { fakeApi, resetFakeApi } from "../../../../../../../shared/web/__tests__/fake-api";
import { ModelReader } from "../../../open/model-reader";
import type { PreparedPlate } from "../../../open/prepared-plate";
import type { VolumeFit } from "../../../open/volume-projection";
import type { FromWorker, Ready, ToWorker } from "../../../open/worker-side";
import type { Format, Profile } from "../../../server/wire";
import { parseToolpath } from "../../../toolpath/parse";
import { SlicerPage } from "../page";

if (!customElements.get("slicer-page")) customElements.define("slicer-page", SlicerPage);

export const jobs = "/workshop/api/slicer/jobs";
export const attempt = "28b3e739-0500-4c58-adb5-79e6a128a469";
export const preparedBytes = "prepared geometry for the chosen plate";
export const toolpath = "G90\nM83\nG0 X0 Y0 Z0.2\n;TYPE:Outer wall\nG1 X12 E1\nG0 Z0.4\n;TYPE:Top surface\nG1 Y12 E1\n";
export const offer: Profile = {
  server: "prusa_slicer",
  version: "fixture+one",
  preview: null,
  target: { maker: "prusa", model: "Example Mini", nozzle_microns: 400 },
  settings: {
    slicer: "prusa_slicer",
    profiles: { printer: "Mini 0.4", process: "Mini draft", filaments: ["Mini PLA"], overrides: {} },
  },
};

interface Address {
  readonly id: string;
  readonly plate: string;
}

export function job({ id, plate }: Address, state: unknown, profile = offer) {
  return {
    body: {
      request: { id },
      attempt,
      server: profile.server,
      version: profile.version,
      plates: [{ id: plate, state, checksum: sha256(preparedBytes) }],
    },
  };
}

export function sha256(bytes: string) {
  return [...createHash("sha256").update(bytes).digest()];
}

export function sliced(format: Format = "gcode", bytes = toolpath) {
  return {
    sliced: {
      size: new TextEncoder().encode(bytes).length,
      checksum: sha256(bytes),
      summary: {
        format,
        estimates: {
          print_seconds: 3_600,
          filaments: [{ total_milligrams: 12_500, support_milligrams: null, purge_milligrams: null }],
        },
        messages: [
          { level: "note", text: "fixture note" },
          { level: "warning", text: "fixture warning" },
        ],
      },
    },
  };
}

let mounted:
  | { readonly page: SlicerPage; readonly runtime: BrowserRuntime; readonly resetWorker: () => void }
  | undefined;

export function resetServerSlice() {
  mounted?.page.remove();
  mounted?.runtime.setSession(null);
  mounted?.runtime.openWork.end();
  mounted?.resetWorker();
  mounted = undefined;
  resetFakeApi();
}

export const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
export const button = (name: string) => screen.getByRole("button", { name });
export const slice = () => button("Slice");
export function showSettings() {
  const toggle = screen.queryByRole("button", { name: "Show settings" });
  if (toggle) fireEvent.click(toggle);
}

const twoPlates: Ready["plates"] = [
  { number: 1, name: "Housing", items: 0, outside: 0 },
  { number: 2, name: "Lid", items: 0, outside: 0 },
];

function useWorkers(plates: Ready["plates"], fit: VolumeFit) {
  const { Worker } = globalThis;
  const requested = Promise.withResolvers<number>();
  const prepared = Promise.withResolvers<PreparedPlate>();
  const modelReplies = (message: Exclude<ToWorker, { type: "prepare-plate" }>): FromWorker => {
    if (message.type === "preview") {
      return {
        type: "preview",
        id: message.id,
        result: { status: "unavailable" },
        settings: { printer: "File printer", surface: "File bed", material: "File filament", process: "File process" },
      };
    }
    if (message.type === "items") return { type: "items", id: message.id, rows: [] };
    if (message.type === "fit") return { type: "fit", id: message.id, result: fit };
    if (message.type === "warnings") return { type: "warnings", id: message.id, rows: [] };
    return {
      type: "opened",
      result: {
        status: "ready",
        format: "3mf",
        warnings: 0,
        notes: 0,
        plates,
      },
    };
  };
  class ControlledWorker extends EventTarget {
    #reply(data: unknown) {
      this.dispatchEvent(new MessageEvent("message", { data }));
    }

    postMessage(message: ToWorker | Blob) {
      if (message instanceof Blob) {
        void message.arrayBuffer().then(
          (bytes) => this.#reply(parseToolpath(new Uint8Array(bytes))),
          () => this.dispatchEvent(new Event("error")),
        );
      } else if (message.type === "prepare-plate") {
        requested.resolve(message.plate);
        void prepared.promise.then((result) => {
          const reply: FromWorker = { type: "prepare-plate", id: message.id, result };
          this.#reply(reply);
        });
      } else {
        queueMicrotask(() => this.#reply(modelReplies(message)));
      }
    }

    terminate() {}
  }
  Object.assign(globalThis, { Worker: ControlledWorker });
  return {
    resetWorker: () => Object.assign(globalThis, { Worker }),
    requested: requested.promise,
    prepare: (result: PreparedPlate = { status: "ready", file: new Blob([preparedBytes]), encoding: "stl" }) =>
      prepared.resolve(result),
  };
}

export function readPlan(body: unknown) {
  if (!(body instanceof FormData)) throw new Error("Expected a multipart upload");
  const field = body.get("plan");
  if (typeof field !== "string") throw new Error("Missing multipart plan");
  const plan: unknown = JSON.parse(field);
  if (!isRecord(plan) || !isRecord(plan["request"]) || !Array.isArray(plan["plates"])) {
    throw new Error("Missing request or plates in plan");
  }
  const [plate]: readonly unknown[] = plan["plates"];
  if (!isRecord(plate) || typeof plate["id"] !== "string" || typeof plan["request"]["id"] !== "string") {
    throw new Error("Missing job or plate address");
  }
  return { address: { id: plan["request"]["id"], plate: plate["id"] }, plan, form: body };
}

export async function open(
  offers: readonly Profile[] = [offer],
  saved?: SavedRevision,
  projects = Boolean(saved),
  plates = twoPlates,
  fit: VolumeFit = { outside: [], unverified: false },
) {
  const worker = useWorkers(plates, fit);
  const submitted = Promise.withResolvers<ReturnType<typeof readPlan>>();
  const uploadReply = Promise.withResolvers<ReturnType<typeof job> | { status: number; body: unknown }>();
  const http = fakeApi({
    "GET /workshop/api/slicer/profiles": { body: offers },
    [`POST ${jobs}`]: ({ body }) => {
      submitted.resolve(readPlan(body));
      return uploadReply.promise;
    },
  });
  const runtime = new BrowserRuntime({
    ingressPath: "/workshop",
    installed: [
      { id: "slicer", apiBase: "/api/slicer/" },
      ...(projects ? [{ id: "projects", apiBase: "/api/projects/" }] : []),
    ],
  });
  runtime.setSession({ epoch: 1, access: { role: "admin", profile: "maker", version: 1 } });
  const page = new SlicerPage();
  mounted = { page, runtime, resetWorker: worker.resetWorker };
  page.runtime = runtime;
  document.body.append(page);
  await page.updateComplete;
  if (saved) {
    http.route(`GET /workshop/api/projects/${revisionOriginal(saved)}`, { body: new Blob(["original Library model"]) });
    await new ModelReader(runtime.openWork).openLibrary(runtime, saved).opened;
    await page.updateComplete;
  } else {
    const source = new File(["original multi-plate model"], "Enclosure.3mf");
    fireEvent.change(screen.getByLabelText("Device file"), { target: { files: [source] } });
    await settle();
  }
  expect(screen.getByRole("region", { name: "Plates and parts" })).toBeInstanceOf(HTMLElement);
  return {
    http,
    page,
    runtime,
    worker,
    uploadReply,
    submitted: submitted.promise,
    uploads: () => http.sent("POST", jobs),
    async submit() {
      fireEvent.click(await screen.findByRole("button", { name: "Slice" }));
      await page.updateComplete;
      fireEvent.click(button("Slice on your Prism3D server"));
      worker.prepare();
      return (await submitted.promise).address;
    },
  };
}
