import { html, nothing } from "lit";
import type { Enrollment, Provider, SensorReview } from "../../../../../../shared/web/src/devices/contracts";
import { action, card, roles } from "../../../../../../shared/web/src/devices/controls";
import { normalizeUrl } from "../home-assistant/connection-api";

export type Setup =
  | Enrollment
  | { provider: "Home Assistant"; url: string; token: string }
  | { provider: "ESPHome"; probe: string; sensors: readonly string[] };

export const providers: Record<Provider, string> = {
  "Home Assistant": "Use the workshop’s shared Core connection.",
  Tasmota: "Local meter or plug. HTTP sends the password unencrypted. Use an isolated, trusted network.",
  MQTT: "Read measurements from your external broker over TLS. Use a read-only account and exact topics.",
  ESPHome: "Connect a sensor by its encrypted native API. Verify the MAC independently.",
  Matter: "Use the dedicated workshop controller and an open commissioning window.",
  HomeKit: "Use an unpaired IP accessory. Never reset a device to take over an existing pairing.",
};

function field(label: string, name: string, type: "text" | "password" | "url" = "text", pattern?: string) {
  return html`<label class="text-field">${label}
    <input name=${name} type=${type} ?required=${name !== "webPassword"} pattern=${pattern ?? nothing}
      autocomplete=${type === "password" ? "new-password" : "off"} />
  </label>`;
}

function brokerFields() {
  return html`${field("Broker IPv4 address", "address")}${field("Username", "username")}
    ${field("Password", "password", "password")}${field("CA certificate (base64 DER)", "certificate")}
    ${field("Device prefix", "prefix")}${field("Availability topic", "availability")}
    ${field("Measurement topic", "topic")}
    <label class="text-field">Measurement<select name="measurement" required>
      <option value="">Choose a reading</option>
      ${(["temperature", "humidity", "power", "energy"] as const).map((role) => html`<option value=${role}>${roles[role]}</option>`)}
    </select></label>`;
}

function fields(provider: Provider) {
  const address = field("Device IPv4 address", "address");
  const mac = field("Verified MAC address", "mac");
  const outlet = html`<label><input type="checkbox" name="dedicated" />
    I verified this is a dedicated printer outlet. Allow separate switch setup.</label>`;
  switch (provider) {
    case "Home Assistant":
      return html`${field("Home Assistant URL", "url", "url")}${field("Access token", "token", "password")}`;
    case "Tasmota":
      return html`${address}${mac}${field("Web password", "webPassword", "password")}${outlet}
        <p>Optional for monitoring. A dedicated outlet requires a password. Testing never switches power.</p>`;
    case "MQTT":
      return brokerFields();
    case "ESPHome":
      return html`${address}${mac}${field("Encryption key", "key", "password")}`;
    case "Matter":
      return html`${field("Endpoint", "endpoint", "text", "[0-9]+")}
        ${field("Manual pairing code", "code", "password", "[0-9]{11}|[0-9]{21}")}${outlet}`;
    case "HomeKit":
      return html`${address}${field("Accessory port", "port", "text", "[0-9]{4,5}")}
        ${field("Eight-digit setup code", "code", "password", "[0-9]{8}")}`;
    default:
      return provider satisfies never;
  }
}

export function setupInput(provider: Provider, data: FormData): Setup | null {
  const value = (key: string) => String(data.get(key) ?? "");
  const name = value("name").trim();
  const address = value("address").trim();
  const password = value("password");
  const mac = value("mac").trim();
  const code = value("code");
  const dedicated = data.has("dedicated");
  switch (provider) {
    case "Home Assistant": {
      const url = normalizeUrl(value("url"));
      return url ? { provider, url, token: value("token") } : null;
    }
    case "Tasmota":
      if (dedicated && !value("webPassword")) return null;
      return { provider, name, address, mac, password: value("webPassword"), dedicated };
    case "ESPHome":
      return { provider, name, address, mac, key: value("key") };
    case "Matter":
      return { provider, name, endpoint: value("endpoint"), code, dedicated };
    case "HomeKit":
      return { provider, name, address, port: value("port"), code };
    case "MQTT": {
      const measurement = value("measurement");
      if (
        measurement !== "temperature" &&
        measurement !== "humidity" &&
        measurement !== "power" &&
        measurement !== "energy"
      )
        return null;
      return {
        provider,
        name,
        address,
        username: value("username"),
        password,
        certificate: value("certificate"),
        prefix: value("prefix"),
        availability: value("availability"),
        topic: value("topic"),
        measurement,
      };
    }
    default:
      return provider satisfies never;
  }
}

export function clearSecrets(root: HTMLElement) {
  for (const secret of root.querySelectorAll<HTMLInputElement>('input[type="password"]')) secret.value = "";
}

export function sensorReview(review: SensorReview, submit: (input: Setup | null) => void, cancel: () => void) {
  const confirm = (event: SubmitEvent) => {
    event.preventDefault();
    if (!(event.currentTarget instanceof HTMLFormElement)) return;
    const selected = new FormData(event.currentTarget).getAll("channel");
    const sensors = review.sensors.filter(({ id }) => selected.includes(id)).map(({ id }) => id);
    submit(sensors.length ? { provider: "ESPHome", probe: review.probe, sensors } : null);
  };
  return card(
    "Choose a capability",
    html`
    <p>Check the sensors on this node before saving. This does not assign a place or printer.</p>
    <form @submit=${confirm}>
      ${review.sensors.map(
        ({ id, label, capability }) => html`
        <label><input type="checkbox" name="channel" value=${id}>${label} · ${roles[capability]}</label>`,
      )}
      <div class="actions"><button type="submit" data-action="primary">Save selection</button>${action("Cancel", cancel)}</div>
    </form>`,
  );
}

export function setup(provider: Provider, submit: (input: Setup | null) => void, cancel: () => void) {
  const pair = provider === "HomeKit" || provider === "Matter";
  const send = (event: SubmitEvent) => {
    event.preventDefault();
    if (!(event.currentTarget instanceof HTMLFormElement)) return;
    const input = setupInput(provider, new FormData(event.currentTarget));
    clearSecrets(event.currentTarget);
    submit(input);
  };
  return card(
    `${pair ? "Pair" : "Connect"} ${provider}`,
    html`<p class="quiet">${providers[provider]}</p>
    <form @submit=${send} autocomplete="off">
      ${provider === "Home Assistant" ? nothing : field("Connection name", "name")}
      ${fields(provider)}
      <div class="actions"><button type="submit" data-action="primary">${pair ? "Pair" : "Test and save"}</button>
        ${action("Cancel", cancel)}</div>
    </form>`,
  );
}
