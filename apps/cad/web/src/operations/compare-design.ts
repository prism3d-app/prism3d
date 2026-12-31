import type { Pins } from "@prism3d/cad-sdk";
import type { Comparison, ComparisonResult } from "@prism3d/cad-sdk/comparison";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { evaluationInput, evaluationType } from "../design/evaluation";
import type { SourceFiles } from "../design/source-files";
import type { OpenDesign } from "../open/open-design";

type Compared = Extract<ComparisonResult, { ok: true }>;
type Failed = Extract<ComparisonResult, { ok: false }>;
type Runtime = Pick<BrowserRuntime, "openWork" | "sessionSignal">;
type Evaluate = (request: Comparison, grant: AbortSignal, cancel: AbortSignal) => Promise<ComparisonResult>;
type Request = Omit<Comparison, "pins"> & { readonly step: string; readonly files: SourceFiles };

/** Trusted host binding to one selected, independently qualified candidate. */
interface Candidate {
  readonly pins: Pins;
  readonly lifetime: AbortSignal;
  readonly compare: Evaluate;
}

const pending = new WeakMap<OpenDesign, AbortController>();
const stale = { ok: false, reason: "stale" } as const;
const denied = { ok: false, reason: "withdrawn" } as const;
const cancelled = { ok: false, reason: "cancelled" } as const;
const failed = { ok: false, reason: "failed" } as const;

function isAdopted(design: OpenDesign, stepId: string, adopted: Request["adopted"]) {
  const step = design.shown.state.design.steps.find(({ id }) => id === stepId);
  if (!step?.enabled || !evaluationType(step) || step.input["recipe"] !== adopted.provenance.recipeSha256) {
    return false;
  }
  const sources = step.input["sources"];
  const operands = adopted.provenance.recipe.inputs;
  return (
    Array.isArray(sources) &&
    sources.length === operands.length &&
    operands.every(({ sha256 }, i) => sources[i] === sha256)
  );
}

function samePins(a: Pins, b: Pins) {
  return a.engine === b.engine && a.adapter === b.adapter && a.extension === b.extension;
}

function scope(
  design: OpenDesign,
  runtime: Runtime,
  authority: AbortSignal,
  purpose: AbortSignal,
  stop: AbortController,
) {
  const session = runtime.sessionSignal;
  const held = () => runtime.sessionSignal === session && runtime.openWork.sessions.includes(design);
  if (!session || !held() || authority.aborted) return denied;
  const revision = design.operationRevision();
  if (!revision || purpose.aborted) return stale;
  const grant = AbortSignal.any([session, authority]);
  const cancel = AbortSignal.any([revision.signal, purpose, stop.signal]);
  return {
    ok: true as const,
    grant,
    cancel,
    current(): Failed | undefined {
      if (grant.aborted || !held()) return denied;
      if (revision.signal.aborted || purpose.aborted) return stale;
      return stop.signal.aborted ? cancelled : undefined;
    },
  };
}

function confirmable(
  design: OpenDesign,
  step: string,
  report: Compared,
  files: SourceFiles,
  fence: Extract<ReturnType<typeof scope>, { ok: true }>,
) {
  const { compatible, changes, cost } = report;
  const view = { compatible, changes, cost };
  const prepared = compatible ? evaluationInput(report.candidateJson, report.candidate.provenance, files) : undefined;
  if (prepared && !prepared.ok) return { ok: false, reason: "invalid-result" } as const;
  let edit = prepared?.value;
  const release = () => {
    edit = undefined;
  };
  const lifetime = AbortSignal.any([fence.grant, fence.cancel]);
  lifetime.addEventListener("abort", release, { once: true });
  return {
    ok: true as const,
    current: () => fence.current() ?? { ok: true as const, ...view },
    async adopt() {
      const refusal = fence.current();
      if (refusal) return refusal;
      if (!edit) return { ok: false, reason: compatible ? "stale" : "unsupported" } as const;
      const { input, files: attachments } = edit;
      release();
      lifetime.removeEventListener("abort", release);
      // Do not await between verifying the lease and asking the design worker for the edit.
      return design.run({ type: "step.change", step, input }, attachments);
    },
  };
}

/** Compare one adopted mesh recipe without changing the document. The host may later confirm one current result. */
export async function compareDesignCandidate(
  runtime: Runtime,
  design: OpenDesign,
  purpose: AbortSignal,
  request: Request,
  candidate: Candidate,
) {
  pending.get(design)?.abort();
  const stop = new AbortController();
  pending.set(design, stop);
  const fence = scope(design, runtime, candidate.lifetime, purpose, stop);
  if (!fence.ok) return fence;
  const { step, files, ...comparison } = request;
  if (!isAdopted(design, step, comparison.adopted)) return stale;
  const { recipeSha256 } = comparison.adopted.provenance;
  const pins = { ...candidate.pins };
  const result = await candidate.compare({ ...comparison, pins }, fence.grant, fence.cancel).catch(() => failed);
  const refusal = fence.current();
  if (refusal) return refusal;
  if (!result.ok) return result;
  if (result.adopted.recipeSha256 !== recipeSha256) return stale;
  if (!samePins(pins, result.candidate.provenance.recipe.pins)) return { ok: false, reason: "invalid-result" } as const;
  return confirmable(design, step, result, files, fence);
}
