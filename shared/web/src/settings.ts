import type { BindingFlow, DeviceSettings } from "./devices/contracts";
import type { Session } from "./runtime/session";

export interface InstalledSettingsOwner {
  readonly id: string;
  /** Published element tags from the installed build's manifest. */
  readonly settingsSections: readonly string[];
}

/** Input for the /settings route. The document owns identity and release membership. */
export interface SettingsContext {
  readonly session: Session | null;
  readonly installed: readonly InstalledSettingsOwner[];
  readonly ingressPath: string;
  readonly standaloneFilament: boolean;
  /** Only supplied with registered Host and domain capability ports. */
  readonly devices?: DeviceSettings;
  /** Only when Host mounts the private destination API. */
  readonly notifications?: boolean;
  /** Only when Host mounts the local Stores directory. */
  readonly stores?: boolean;
  /** Supplied only when the release mounts Host's capture administration routes. */
  readonly capture?: boolean;
  /** Only destinations routable and authorized for this visit, not service IDs. */
  readonly captureLinks?: {
    readonly devices?: "/settings?category=devices";
    readonly automations?: "/automations";
  };
  readonly climate: boolean;
  /** The release's Host offers provider connection settings. */
  readonly aiProviders: boolean;
  /** The release also offers invoice-model preferences. */
  readonly invoiceAi: boolean;
}

export interface SettingsRoute extends HTMLElement {
  settingsContext: SettingsContext | undefined;
}

export type SettingsSession = Session;

/** Input for installed Settings contributions, assigned before they connect. */
export interface SectionContext extends Omit<SettingsContext, "session"> {
  readonly bindingFlow?: BindingFlow;
  readonly session: SettingsSession;
  readonly visible: boolean;
  readonly returnUrl: URL;
  readonly reportAvailable: (available: boolean) => void;
  /** Navigate to a Settings category/bookmark without discarding other editors. */
  readonly navigate: (href: string) => void;
}

export interface SettingsContribution extends HTMLElement {
  settings: SectionContext | undefined;
}

/** A completed Tailscale status read may have moved Spoolman allowlist entries. */
export const tailnetChanged = "prism3d:tailscale";

export function settingsHref(ingressPath: string, href: string) {
  if (!ingressPath || !href.startsWith("/") || href.startsWith("//") || href.startsWith(`${ingressPath}/`)) return href;
  return `${ingressPath}${href}`;
}
