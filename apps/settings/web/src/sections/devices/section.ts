import { ResourceController } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import type {
  Connection,
  DeviceSettings,
  Link,
  Owner,
  Problem,
} from "../../../../../../shared/web/src/devices/contracts";
import { action, focusStep, warning } from "../../../../../../shared/web/src/devices/controls";
import { LocalSettingsSection, type SectionSession } from "../sign-in/session";
import { type Connections, catalog, enroll, inventory, run } from "./api";
import { clearSecrets, type Setup } from "./providers";
import { type Screen, screen } from "./view";

export class SettingsDevices extends LocalSettingsSection {
  static override properties = { ...LocalSettingsSection.properties, linking: { attribute: false } };
  declare linking: boolean;
  private readonly reader = new ResourceController<Connections>(this);
  private lease: SectionSession | undefined;
  private port: DeviceSettings | undefined;
  private page: Screen = { kind: "home" };
  private pending: AbortController | undefined;
  private focusKey: string | undefined;

  override disconnectedCallback() {
    this.reset();
    super.disconnectedCallback();
  }

  private reset() {
    if (this.page.kind === "setup") clearSecrets(this);
    this.pending?.abort();
    this.pending = undefined;
    this.lease = undefined;
    this.port = undefined;
    this.reader.use(undefined, undefined);
    this.page = { kind: "home" };
    this.focusKey = undefined;
  }

  private bind() {
    const lease = this.sectionSession(true, "including-ingress");
    const port = this.settings?.devices;
    if (lease?.session !== this.lease?.session || port !== this.port) {
      this.reset();
      if (!lease || !port || !this.settings?.visible) return;
      this.lease = lease;
      this.port = port;
      this.reader.use(lease.runtime, inventory(port, lease.session));
    }
  }

  protected override willUpdate() {
    this.bind();
    // Browser Back has already moved the address. Don't push another entry
    // or discard editors retained in unrelated Settings categories.
    if (this.page.kind === "assignment" && this.settings?.visible && !this.linking) {
      this.page = { kind: "home" };
    }
    const result = this.reader.value;
    if (result?.status === "ready" && "error" in result.data && result.data.error === "denied") this.deny();
  }

  private show = (page: Screen, key = "heading") => {
    const wasOwner = this.page.kind === "assignment";
    if (this.page.kind === "setup") clearSecrets(this);
    this.page = page;
    this.focusKey = key;
    if (page.kind === "assignment") this.settings?.navigate(`/settings?category=${page.owner}&view=devices`);
    else if (wasOwner) this.settings?.navigate("/settings?category=devices");
    this.requestUpdate();
  };

  private fail = (problem: Problem) => this.show({ kind: "error", problem });

  private deny = () => {
    this.pending?.abort();
    this.reader.use(undefined, undefined);
    this.fail("denied");
  };

  private done = () => this.show({ kind: "home" });

  private reload = () => {
    if (this.page.kind !== "health") this.done();
    this.reader.retry();
  };

  private back = () => {
    const page = this.page;
    switch (page.kind) {
      case "setup":
        return this.show({ kind: "add" }, page.provider);
      case "sensors":
        return this.show({ kind: "add" }, "ESPHome");
      case "add":
        return this.show({ kind: "home" }, "add");
      case "health":
        return this.show({ kind: "home" }, page.connection.source);
      case "find":
      case "compare":
      case "pick":
        if (page.replace) return this.show({ kind: "assignment", ...page.replace });
        return this.show({ kind: "home" }, "find");
      case "choose":
        return this.done();
      case "home":
      case "busy":
      case "error":
      case "assignment":
        return;
      default:
        return page satisfies never;
    }
  };

  private open = (owner: Owner, link: Link) => {
    const page = this.page;
    if (page.kind === "choose") this.show({ kind: "assignment", owner, link, candidate: page.candidate });
    else if (page.kind === "home") this.show({ kind: "assignment", owner, link });
  };

  private change = (owner: Owner, link: Link) => this.show({ kind: "find", replace: { owner, link } });

  private begin() {
    const { lease, port } = this;
    if (
      !lease ||
      !port ||
      this.pending ||
      !this.settings?.visible ||
      lease.session !== this.sectionSession(true, "including-ingress")?.session
    )
      return;
    this.pending = new AbortController();
    this.show({ kind: "busy" });
    return { runtime: lease.runtime, port, signal: this.pending.signal };
  }

  private complete(signal: AbortSignal) {
    if (signal.aborted || this.lease?.session !== this.sectionSession(true, "including-ingress")?.session) return false;
    this.pending = undefined;
    return true;
  }

  private submit = (input: Setup | null) => {
    if (!input || (input.provider === "Home Assistant" && this.settings?.ingressPath)) return this.fail("invalid");
    const work = this.begin();
    if (!work) return;
    void enroll(work.runtime, work.port, work.signal, input).then((result) => {
      if (!this.complete(work.signal)) return;
      if ("error" in result) this.fail(result.error);
      else if (result.data) this.show({ kind: "sensors", review: result.data });
      else this.reload();
    });
  };

  private discover = (connection: Connection) => {
    const replace = "replace" in this.page ? this.page.replace : undefined;
    const work = this.begin();
    if (!work) return;
    void run(work.runtime, work.signal, ["device-discovery", connection.source], (context) =>
      work.port.discover(connection, context),
    ).then((answer) => {
      if (!this.complete(work.signal)) return;
      const result = "error" in answer ? answer : catalog(connection, answer.data);
      if ("error" in result) this.fail(result.error);
      else this.show({ kind: "pick", connection, choices: result.data, ...(replace && { replace }) });
    });
  };

  protected override updated() {
    if (!this.focusKey || !this.settings?.visible) return;
    focusStep(this, this.focusKey);
    this.focusKey = undefined;
  }

  protected override render() {
    const settings = this.settings;
    if (!settings || !this.lease) return nothing;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) this.back();
    };
    return html`<div tabindex="-1" id="devices" @keydown=${onKey}>
      <div class="settings-page-columns">${this.content(settings)}</div></div>`;
  }

  private content(settings: NonNullable<SettingsDevices["settings"]>) {
    const result = this.reader.value;
    const page = this.page;
    if (page.kind === "error" && page.problem === "denied") return warning("denied");
    if (result?.status === "failed") return html`${warning("unavailable")}${action("Try again", this.reload)}`;
    if (result?.status !== "ready" || result.refreshing) return html`<p role="status">Loading connections…</p>`;
    if ("error" in result.data) return html`${warning(result.data.error)}${action("Try again", this.reload)}`;
    return screen(
      {
        settings,
        connections: result.data.data,
        flow: this.bindingFlow(page),
        show: this.show,
        back: this.back,
        submit: this.submit,
        reload: this.reload,
        discover: this.discover,
      },
      page,
    );
  }

  private bindingFlow(page: Screen) {
    return {
      candidate: "candidate" in page ? page.candidate : undefined,
      link: page.kind === "assignment" ? page.link : undefined,
      open: this.open,
      change: this.change,
      done: this.done,
      deny: this.deny,
    };
  }
}

customElements.define("settings-devices", SettingsDevices);
