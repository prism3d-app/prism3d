import type { Printer as LocalPrinter } from "../../../fleet-data/printers";
import type { Check, Passed as CheckedPrinter, Checks, Discovery, Printer } from "./api";

export type Target = Pick<LocalPrinter, "id" | "name">;
export type Passed = CheckedPrinter & Pick<Printer, "model">;
type Reviewed = Check | { status: "not_matched" };

export const outcomes: Record<Reviewed["status"], string> = {
  passed: "Passed",
  offline: "Failed · Offline",
  unavailable: "Failed · Unavailable through Prusa Connect",
  already_added: "Already added",
  not_matched: "Not a match",
};

export function matches(checks: Checks, target?: Target) {
  const reviewed = new Map<Printer, Reviewed>();
  const passed: Passed[] = [];
  const links = new Set<string>();
  let ambiguous = false;
  for (const [printer, check] of checks) {
    if (check.status !== "passed") {
      reviewed.set(printer, check);
      continue;
    }
    const { local, proof } = check;
    if (target && local?.id !== target.id) {
      reviewed.set(printer, { status: "not_matched" });
      continue;
    }
    reviewed.set(printer, check);
    if (local) {
      if (links.has(local.id)) ambiguous = true;
      links.add(local.id);
    }
    const { id, organization_id, name, model } = printer;
    passed.push({ id, organization_id, name, model, proof, ...(local && { local }) });
  }
  return { reviewed, passed, ambiguous };
}

export function count(length: number) {
  return `${length} printer${length === 1 ? "" : "s"}`;
}

export function wording(passed: Passed[], shared: number) {
  const links = passed.flatMap(({ local }) => (local ? [local.name] : []));
  if (shared) {
    const action = shared === passed.length ? `Save and share ${count(shared)}` : `Save ${count(passed.length)}`;
    return {
      action,
      prompt: `Save ${count(passed.length)} and share ${count(shared)} with the workshop?`,
      done: `${count(passed.length)} saved. ${count(shared)} shared with the workshop.`,
      pending: "Checking and saving…",
      linked: links.length > 0,
    };
  }
  if (!links.length) {
    const action = `Add ${count(passed.length)}`;
    return {
      action,
      prompt: `${action} to your Printers page?`,
      done: `${count(passed.length)} added for your profile.`,
      pending: "Adding…",
      linked: false,
    };
  }
  const standalone = passed.length - links.length;
  const action = standalone
    ? `Add ${count(standalone)} and link ${count(links.length)}`
    : links.length === 1
      ? `Link to ${links[0]}`
      : `Link ${count(links.length)}`;
  return {
    action,
    prompt: `${action}?`,
    done: "Prusa Connect changes saved for your profile.",
    pending: "Linking…",
    linked: true,
  };
}

export function skippedReason(status: Reviewed["status"]) {
  return status === "not_matched" || status === "already_added" ? outcomes[status] : "Check failed";
}

export function revisedDiscovery(discovery: Discovery, checks: Checks): Discovery {
  return {
    ...discovery,
    printers: discovery.printers.map((printer) =>
      checks.get(printer)?.status === "already_added" ? { ...printer, already_added: true } : printer,
    ),
  };
}
