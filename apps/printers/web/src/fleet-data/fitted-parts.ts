import type { Resource } from "@prism3d/shared/runtime";
import * as z from "zod/mini";
import { type ReadAnswer, readParts } from "./parts";
import { fittedPartsKey, printersOwner } from "./resources";

const parts = z.array(z.object({ printer_id: z.string(), position: z.string(), name: z.string(), kind: z.string() }));
export type FittedPart = z.infer<typeof parts>[number];
export type FittedByPrinter = ReadonlyMap<string, readonly FittedPart[]>;

export type FittedPrinter = { readonly id: string; readonly name: string; readonly model: string };
export type FittedVisit = { readonly printer: FittedPrinter; readonly opener: HTMLButtonElement };

/** One light inventory projection shared by all cards, independent of live printer reports. */
export const fittedPartsResource: Resource<ReadAnswer<FittedByPrinter>> = {
  owner: printersOwner,
  key: fittedPartsKey,
  staleTime: Infinity,
  pollWhileDisconnected: 30_000,
  async read(context) {
    const answer = await readParts(context, "parts/fitted", parts);
    if (answer.status !== "ready") return answer;
    const data = new Map<string, FittedPart[]>();
    for (const part of answer.data) {
      const entries = data.get(part.printer_id);
      if (entries) entries.push(part);
      else data.set(part.printer_id, [part]);
    }
    return { status: "ready", data };
  },
};
