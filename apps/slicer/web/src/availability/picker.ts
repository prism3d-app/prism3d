import type { BrowserBuild, BrowserDistribution } from "@prism3d/shared/runtime";
import type { Selection } from "../open/plate-plans";

type DistributionId = Selection["distributionId"];
type Target = Pick<BrowserBuild, "printer" | "nozzleMicrons">;
export type Distribution = BrowserDistribution;

export interface Availability {
  readonly distributions: ReadonlyMap<DistributionId, Distribution>;
  readonly enabled: ReadonlySet<DistributionId>;
}

interface PickerInput extends Availability {
  readonly target: Target;
  readonly preferred: DistributionId | null;
  readonly saved: Selection | null;
}

type Limit = "policy" | "build" | "approval" | "qualification" | "browser";
type Restriction = Limit | "printer" | "nozzle";

function restriction(
  distribution: Distribution,
  target: Target | undefined,
  saved: Selection | null,
): Restriction | null {
  if (!distribution.allowed) return "policy";
  const builds = saved
    ? distribution.builds.filter(({ key, slots }) => key === saved.key && slots === saved.slots)
    : distribution.builds;
  if (!builds.length) return "build";
  if (!target) return compatibility(builds).restriction;
  const printer = builds.filter((build) => build.printer === target.printer);
  if (!printer.length) return "printer";
  const matching = printer.filter((build) => build.nozzleMicrons === target.nozzleMicrons);
  return matching.length ? compatibility(matching).restriction : "nozzle";
}

// Narrow the same set throughout. Approval of one build cannot qualify a different one.
function compatibility(builds: readonly BrowserBuild[]) {
  const approved = builds.filter((build) => build.approved);
  if (!approved.length) return { restriction: "approval", builds: [] } as const;
  const qualified = approved.filter((build) => build.qualified);
  if (!qualified.length) return { restriction: "qualification", builds: [] } as const;
  const supported = qualified.filter((build) => build.browserSupported);
  return { restriction: supported.length ? null : "browser", builds: supported } as const;
}

interface SettingsRow {
  readonly distributionId: DistributionId;
  readonly name: string;
  readonly enabled: boolean;
  readonly restriction: Limit | "missing" | null;
  readonly targets: readonly Target[];
}

function summary({ allowed, builds }: Distribution) {
  if (!allowed) return { restriction: "policy", targets: [] } as const;
  if (!builds.length) return { restriction: "build", targets: [] } as const;
  const usable = compatibility(builds);
  const targets = new Map<string, Target>();
  for (const { printer, nozzleMicrons } of usable.builds) {
    targets.set(JSON.stringify([printer, nozzleMicrons]), { printer, nozzleMicrons });
  }
  return { restriction: usable.restriction, targets: [...targets.values()] };
}

/** Settings spans all targets, including switches for saved IDs absent from this release. */
export function browserSettings({ distributions, enabled }: Availability): readonly SettingsRow[] {
  const rows: SettingsRow[] = Array.from(distributions, ([distributionId, distribution]) => ({
    distributionId,
    name: distribution.name,
    enabled: enabled.has(distributionId),
    ...summary(distribution),
  }));
  for (const distributionId of enabled) {
    if (distributions.has(distributionId)) continue;
    rows.push({ distributionId, name: distributionId, enabled: true, restriction: "missing", targets: [] });
  }
  return rows;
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

/** The exact key includes the target. The SDK adapter checks the resolved target again before capture. */
export function checkSaved(input: Availability, saved: Selection, target?: Target) {
  return checkRequest(
    { ...input, saved, ...(target && { target }) },
    { distributionId: saved.distributionId, source: "saved" },
  );
}

function checkRequest(
  { distributions, enabled, saved, target }: Availability & { saved: Selection | null; target?: Target },
  request: RequestedEngine,
) {
  const { distributionId } = request;
  const distribution = distributions.get(distributionId);
  if (!distribution) return { ...request, ...refused, reason: "missing" } as const;
  const reason = restriction(distribution, target, saved);
  if (reason) return { ...request, ...refused, reason };
  if (!enabled.has(distributionId)) return { ...request, ...refused, reason: "disabled" } as const;
  return { ...request, status: "available" } as const;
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
