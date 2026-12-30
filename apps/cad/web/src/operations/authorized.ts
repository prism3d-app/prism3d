import type { Description, Job, Recipe, Reply, Result } from "@prism3d/cad-sdk";
import { type AdapterLimits, bindAdapter, type Requirements } from "@prism3d/cad-sdk/adapter";
import type { SignedCatalog } from "@prism3d/extensions";
import { type CadHost, type CadPin, type CadResult, isolatedCad, refreshCatalog } from "@prism3d/extensions/cad";

interface Operation {
  readonly selection: CadPin;
  readonly expectedBytes: number;
  readonly maxWorkingBytes: number;
  readonly requirements: (recipe: Recipe) => Requirements | null | "limit";
  readonly accepts: (recipe: Recipe, bytes: ArrayBuffer) => boolean;
}

interface Authority {
  readonly publicKey: string;
  readonly catalog: SignedCatalog;
  readonly host: CadHost;
  /** The trusted release selects a delivery source; a cache miss does not authorize a fetch. */
  readonly source: "cache" | "release";
}

function description(pin: CadPin): Description {
  return {
    pins: { engine: pin.engineSha256, adapter: pin.adapterSha256, extension: pin.sha256 },
    operations: [
      { operation: pin.operation, version: pin.operationVersion, inputs: [pin.input], outputs: [pin.output] },
    ],
  };
}

function refusal(job: Job, reason: "unsupported" | "unavailable" | "withdrawn" | "limit" | "failed"): Reply {
  return { id: job.id, recipeSha256: job.recipeSha256, ok: false, reason };
}

function replyFor(job: Job, result: CadResult, accepts: Operation["accepts"]): Reply {
  if (result.status === "complete") {
    const [port] = job.recipe.outputs;
    if (!port || !accepts(job.recipe, result.output)) return refusal(job, "failed");
    return {
      id: result.id,
      recipeSha256: result.recipeSha256,
      ok: true,
      outputs: [{ ...port, data: new Blob([result.output]) }],
    };
  }
  if (result.status === "blocked") {
    // A newer registry also ends the old approval, even before the verifier reports a pin tombstone.
    const withdrawn = result.reason === "revoked" || result.reason === "stale" || result.reason === "expired";
    return refusal(job, withdrawn ? "withdrawn" : "unavailable");
  }
  if (result.status === "access-lost") return refusal(job, "withdrawn");
  if (result.status === "limit") return refusal(job, "limit");
  return refusal(job, "failed");
}

function matches(pin: CadPin | null, selection: CadPin) {
  if (!pin) return false;
  const exact: Readonly<Record<string, unknown>> = { ...pin };
  return Object.entries(selection).every(([key, value]) => exact[key] === value);
}

const noAccess = AbortSignal.abort();

function ended(lifetime: AbortSignal, context: AbortSignal, attempt?: AbortSignal): Result | undefined {
  if (lifetime.aborted) return { ok: false, reason: "withdrawn" };
  if (context.aborted) return { ok: false, reason: "stale" };
  if (attempt?.aborted) return { ok: false, reason: "cancelled" };
  return undefined;
}

/** Bind one operation to trusted release policy, not to pins or grants in a design document. */
export function authorizedOperation(authority: Authority, operation: Operation) {
  const { host, publicKey, source } = authority;
  const catalog = { ...authority.catalog };
  const { expectedBytes, requirements, accepts, maxWorkingBytes } = operation;
  const selection = { ...operation.selection };
  const { inputBytes, outputBytes, timeoutMs } = host.limits;
  const limits: AdapterLimits = { maxInputBytes: inputBytes, maxOutputBytes: outputBytes, maxWorkingBytes, timeoutMs };
  const run = isolatedCad(publicKey, catalog, host);
  const allowed = matches(host.grant, selection) && matches(host.qualified, selection);
  const lifetime = host.lifetime ?? noAccess;

  /** A revision/purpose signal belongs to the calling session, not the engine worker. */
  return (context: AbortSignal) => {
    const access = AbortSignal.any([lifetime, context]);
    const evaluator = bindAdapter(
      {
        description: description(selection),
        requirements,
        open() {
          const session = new AbortController();
          return {
            dispose: () => session.abort(),
            async run(job) {
              const [blob] = job.sources;
              if (!blob) return refusal(job, "unsupported");
              const input = new Uint8Array(await blob.arrayBuffer());
              const cancel = AbortSignal.any([job.signal, session.signal]);
              const result = await run(selection, source, {
                id: job.id,
                recipeSha256: job.recipeSha256,
                input,
                expectedBytes,
                timeoutMs,
                access,
                cancel,
              });
              return replyFor(job, result, accepts);
            },
          };
        },
      },
      limits,
      access,
    );

    let active: AbortController | undefined;
    function cancel() {
      active?.abort();
      evaluator.cancel();
    }

    async function currentResult(result: Result, attempt: AbortSignal): Promise<Result> {
      // The SDK hashes output after the worker has ended. Another tab can withdraw during that read.
      const changed = result.ok && (await refreshCatalog(publicKey, catalog, AbortSignal.any([access, attempt])));
      return ended(lifetime, context, attempt) ?? (changed ? { ok: false, reason: "withdrawn" } : result);
    }

    return {
      cancel,
      async evaluate(recipe: string, sources: readonly Blob[]): Promise<Result> {
        cancel();
        const stopped = ended(lifetime, context);
        if (stopped) return stopped;
        if (!allowed) return { ok: false, reason: "unavailable" };
        const attempt = new AbortController();
        active = attempt;
        try {
          return await currentResult(await evaluator.evaluate(recipe, sources), attempt.signal);
        } finally {
          if (active === attempt) active = undefined;
        }
      },
    };
  };
}
