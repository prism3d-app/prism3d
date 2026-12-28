import type {
  Answer,
  Assignment,
  BindingEdit,
  BindingPort,
  Candidate,
  Capability,
  Connection,
  Destination,
  DeviceSettings,
  Owner,
  Problem,
  Provider,
} from "../src/devices/contracts";

export const dryer = "00000000-0000-4000-8000-000000000001";
export const shelf = "00000000-0000-4000-8000-000000000002";
export const humidityRevision = "00000000-0000-4000-8000-000000000003";
export const powerRevision = "00000000-0000-4000-8000-000000000004";

export function source(provider: Provider, name: string, id: string): Connection {
  return {
    provider,
    name,
    source: id,
    revision: `config-${id}`,
    generation: `generation-${id}`,
    state: "connected",
    checked: "14:32",
  };
}

export const meter = source("Tasmota", "Bench meter", "direct");
export const core = source("Home Assistant", "Home Assistant", "core");
export const cabinet = source("ESPHome", "Cabinet sensor", "cabinet");
export const plug = source("Matter", "Workshop plug", "outlet");
export const accessory = source("HomeKit", "Shelf sensor", "accessory");

const readings = { humidity: "39%", temperature: "23 °C", power: "62 W", energy: "3 kWh", switch: "On" };

export function candidate(connection: Connection, capability: Capability): Candidate {
  const { source, generation, revision, name, provider } = connection;
  const endpoint = { source, generation, device: `device-${source}`, capability, channel: `channel-${capability}` };
  return {
    target: { endpoint, revision },
    label: provider === "Home Assistant" ? "Home Assistant outlet" : name,
    sourceLabel: provider,
    reading: readings[capability],
    possibleDuplicates: [],
  };
}

export function assigned(item: Candidate, revision: string): Assignment {
  return {
    revision,
    endpoint: item.target.endpoint,
    label: item.label,
    sourceLabel: item.sourceLabel,
    state: "fresh",
    reading: item.reading,
  };
}

export function inventory(linked: boolean): Destination[] {
  return [
    {
      id: dryer,
      kind: "dryer",
      name: "Sunlu dryer",
      assignments: linked ? [assigned(candidate(meter, "power"), powerRevision)] : [],
    },
    { id: shelf, kind: "storage", name: "Dry storage shelf", assignments: [] },
    {
      id: "spool",
      kind: "storage",
      name: "Spool shelf",
      assignments: linked
        ? [
            { ...assigned(candidate(cabinet, "temperature"), "cold"), state: "missing" },
            { ...assigned(candidate(cabinet, "humidity"), "humid"), state: "stale" },
          ]
        : [],
    },
    {
      id: "printer",
      kind: "printer",
      name: "Atlas",
      assignments: linked
        ? [assigned(candidate(plug, "power"), "watts"), assigned(candidate(plug, "energy"), "total")]
        : [],
    },
  ];
}

function applyEdit(output: Destination[], connections: Connection[], edit: BindingEdit, next: string): Problem | null {
  const index = output.findIndex(({ id }) => id === edit.resource);
  const record = output[index];
  if (!record) return "unavailable";
  const previous = record.assignments.find((item) => item.endpoint.capability === edit.capability);
  if ((previous?.revision ?? null) !== edit.expected) return "changed";
  const assignments = record.assignments.filter((item) => item !== previous);
  if (edit.selection) {
    const selection = edit.selection;
    const host = connections.find(
      (item) => item.source === selection.endpoint.source && item.revision === selection.revision,
    );
    if (!host) return "changed";
    assignments.push(assigned(candidate(host, edit.capability), next));
  }
  output[index] = { ...record, assignments };
  return null;
}

export function simulatedDevices(linked = true) {
  let sequence = 0;
  const connections: Connection[] = linked ? [meter, core, plug, { ...cabinet, state: "unavailable" }] : [];
  const records = inventory(linked);
  const edits: BindingEdit[][] = [];
  const fault: { edit?: Problem; setup?: Problem; discovery?: Problem } = {};
  function save(batch: readonly BindingEdit[]): Answer<null> {
    if (fault.edit) return { error: fault.edit };
    const output = records.slice();
    for (const edit of batch) {
      const error = applyEdit(output, connections, edit, `saved-${++sequence}`);
      if (error) return { error };
    }
    records.splice(0, records.length, ...output);
    edits.push([...batch]);
    return { data: null };
  }
  function owner(id: Owner): BindingPort {
    return {
      list: async () => ({ data: records.filter((item) => (item.kind === "printer") === (id === "printers")) }),
      edit: async (entry) => save([entry]),
      detachGroup: async (batch) => save(batch),
    };
  }
  const devices: DeviceSettings = {
    providers: ["Home Assistant", "Tasmota", "MQTT", "ESPHome", "Matter", "HomeKit"],
    connections: async () => ({ data: [...connections] }),
    enroll: async ({ provider, name }) => {
      if (fault.setup) return { error: fault.setup };
      if (provider === "ESPHome")
        return {
          data: {
            probe: "node-review",
            sensors: [
              { id: "climate", label: "Cabinet", capability: "humidity" },
              { id: "heat", label: "Chamber", capability: "temperature" },
            ],
          },
        };
      connections.push(source(provider, name, `source-${++sequence}`));
      return { data: null };
    },
    confirmSensors: async () => ({ data: null }),
    discover: async (connection) => {
      if (fault.discovery) return { error: fault.discovery };
      const capabilities: Capability[] =
        connection.provider === "HomeKit" ? ["humidity", "temperature"] : ["power", "energy"];
      if (connection.source === plug.source) capabilities.push("switch");
      return { data: capabilities.map((capability) => candidate(connection, capability)) };
    },
    owners: { filament: owner("filament"), printers: owner("printers") },
  };
  return { devices, connections, records, edits, fault };
}
