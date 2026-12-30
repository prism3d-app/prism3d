import { isDigest, PACKAGE_LIMITS } from "@prism3d/shared/cad";
import { digestOf } from "@prism3d/shared/cad/result";
import { MAX_SOURCE_FILES, type SourceFiles } from "../design/source-files";
import type { StepTypes } from "../design/step-types";
import { readPackage } from "../package/package";
import type { DesignSession } from "../session/session";
import type { Keeping, RecoveryFiles, Refused, ToWorker } from "./worker-messages";
import { type Given, newer, viewOf } from "./worker-view";

const refused = (reason: Refused) => ({ reason }) as const;
type Open = Extract<ToWorker, { type: "open" | "read" }>;

/** Materialize a checkpoint from the previous worker, not from the original package. */
async function readSources(sources: RecoveryFiles) {
  let total = 0;
  if (sources.size > MAX_SOURCE_FILES) return refused("too-large");
  for (const file of sources.values()) {
    total += file.size;
    if (total > PACKAGE_LIMITS.bytes) return refused("too-large");
  }
  const files = new Map<string, Uint8Array>();
  for (const [digest, file] of sources) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!isDigest(digest) || digestOf(bytes) !== digest) return refused("damaged");
    files.set(digest, bytes);
  }
  return { files } as const;
}

export async function loadDesign(message: Open, types: StepTypes) {
  const { place, isChanged, number = 1, sources } = message;
  const keeping = { place, isChanged, number };
  const restored = sources && (await readSources(sources));
  if (restored && "reason" in restored) return restored;
  if (message.type === "open") return { design: message.design, given: { ...keeping, ...restored } satisfies Given };
  return loadPackage(message, types, keeping, restored?.files);
}

async function loadPackage(
  message: Extract<Open, { type: "read" }>,
  types: StepTypes,
  keeping: Keeping & { readonly number: number },
  recovered: SourceFiles | undefined,
) {
  const read = await readPackage(message.file, types);
  if (read.status === "newer") return { shown: newer(read, keeping.number), drawing: read.result?.bodies };
  if (read.status !== "ready") return refused(read.status);
  const { design, unavailable, result, files } = read;
  const changed = message.design;
  const view = viewOf({ result, isCurrent: read.isCurrent && !changed }, keeping.number);
  const saved = { view, unavailable: unavailable.length ? unavailable : undefined };
  const given = { ...keeping, saved, result, files: recovered ?? files } satisfies Given;
  return { design: changed ?? design, given, drawing: changed ? undefined : result?.bodies };
}

/** Send replacements only when the source set changes; an empty set can clear an earlier one. */
export function sourceUpdates(session: DesignSession) {
  let prior: RecoveryFiles | undefined;
  return () => {
    const sources = session.recoveryFiles;
    const changed = prior !== sources && (prior !== undefined || sources.size > 0);
    prior = sources;
    return changed ? sources : undefined;
  };
}
