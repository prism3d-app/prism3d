import type { SignedCatalog } from "@prism3d/extensions";
import { isolatedSlicer, type SlicePin } from "@prism3d/extensions/slicer";
import { isRecord } from "@prism3d/shared/cad/shape";
import type { EngineChannel } from "@prism3d/slicer-sdk";
import { prepareRecipe } from "@prism3d/slicer-sdk/protocol";
import type { Fixture } from "./signed";

// The browser receives metadata, not package bytes. The verifier must fetch the selected package.
export type EchoEngine = Pick<Fixture, "pin" | "engine">;

export function echoChannel(publicKey: string, catalog: SignedCatalog, source: "release" | "cache" = "release") {
  return (item: EchoEngine, selection: SlicePin, lifetime: AbortSignal, qualified: SlicePin | null) => {
    const run = isolatedSlicer(publicKey, catalog, {
      assetBase: "/fixture/",
      lifetime,
      grant: item.pin,
      qualified,
      limits: { inputBytes: 36, scratchBytes: 36, outputBytes: 36 },
    });
    return new EchoChannel(item, (job) => run(selection, source, job));
  };
}

type Run = ReturnType<typeof isolatedSlicer>;

// Test-only host binding. No executable glue, key or synthetic approval in the application.
class EchoChannel extends EventTarget implements EngineChannel {
  readonly #stop = new AbortController();
  constructor(
    private readonly item: EchoEngine,
    private readonly run: (job: Parameters<Run>[2]) => ReturnType<Run>,
  ) {
    super();
  }
  terminate() {
    this.#stop.abort();
  }
  postMessage({ control, meshes }: { control: string; meshes: ArrayBuffer[] }) {
    const message: unknown = JSON.parse(control);
    const [mesh] = meshes;
    if (!isRecord(message) || !mesh || meshes.length !== 1) throw new Error("Expected one mesh");
    const recipe = prepareRecipe(message["recipe"], this.item.engine.selection);
    const send = (reply: object, output?: ArrayBuffer) => {
      const control = JSON.stringify({ protocol: 1, id: message["id"], ...reply });
      const data = output ? { control, output } : { control };
      this.dispatchEvent(new MessageEvent("message", { data }));
    };
    const { signal } = this.#stop;
    this.run({
      access: signal,
      cancel: signal,
      input: new Uint8Array(mesh),
      timeoutMs: 5000,
      progress: (percent) => send({ op: "progress", percent }),
    })
      .then(async (reply) => {
        if (reply.status !== "complete") {
          const code = reply.status === "blocked" ? reply.reason : reply.status;
          return send({ op: "failed", code, message: code });
        }
        const hash = await crypto.subtle.digest("SHA-256", reply.output);
        const sha256 = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
        const output = { bytes: reply.output.byteLength, sha256 };
        const estimates = { grams: null, seconds: null };
        send({ op: "complete", result: { recipe, output }, estimates }, reply.output);
      })
      .catch(() => this.dispatchEvent(new Event("error")));
  }
}
