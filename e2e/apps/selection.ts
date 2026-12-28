export const appPorts = {
  automations: 4188,
  filament: 4181,
  printers: 4182,
  projects: 4183,
  settings: 4184,
  help: 4185,
  cad: 4186,
  slicer: 4187,
} as const;

export function appPort(app: keyof typeof appPorts) {
  const override = process.env["PRISM3D_BROWSER_APP_PORT"];
  if (override === undefined) return appPorts[app];
  const port = Number(override);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Choose an unused app browser port");
  return port;
}

export function browserApp(value: string | undefined): keyof typeof appPorts {
  switch (value) {
    case "automations":
    case "cad":
    case "filament":
    case "help":
    case "printers":
    case "projects":
    case "settings":
    case "slicer":
      return value;
    default:
      throw new Error(`Set PRISM3D_BROWSER_APP to one of: ${Object.keys(appPorts).join(", ")}`);
  }
}
