import { html, nothing } from "lit";
import { learnMore } from "../../../../../../shared/web/src/help/controls";
import { settingsHref } from "../../../../../../shared/web/src/settings";
import { settingsHelp } from "../../../manifest.json";
import { card, field, row, rowContents } from "../destination-controls";
import type { Destination, Edit, Overview } from "./api";
import { DEFAULT_SERVER, type Setup } from "./draft";

type Confirmation = "enable" | "disable" | "remove";
export type Screen =
  | { kind: "list" | "add" | "missing" }
  | Setup
  | { kind: "detail"; item: Destination }
  | { kind: "confirm"; action: Confirmation; item: Destination };

export interface View {
  readonly data: Overview;
  readonly prefix: string;
  readonly ingress: string;
  readonly busy: boolean;
  readonly printers: boolean;
  readonly automations: boolean;
  readonly climate: boolean;
  readonly unavailable: boolean;
  readonly open: (screen: Screen, key: string) => void;
  readonly back: () => void;
  readonly reload: () => void;
  readonly submit: (event: Event) => void;
  readonly save: (edit: Edit) => void;
}

function link(view: View, href: string, label: string, detail: string) {
  return html`<a class="settings-page-destination-row" aria-label=${label} href=${settingsHref(view.ingress, href)}>
    ${rowContents(label, detail)}
  </a>`;
}

function alerts(view: View) {
  return card(
    "Alert settings",
    html`
      ${view.printers ? link(view, "/settings#printer-alerts", "Printer alerts", "Print events and templates") : nothing}
      ${link(view, "/settings#storage", "Storage warnings", "Low space and unavailable storage · Text only")}
      ${view.automations ? link(view, "/automations", "Automations", "Open Automations") : nothing}
      <p class="quiet">Storage alerts never include file names, paths, credentials or photos.</p>
    `,
    false,
  );
}

function connection(view: View) {
  return card(
    view.ingress ? "Independent access" : "Connection",
    html`
      ${
        view.unavailable
          ? html`<p class="banner" role="alert" data-code="unavailable">
        Home Assistant Core is unavailable or its status could not be verified. ntfy works independently.</p>`
          : nothing
      }
      ${
        view.ingress
          ? html`<p class="quiet">Ingress verifies your identity. Supervisor manages the Core connection.
        No manual Core token is needed. A Core outage is not a sign-out.</p>`
          : nothing
      }
      ${view.climate ? link(view, "/settings#home-assistant", "Home Assistant", "Review the shared connection") : nothing}
    `,
    false,
  );
}

function description(view: View, item: Destination) {
  const provider = item.provider === "ntfy" ? "ntfy" : "Home Assistant";
  const status = item.enabled ? "Enabled" : "Disabled";
  if (item.needs_relink) return `${provider} · ${status} · Relink required`;
  return item.provider === "home_assistant" && view.unavailable
    ? `${provider} · ${status} · Unavailable`
    : `${provider} · ${status}`;
}

function list(view: View) {
  const items = view.data.destinations;
  return html`
    ${card(
      "Notification destinations",
      html`
        <p class="quiet">Connect once for the workshop. Each app chooses what to send.</p>
        ${items.length === 0 ? html`<p data-state="empty">No destinations yet. You can use ntfy without Home Assistant.</p>` : nothing}
        ${items.map((item) => row(view, item.id, item.name, description(view, item), { kind: "detail", item }))}
        <div class="settings-page-notification-actions">
          <button type="button" data-action="primary" data-key="add" ?disabled=${view.busy}
            @click=${() => view.open({ kind: "add" }, "add")}>Add destination</button>
          <button type="button" data-action="secondary" ?disabled=${view.busy} @click=${view.reload}>Reload</button>
        </div>`,
      true,
      learnMore(settingsHelp.notifications),
    )}
    ${view.ingress || view.unavailable ? connection(view) : nothing}
    ${alerts(view)}`;
}

function cancel(view: View, label = "Cancel") {
  return html`<button type="button" data-action="secondary" ?disabled=${view.busy} @click=${view.back}>${label}</button>`;
}

function providers(view: View) {
  const source = view.data.source_revision;
  return html`
    ${card(
      "Add a destination",
      html`
      ${row(view, "ntfy", "ntfy", "Server, topic and optional token", { kind: "ntfy" })}
      ${row(view, "ha", "Home Assistant", "Use the workshop connection", source ? { kind: "home_assistant", source } : { kind: "missing" })}
      <div>${cancel(view)}</div>`,
    )}
    ${card(
      "Who can receive alerts?",
      html`<p class="quiet">Anyone with access to the topic or service could see the message.
      Check its audience before enabling alerts.</p>`,
      false,
    )}`;
}

function setup(view: View, page: Setup) {
  const ntfy = page.kind === "ntfy";
  return html`
    ${card(
      ntfy ? "Connect ntfy" : "Add Home Assistant",
      html`
      <p class="quiet">${
        ntfy
          ? "Use a trusted HTTPS server without a path. Choose a private topic and check who can subscribe."
          : "Use the existing workshop connection. Do not enter a connection token here."
      }</p>
      <form novalidate autocomplete="off" @submit=${view.submit}>
        <fieldset class="settings-page-notification-fields" ?disabled=${view.busy}>
          ${field("Display name", "name")}
          ${
            ntfy
              ? html`
            ${field("Server", "server", DEFAULT_SERVER, "url", true)}
            ${field("Topic", "topic")}
            ${field("Access token (optional)", "token", "", "password", true)}
          `
              : html`
            ${field("Notification service (optional)", "service", "", "text", true)}
            <p class="quiet">Leave blank for persistent_notification.create or use a service such as notify.mobile_app_myphone.</p>`
          }
          <p class="quiet">Checks settings only. No test message is sent. New destinations start disabled.</p>
          <div class="settings-page-notification-actions">
            <button type="submit" data-action="primary" ?disabled=${view.busy}>Check and save</button>${cancel(view)}
          </div>
        </fieldset>
      </form>`,
    )}
    ${
      ntfy
        ? card(
            "What gets saved",
            html`<p class="quiet">The workshop protects the server, topic and optional token.
      Saved credentials are never displayed. Leave Server blank to use ${DEFAULT_SERVER}.
      Changing the server or topic clears the token. Re-enter it if needed.</p>`,
            false,
          )
        : connection(view)
    }`;
}

function detail(view: View, item: Destination) {
  const action = item.enabled ? "disable" : "enable";
  const open = (action: Confirmation) => view.open({ kind: "confirm", item, action }, action);
  return html`
    ${card(
      item.name,
      html`
      <div class="settings-page-heading-row">
        <span data-relink=${item.needs_relink}>${description(view, item)}</span>
        <button type="button" role="switch" class="switch" aria-checked=${item.enabled}
          aria-label="${item.enabled ? "Disable" : "Enable"} ${item.name}" data-key=${action}
          ?disabled=${view.busy || (item.needs_relink && !item.enabled)} @click=${() => open(action)}></button>
      </div>
      ${
        item.needs_relink
          ? html`<p role="alert" data-code="relink">The shared connection changed.
        Add a new destination for the current connection.</p>`
          : nothing
      }
      <p class="quiet">To replace the target or credential, add a new destination, then remove this one separately.
        No selections or credentials transfer.</p>
      <div class="settings-page-notification-actions">
        ${cancel(view, "Back to destinations")}
        <button type="button" class="danger" data-key="remove" ?disabled=${view.busy}
          @click=${() => open("remove")}>Remove</button>
      </div>`,
    )}
    ${item.provider === "home_assistant" ? connection(view) : alerts(view)}`;
}

function confirm(view: View, { item, action }: Extract<Screen, { kind: "confirm" }>) {
  const { id, revision } = item;
  const title = { enable: "Enable", disable: "Disable", remove: "Remove" }[action];
  const warning = {
    enable: "New alerts can go to this destination. Check its audience. Old messages will not be replayed.",
    disable: "Stop new deliveries for all apps. Messages already sent cannot be recalled.",
    remove:
      "Remove this destination and its saved credentials, not the shared Home Assistant connection. This cannot be undone.",
  };
  const edit: Edit =
    action === "remove" ? { action, id, revision } : { action: "enable", id, revision, enabled: action === "enable" };
  return card(
    `${title} ${item.name}?`,
    html`
    <p>${warning[action]}</p>
    <p class="quiet">Earlier selections won’t carry over. After enabling, select the destination again in apps that choose recipients.</p>
    <div class="settings-page-notification-actions">
      <button type="button" data-action="primary" ?disabled=${view.busy} @click=${() => view.save(edit)}>${title} destination</button>
      ${cancel(view)}
    </div>`,
  );
}

export function screen(view: View, page: Screen) {
  switch (page.kind) {
    case "list":
      return list(view);
    case "add":
      return providers(view);
    case "missing":
      return html`${card(
        "Home Assistant unavailable",
        html`
        <p>There is no shared connection. ntfy works independently.</p>
        <div>${cancel(view, "Back")}</div>`,
      )}${connection(view)}`;
    case "ntfy":
    case "home_assistant":
      return setup(view, page);
    case "detail":
      return detail(view, page.item);
    case "confirm":
      return confirm(view, page);
    default:
      return page satisfies never;
  }
}
