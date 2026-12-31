import { readStepExchange, type StepLimits, startKernel } from "@prism3d/shared/cad/kernel";
import type { Mesh } from "@prism3d/shared/cad/result";
import { stepAuthors } from "@prism3d/shared/cad/step-text";
import type { OcctKernel, ShapeHandle } from "occt-wasm";
import { stepMesh } from "./step-mesh";

const MESH_LIMITS = { triangles: 2_000_000, points: 3_000_000 };
type Limits = StepLimits & Partial<typeof MESH_LIMITS>;

interface Body {
  readonly name: string | null;
  readonly mesh: Mesh;
}

interface Omitted {
  readonly kind: "step";
  readonly geometry: "surface" | "curve" | "point";
  readonly name: string | null;
  readonly count: number;
}

type Notice =
  Omitted | { readonly kind: "step-gaps" | "step-shape"; readonly name: string | null; readonly number: number };

type StepModel =
  | {
      readonly status: "ready";
      readonly model: {
        readonly format: "step";
        readonly group: "file";
        readonly authors?: string;
        readonly bodies: readonly Body[];
        readonly warnings: readonly Notice[];
      };
    }
  | { readonly status: "damaged" | "no-solids" };

function omissions(kernel: OcctKernel, shape: ShapeHandle, name: string | null) {
  const warnings: Omitted[] = [];
  for (const [sub, parent, geometry] of [
    ["face", "solid", "surface"],
    ["edge", "face", "curve"],
    ["vertex", "edge", "point"],
  ] as const) {
    const { offsets } = kernel.ancestorsIndexed(shape, sub, parent);
    let count = 0;
    for (let i = 1; i < offsets.length; i++) if (offsets[i] === offsets[i - 1]) count++;
    if (count) warnings.push({ kind: "step", geometry, count, name });
  }
  return warnings;
}

export async function start(kernelBase?: string) {
  const { default: wasm } = await import("occt-wasm/dist/occt-wasm.wasm?url&no-inline");
  const asset = new URL(wasm, import.meta.url);
  if (kernelBase) asset.pathname = kernelBase + asset.pathname.slice(asset.pathname.lastIndexOf("/") + 1);
  return startKernel(asset);
}

export function readStep(file: Blob, load = start, limits: Limits = {}) {
  return readStepExchange<StepModel>(file, limits, async (exchange) => {
    using kernel = await load();
    const bodies: Body[] = [];
    const warnings: Notice[] = [];
    const left = {
      triangles: limits.triangles ?? MESH_LIMITS.triangles,
      points: limits.points ?? MESH_LIMITS.points,
    };
    const status = exchange.visitSolids(kernel, {
      part(shape, name) {
        warnings.push(...omissions(kernel, shape, name));
      },
      solid(placed, name, number) {
        const result = stepMesh(kernel, placed, left);
        if (!result) return false;
        const { mesh, warning } = result;
        left.triangles -= mesh.triangles.length / 3;
        left.points -= mesh.points.length / 3;
        if (warning) warnings.push({ kind: warning, name, number });
        bodies.push({ name, mesh });
        return true;
      },
    });
    if (status !== "ready") return { status };
    const authors = stepAuthors(exchange.source);
    return { status, model: { format: "step", group: "file", bodies, warnings, ...(authors && { authors }) } };
  });
}
