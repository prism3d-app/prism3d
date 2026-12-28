import { html, nothing } from "lit";
import {
  type Assignment,
  type BindingEdit,
  type Candidate,
  type Destination,
  type Link,
  sameDevice,
} from "./contracts";
import { action, roles } from "./controls";

export function links(destination: Destination): Link[] {
  const groups: Assignment[][] = [];
  for (const entry of destination.assignments) {
    const group = groups.find(([first]) => first && sameDevice(first.endpoint, entry.endpoint));
    if (group) group.push(entry);
    else groups.push([entry]);
  }
  return groups.map((assignments) => ({ destination, assignments }));
}

function matches(entry: Assignment, other: Assignment) {
  return (
    entry.revision === other.revision &&
    sameDevice(entry.endpoint, other.endpoint) &&
    entry.endpoint.capability === other.endpoint.capability &&
    entry.endpoint.channel === other.endpoint.channel
  );
}

function sameRole(link: Link, destination: Destination, candidate: Candidate) {
  const capability = candidate.target.endpoint.capability;
  const matching = destination.assignments.filter((entry) => entry.endpoint.capability === capability);
  if (matching.length > 1 || matching.length !== link.assignments.length) return false;
  const [first] = matching;
  const [previous] = link.assignments;
  return !first || (previous !== undefined && matches(first, previous));
}

export function current(link: Link, destinations: readonly Destination[], candidate?: Candidate) {
  const found = destinations.find(({ id }) => id === link.destination.id);
  if (!found || found.kind !== link.destination.kind || found.name !== link.destination.name) return false;
  if (candidate) return sameRole(link, found, candidate);
  return (
    link.assignments.length > 0 &&
    link.assignments.every((entry) => found.assignments.some((other) => matches(entry, other)))
  );
}

export function edits(link: Link, candidate?: Candidate): BindingEdit[] {
  const resource = link.destination.id;
  if (candidate) {
    const { target } = candidate;
    const capability = target.endpoint.capability;
    const previous = link.assignments.find((item) => item.endpoint.capability === capability);
    return [{ resource, capability, expected: previous?.revision ?? null, selection: target }];
  }
  return link.assignments.map(({ revision, endpoint }) => ({
    resource,
    capability: endpoint.capability,
    expected: revision,
    selection: null,
  }));
}

export function describe(entry: Assignment) {
  const reading = entry.state === "fresh" ? entry.reading : entry.state;
  return [roles[entry.endpoint.capability], entry.label, entry.sourceLabel, reading].join(" · ");
}

export function details(link: Link) {
  return html`<strong>${link.destination.name}</strong>
    ${link.assignments.map(
      (entry) => html`<p class="quiet" data-state=${entry.state}
      data-capability=${entry.endpoint.capability}>${describe(entry)}</p>`,
    )}`;
}

export function review(link: Link, candidate: Candidate, commit: () => void) {
  const role = candidate.target.endpoint.capability;
  const replacing = link.assignments.length > 0;
  const dedicated = role === "switch";
  const title = replacing ? "Replace link" : dedicated ? "Confirm link" : "Link reading";
  return html`
    ${replacing ? html`<p>Current</p>${details(link)}<p>New</p>` : html`<strong>${link.destination.name}</strong>`}
    <p class="quiet" data-capability=${role}>${roles[role]} · ${candidate.label} · ${candidate.sourceLabel} · ${candidate.reading}</p>
    ${replacing ? html`<p>Closes the previous reading interval. Unverified time is a gap. Automations need review and won’t follow a replacement.</p>` : nothing}
    ${
      dedicated
        ? html`<p>Confirm the physical outlet is dedicated to ${link.destination.name}.
      Each operation still requires a fresh Admin check and confirmation.</p>`
        : html`<p>Only this reading is linked. A sensor does not grant control.</p>`
    }
    <div class="actions">${action(title, commit, true)}</div>`;
}
