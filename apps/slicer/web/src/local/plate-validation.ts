import { type createClient, SliceError } from "@prism3d/slicer-sdk";
import { PlateError } from "@prism3d/slicer-sdk/protocol";
import type { Input, Overrides } from "../open/plate-input";
import { engineVolume } from "../physical-target/reference-volume";
import type { SupportProjection } from "../profiles/routing";
import type { Candidate } from "./plate";
import { validateRoutes } from "./validate-routes";

type Client = ReturnType<typeof createClient>;

function refused<T extends string>(reason: T) {
  return { status: "refused", reason } as const;
}

function invalidPlate(error: unknown) {
  if (error instanceof SliceError && error.reason === "timeout") return refused("timeout");
  if (!(error instanceof PlateError)) throw error;
  if (error.reason === "limit") return refused("too-large");
  if (error.reason === "invalid-geometry") return refused("geometry");
  if (error.reason === "invalid-material") return refused("material");
  if (error.reason === "invalid-profile") return refused("invalid-profile");
  return { ...refused("settings"), at: error.at };
}

export function adapter({ engine, selection, access }: Candidate, client: Client, timeoutMs: number) {
  const { features, tools, maxInputBytes } = engine;
  return {
    selection,
    engine,
    volume: engineVolume(engine.selection.target.printer, engine.selection.target.nozzleMicrons),
    limits: { features, tools, maxInputBytes },
    settings: engine.settings,
    async validate(input: Input, overrides: Overrides, revision: AbortSignal, routing?: SupportProjection) {
      const signal = AbortSignal.any([revision, access]);
      const plate: unknown = JSON.parse(input.plate);
      const job = { signal, meshes: input.meshes, timeoutMs };
      const check = async (values: Overrides) => {
        const request = { protocol: 1, id: crypto.randomUUID(), plate, overrides: values };
        const control = JSON.stringify({ ...request, op: "validate", selection: engine.selection });
        const response = await client.request(control, job);
        if (response.op !== "validate") throw new Error("Unexpected SDK operation");
        const { settings, recipe } = response;
        return { request, recipe, job, settings };
      };
      try {
        const checked = await validateRoutes(check, overrides, routing);
        return checked ? { status: "ready" as const, checked } : refused("material");
      } catch (error) {
        return invalidPlate(error);
      }
    },
  };
}
