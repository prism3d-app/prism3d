import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import { providerChoices } from "../../discover/providers";
import { ReferenceReturn } from "../../discover/reference-return";
import { SubmittedSearch } from "../../discover/search";
import { DiscoverHandoff } from "../../intake/discover-handoff";
import { type ReturnPoint, signInHref } from "../../screen/navigation";
import { projectsHref, projectsIngress } from "../../screen/owner";
import { importLink } from "../../screen/ui";
import type { DiscoverSettings } from "../../settings/discover/api";
import { DiscoverConnections } from "./connections";
import { searchForm } from "./controls";
import { ModelDetails } from "./details";
import {
  catalogNotice,
  providerFlags,
  providerNotice,
  type Recovery,
  settingsNotice,
  setup,
  signInNotice,
} from "./feedback";
import type { ImportAction } from "./gallery";
import { Masonry } from "./masonry";
import { submittedResults } from "./results";
import "./discover.css";
import "./details.css";
import "../../intake/discover-handoff.css";

let nextDiscover = 0;
class ProjectsDiscover extends LitElement {
  static override properties = {
    runtime: { attribute: false },
    arrived: { type: Boolean },
  };

  declare runtime: BrowserRuntime | undefined;
  declare arrived: boolean | undefined;
  private activeRuntime: BrowserRuntime | undefined;
  private session: BrowserRuntime["session"] | undefined;
  private readonly connections = new DiscoverConnections(this);
  private readonly search = new SubmittedSearch(this, () => this.connections.engines.retry());
  private readonly titlePrefix = `projects-discover-${++nextDiscover}`;
  private readonly details = new ModelDetails(this, `${this.titlePrefix}-details`);
  private readonly handoff = new DiscoverHandoff(this);
  private readonly reference = new ReferenceReturn(this);
  private input = "";
  private selected: string | undefined;
  private readonly excluded = new Set<string>();
  private readonly failedThumbnails = new Set<string>();
  private signInRequested = false;

  constructor() {
    super();
    new Masonry(this);
  }
  protected override createRenderRoot() {
    return this;
  }

  protected override willUpdate() {
    const runtime = this.runtime ?? runtimeFor(this.ownerDocument);
    if (this.activeRuntime !== runtime || this.session !== runtime.session) {
      this.reset();
      this.activeRuntime = runtime;
      this.session = runtime.session;
    }
    this.connections.use(runtime);
    this.search.use(runtime);
    this.handoff.use(this.signedOut ? undefined : runtime, this.connections.intakeLibrary);
  }

  protected override updated(changed: PropertyValues<this>) {
    if (!this.isConnected) return;
    if (changed.has("arrived") && this.arrived) this.querySelector<HTMLElement>("h1")?.focus();
    this.details.sync(!this.signedOut);
    this.reference.restore(
      Boolean(this.connections.intakeLibrary && this.querySelector(".projects-discover-view-results")),
    );
    if (this.signedOut && this.session && this.session.access.role !== "guest") this.requireSignIn();
  }

  parkForReference(point: ReturnPoint) {
    if (this.signedOut) return undefined;
    const { activeRuntime, session } = this;
    this.reference.point = point;
    return () => activeRuntime?.session === session;
  }

  override disconnectedCallback() {
    if (this.reference.point) this.details.suspend();
    else this.reset();
    super.disconnectedCallback();
  }

  private reset() {
    this.reference.point = undefined;
    this.input = "";
    this.selected = undefined;
    this.excluded.clear();
    this.failedThumbnails.clear();
    this.search.reset();
    this.details.reset();
    this.signInRequested = false;
  }

  private get signedOut() {
    return this.connections.signedOut || this.search.state?.status === "signed_out";
  }

  protected override render() {
    const canImport = !this.signedOut && this.connections.canImport;
    const results = this.search.state?.matches?.results ?? [];
    const importAction: ImportAction = (result) => (canImport ? this.handoff.action(result) : nothing);
    return html`
      <header class="projects-discover-view-header">
        <h1 class="projects-discover-view-title" tabindex="-1">Discover</h1>
        ${canImport ? importLink({ results }, "projects-discover-view-primary") : nothing}
      </header>
      ${this.body(importAction)}
      ${this.signedOut ? nothing : this.details.render(importAction)}
      ${this.signedOut ? nothing : this.handoff.render()}
    `;
  }

  private body(importAction: ImportAction) {
    if (this.signedOut) return signInNotice(this.ownerDocument);
    const { connections } = this;
    const { configuration: settings } = connections;
    const state = connections.settings.value?.status;
    const failed = state === "failed" || state === "not-installed";
    const notice = failed
      ? settingsNotice(Boolean(settings), state === "failed", () => connections.settings.retry())
      : nothing;
    if (!settings) return failed ? notice : html`<p role="status">Loading Discover…</p>`;
    return html`${notice}${this.configured(settings, importAction)}`;
  }

  private configured(settings: DiscoverSettings, importAction: ImportAction) {
    const { catalog, checkingEngines } = this.connections;
    if (checkingEngines && this.needsInitialEngineChoice(settings))
      return html`<p role="status">Loading search providers…</p>`;
    const providers = providerChoices(settings, catalog, checkingEngines, this.search.blocked, this.selected);
    const settingsHref = projectsHref(this.ownerDocument, "/settings?category=projects");
    if (!providers.active) return setup(settings, settingsHref);
    const recovery = {
      settings: settingsHref,
      switchProvider: providers.canSwitch ? () => this.focusControl("select") : undefined,
    };
    const flags = providerFlags(providers.active, settings, catalog);
    return html`
      ${this.form(settings, providers)}
      ${this.connections.catalogUnavailable(providers.active.id) ? catalogNotice(() => this.connections.engines.retry()) : nothing}
      ${providerNotice(providers.active, flags, this.search.state?.status, recovery)}
      ${this.results(settings, providers, flags.needsSetup, recovery, importAction)}
    `;
  }

  private needsInitialEngineChoice({ default_provider }: DiscoverSettings) {
    if (this.selected) return false;
    return !default_provider || default_provider === "searxng";
  }

  private form(settings: DiscoverSettings, providers: ReturnType<typeof providerChoices>) {
    const { active } = providers;
    const { communities } = settings;
    const domains = communities.map(({ domain }) => domain).filter((domain) => !this.excluded.has(domain));
    const query = this.input.trim();
    const waiting = this.search.state?.status === "pending" && !this.search.state.matches;
    return searchForm({
      input: this.input,
      providers,
      catalog: this.connections.catalog,
      communities,
      domains,
      ready: Boolean(active?.usable && query && domains.length && !waiting),
      onInput: (value) => {
        this.input = value;
        this.requestUpdate();
      },
      onProvider: (id) => {
        this.selected = id;
        this.requestUpdate();
      },
      onToggle: (domain, selected) => {
        if (selected) this.excluded.delete(domain);
        else this.excluded.add(domain);
        this.requestUpdate();
      },
      submit: () => {
        if (active?.usable) this.search.submit({ provider: active.id, query, domains });
      },
    });
  }

  private results(
    settings: DiscoverSettings,
    { active, choices }: ReturnType<typeof providerChoices>,
    needsSetup: boolean,
    recovery: Recovery,
    importAction: ImportAction,
  ) {
    const submitted = this.search.state?.request.scope;
    if (!submitted) return nothing;
    const provider = choices.find(({ id }) => id === submitted.provider)?.name ?? submitted.provider;
    return submittedResults({
      search: this.search,
      provider,
      staged: active?.id !== submitted.provider ? active?.name : undefined,
      isDefault: submitted.provider === settings.default_provider,
      setupAlreadyShown: needsSetup && active?.id === submitted.provider,
      communities: settings.communities,
      titlePrefix: this.titlePrefix,
      details: this.details,
      importAction,
      failedThumbnails: this.failedThumbnails,
      thumbnailFailed: (src) => {
        this.failedThumbnails.add(src);
        this.requestUpdate();
      },
      recovery,
      edit: () => this.focusControl("input[type=search]"),
      broaden: () => {
        const { provider, query } = submitted;
        this.input = query;
        this.excluded.clear();
        const domains = settings.communities.map(({ domain }) => domain);
        if (domains.length) this.search.submit({ provider, query, domains });
      },
    });
  }

  private focusControl(selector: string) {
    this.querySelector<HTMLElement>(`.projects-discover-view-search ${selector}`)?.focus();
  }

  private requireSignIn() {
    const page = this.ownerDocument;
    if (this.signInRequested || projectsIngress(page)) return;
    this.signInRequested = true;
    page.location.assign(signInHref(page));
  }
}

export { ProjectsDiscover as element };
