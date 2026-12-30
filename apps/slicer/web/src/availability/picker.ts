import type { Selection } from "../open/plate-plans";

type DistributionId = Selection["distributionId"];
type PrinterId = string;
type Microns = number;

interface Target {
  readonly printer: PrinterId;
  readonly nozzleMicrons: Microns;
}

interface Build extends Target, Pick<Selection, "key" | "slots"> {
  readonly approved: boolean;
  readonly qualified: boolean;
  readonly browserSupported: boolean;
}

export interface Distribution {
  readonly name: string;
  readonly allowed: boolean;
  readonly builds: readonly Build[];
}

interface PickerInput {
  readonly distributions: ReadonlyMap<DistributionId, Distribution>;
  readonly enabled: ReadonlySet<DistributionId>;
  readonly target: Target;
  readonly preferred: DistributionId | null;
  readonly saved: Selection | null;
}

type Restriction = "policy" | "build" | "printer" | "nozzle" | "approval" | "qualification" | "browser";

function restriction(distribution: Distribution, target: Target, saved: Selection | null): Restriction | null {
  if (!distribution.allowed) return "policy";
  const builds = saved
    ? distribution.builds.filter(({ key, slots }) => key === saved.key && slots === saved.slots)
    : distribution.builds;
  return builds.length ? compatibility(builds, target) : "build";
}

// Narrow the same set throughout. Approval of one build cannot qualify a different one.
function compatibility(builds: readonly Build[], target: Target): Restriction | null {
  let candidates = builds.filter(({ printer }) => printer === target.printer);
  if (!candidates.length) return "printer";
  candidates = candidates.filter(({ nozzleMicrons }) => nozzleMicrons === target.nozzleMicrons);
  if (!candidates.length) return "nozzle";
  candidates = candidates.filter(({ approved }) => approved);
  if (!candidates.length) return "approval";
  candidates = candidates.filter(({ qualified }) => qualified);
  if (!candidates.length) return "qualification";
  return candidates.some(({ browserSupported }) => browserSupported) ? null : "browser";
}

interface RequestedEngine {
  readonly distributionId: DistributionId;
  readonly source: "saved" | "default";
}

interface Refusal {
  readonly status: "refused";
  readonly action: "settings";
}

type Decision =
  | { readonly status: "choose" }
  | (Refusal & { readonly reason: "none-enabled" | "none-available" })
  | (RequestedEngine & { readonly status: "available" })
  | (RequestedEngine & Refusal & { readonly reason: Restriction | "disabled" | "missing" });

const refused: Refusal = { status: "refused", action: "settings" };

function decide(input: PickerInput, choices: readonly DistributionId[]): Decision {
  const { enabled, saved, preferred } = input;
  if (!saved && !enabled.size) return { ...refused, reason: "none-enabled" };
  const distributionId = saved?.distributionId ?? preferred;
  if (distributionId === null) {
    return choices.length ? { status: "choose" } : { ...refused, reason: "none-available" };
  }
  return checkRequest(input, { distributionId, source: saved ? "saved" : "default" });
}

function checkRequest({ distributions, enabled, saved, target }: PickerInput, request: RequestedEngine): Decision {
  const { distributionId } = request;
  const distribution = distributions.get(distributionId);
  if (!distribution) return { ...request, ...refused, reason: "missing" };
  const reason = restriction(distribution, target, saved);
  if (reason) return { ...request, ...refused, reason };
  if (!enabled.has(distributionId)) return { ...request, ...refused, reason: "disabled" };
  return { ...request, status: "available" };
}

/** Current trusted metadata only. An available choice is not authorization to run it. */
export function browserPicker(input: PickerInput) {
  const rows = Array.from(input.distributions, ([distributionId, distribution]) => ({
    distributionId,
    name: distribution.name,
    enabled: input.enabled.has(distributionId),
    restriction: restriction(distribution, input.target, null),
  }));
  const choices = rows.filter((row) => row.enabled && !row.restriction).map((row) => row.distributionId);
  return { rows, choices, decision: decide(input, choices) };
}
