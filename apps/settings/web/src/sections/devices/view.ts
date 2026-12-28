import { html, nothing } from "lit";
import type {
  BindingFlow,
  Candidate,
  Connection,
  Link,
  Owner,
  Problem,
  Provider,
  SensorReview,
} from "../../../../../../shared/web/src/devices/contracts";
import { action, card, choice, roles, warning } from "../../../../../../shared/web/src/devices/controls";
import { learnMore } from "../../../../../../shared/web/src/help/controls";
import { type SectionContext, settingsHref } from "../../../../../../shared/web/src/settings";
import { settingsHelp } from "../../../manifest.json";
import { placement } from "../../placement";
import { contributes } from "../../settings-runtime";
import { providers, type Setup, sensorReview, setup } from "./providers";

interface Replacement {
  readonly owner: Owner;
  readonly link: Link;
}

export type Screen =
  | { kind: "home" | "add" | "busy" }
  | { kind: "error"; problem: Problem }
  | { kind: "setup"; provider: Provider }
  | { kind: "sensors"; review: SensorReview }
  | { kind: "health"; connection: Connection }
  | { kind: "find"; replace?: Replacement }
  | { kind: "pick"; connection: Connection; choices: readonly Candidate[]; replace?: Replacement }
  | { kind: "compare"; candidate: Candidate; replace?: Replacement }
  | { kind: "choose"; candidate: Candidate }
  | { kind: "assignment"; owner: Owner; link: Link; candidate?: Candidate };

export interface View {
  readonly settings: SectionContext;
  readonly connections: readonly Connection[];
  readonly flow: BindingFlow;
  readonly show: (screen: Screen, key?: string) => void;
  readonly back: () => void;
  readonly submit: (input: Setup | null) => void;
  readonly reload: () => void;
  readonly discover: (source: Connection) => void;
}

function contributions({ settings, flow }: View, selected?: Owner) {
  const owners = (["filament", "printers"] as const).filter(
    (id) =>
      (!selected || selected === id) && settings.devices?.owners[id] && contributes(settings, id, `${id}-device-links`),
  );
  return owners.length
    ? owners.map((id) => placement({ ...settings, bindingFlow: flow }, id, `${id}-device-links`))
    : html`<p class="quiet" data-state="absent">No binding destinations installed.</p>`;
}

function status(connection: Connection) {
  return [connection.provider, connection.state, connection.checked].filter(Boolean).join(" · ");
}

function home(view: View) {
  const { show, connections, settings } = view;
  const automation = settings.captureLinks?.automations;
  return html`${card(
    settings.ingressPath ? "Device connections" : "Connections",
    html`
    ${settings.ingressPath ? html`<p class="quiet" data-state="ingress">Signed in through Supervisor. A Core device outage does not switch your sources or change sign-in.</p>` : nothing}
    <p class="quiet">Connect a source once. Choose what each printer or place can read.</p>
    ${connections.map((connection) => choice(connection.name, status(connection), () => show({ kind: "health", connection }), connection.source))}
    <div class="actions">
      ${action("Add connection", () => show({ kind: "add" }), true, "add")}
      ${connections.length ? action("Find devices", () => show({ kind: "find" }), false, "find") : nothing}
    </div>`,
    learnMore(settingsHelp.devices),
  )}
    ${card(
      "Linked readings",
      html`${contributions(view)}
      ${automation ? html`<a class="link-chip" href=${settingsHref(settings.ingressPath, automation)}>Automations</a>` : nothing}`,
    )}`;
}

function manageCore(settings: SectionContext) {
  if (settings.ingressPath || !settings.climate) return nothing;
  return action("Manage connection", () => settings.navigate("/settings#home-assistant"));
}

function health(view: View, source: Connection) {
  const { settings, connections } = view;
  const current = connections.find((item) => item.source === source.source && item.revision === source.revision);
  if (!current) return html`${warning("changed")}${action("Reload", view.flow.done)}`;
  const core = current.provider === "Home Assistant";
  return card(
    current.name,
    html`
    <p role="status" data-state=${current.state}>${status(current)}</p>
    ${core && settings.ingressPath ? html`<p>Supervisor provides the connection to Core. Device health does not grant access.</p>` : nothing}
    ${current.state !== "connected" ? html`<p>Check the connection. Saved links remain in place. No other source will be used.</p>` : nothing}
    <div class="actions">
      ${current.state === "connected" ? action("Find devices", () => view.discover(current), true) : nothing}
      ${action("Check again", view.reload)}
      ${core ? manageCore(settings) : nothing}
      ${action("Done", view.back)}
    </div>`,
  );
}

function add(view: View) {
  const { settings, connections } = view;
  const managed = Boolean(settings.ingressPath) || connections.some((item) => item.provider === "Home Assistant");
  return card(
    "Add connection",
    html`
    ${settings.devices?.providers.map((provider) => {
      if (provider === "Home Assistant" && managed) {
        return html`<p class="quiet" data-state="managed">Home Assistant · ${settings.ingressPath ? "Managed by Supervisor" : "Already configured"}</p>`;
      }
      return choice(provider, providers[provider], () => view.show({ kind: "setup", provider }), provider);
    })}
    ${action("Cancel", view.back)}`,
  );
}

function find(view: View) {
  return card(
    "Find devices",
    html`
    <p class="quiet">Only devices from the selected source appear here. If two connections offer the same reading, compare the sources. They won’t switch automatically.</p>
    ${view.connections.map((item) =>
      item.state === "connected"
        ? choice(item.name, status(item), () => view.discover(item), item.source)
        : html`<p class="quiet" data-state=${item.state}>${item.name} · ${status(item)}</p>`,
    )}
    ${action("Cancel", view.back)}`,
  );
}

function pick(view: View, page: Extract<Screen, { kind: "pick" }>) {
  const { replace, choices, connection } = page;
  const wanted = replace?.link.assignments[0]?.endpoint.capability;
  const compatible = choices.filter(({ target }) => !wanted || wanted === target.endpoint.capability);
  const choose = (candidate: Candidate) =>
    candidate.possibleDuplicates.length
      ? view.show({ kind: "compare", candidate, ...(replace && { replace }) })
      : select(view, candidate, replace);
  return html`${card(
    "Choose a capability",
    html`
    <p class="quiet">${connection.name} · ${connection.provider}</p>
    ${
      compatible.length
        ? compatible.map((item) =>
            choice(
              `${item.label} · ${roles[item.target.endpoint.capability]}`,
              `${item.sourceLabel} · ${item.reading}`,
              () => choose(item),
            ),
          )
        : html`<p role="status" data-state="empty">No compatible fresh readings. Check the device and try again.</p>`
    }
    ${action("Cancel", view.back)}`,
  )}
    ${card("Readings are not commands", html`<p class="quiet">A meter is not a switch. Only a separately verified dedicated printer outlet supports manual switching.</p>`)}`;
}

function select(view: View, candidate: Candidate, replace?: Replacement) {
  if (replace) view.show({ kind: "assignment", ...replace, candidate });
  else view.show({ kind: "choose", candidate });
}

function compare(view: View, { candidate, replace }: Extract<Screen, { kind: "compare" }>) {
  const role = roles[candidate.target.endpoint.capability];
  return html`${card(
    "Possible duplicate source",
    html`
    <p class="quiet">Confirm the physical device and choose one source. History is not merged.</p>
    ${choice(candidate.label, `${candidate.sourceLabel} · ${role} · ${candidate.reading}`, () => select(view, candidate, replace))}
    ${view.connections
      .filter((item) => candidate.possibleDuplicates.includes(item.source))
      .map((item) =>
        item.state === "connected"
          ? choice(item.name, `${status(item)} · Find devices`, () => view.discover(item))
          : html`<p class="quiet">${item.name} · ${status(item)}</p>`,
      )}
    ${action("Cancel", view.back)}`,
  )}
    ${card(
      "No silent replacement",
      html`<p class="quiet">A shared name or address is not proof of identity.
      If one source goes offline the other does not take over.</p>`,
    )}`;
}

export function screen(view: View, page: Screen) {
  switch (page.kind) {
    case "home":
      return home(view);
    case "add":
      return add(view);
    case "setup":
      return setup(page.provider, view.submit, view.back);
    case "sensors":
      return sensorReview(page.review, view.submit, view.back);
    case "health":
      return health(view, page.connection);
    case "find":
      return find(view);
    case "pick":
      return pick(view, page);
    case "compare":
      return compare(view, page);
    case "choose":
      return card(
        "Choose a destination",
        html`
      <p>${page.candidate.label} · ${roles[page.candidate.target.endpoint.capability]} · ${page.candidate.reading}</p>
      ${contributions(view)}${action("Cancel", view.back)}`,
      );
    case "assignment":
      return html`<section class="settings-page-card" aria-label="Device assignment">${contributions(view, page.owner)}</section>`;
    case "busy":
      return html`<p role="status" data-state="pending">Checking connection…</p>`;
    case "error":
      return card(
        "Device setup",
        html`${warning(page.problem)}
      ${page.problem === "denied" ? nothing : action("Reload", view.reload, true)}`,
      );
    default:
      return page satisfies never;
  }
}
