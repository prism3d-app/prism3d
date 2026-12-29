import { ResourceController, runtimeFor, type Session } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import { CalendarRefresh } from "../../fleet-data/calendar-refresh";
import { maintenancePath } from "../../fleet-data/maintenance";
import { type MaintenanceGroup, type MaintenancePreference, maintenancePreference } from "../../settings/preferences";
import {
  type Change,
  type ChangeResult,
  changeLog,
  type Entry,
  type LogAnswer,
  logResource,
  namesResource,
  type Printer,
  type ProfileId,
  visibleProfiles,
  type WriteResult,
} from "./api";
import { editor } from "./editor-view";
import { StockChoices } from "./part-use";
import {
  heading,
  type Notice,
  noticeBanner,
  type PageActions,
  readStatus,
  type View,
  type ViewOptions,
  work,
} from "./presentation";
import "./maintenance.css";

class Maintenance extends LitElement {
  private readonly log = new ResourceController<LogAnswer>(this);
  private readonly authors = new ResourceController<ReadonlyMap<ProfileId, string>>(this);
  private readonly preference = new ResourceController<MaintenancePreference | null>(this);
  private readonly stock = new StockChoices(this);
  private profiles: string | undefined;
  private view: View = { kind: "log" };
  private groupChoice: MaintenanceGroup | undefined;
  private readonly receipts = new Map<string, string>();
  private session: Session | null = null;
  private pending: Change | undefined;
  private notice: Notice | undefined;
  private focusNext: string | undefined;
  private focusCompletion: string | undefined;

  constructor() {
    super();
    new CalendarRefresh(this, () => {
      this.receipts.clear();
      this.log.retry();
    });
  }

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    const runtime = runtimeFor(this.ownerDocument);
    this.log.use(runtime, logResource);
    this.preference.use(runtime, maintenancePreference);
    this.ownerDocument.defaultView?.addEventListener("pageshow", this.restoreVisit);
  }

  override disconnectedCallback() {
    this.ownerDocument.defaultView?.removeEventListener("pageshow", this.restoreVisit);
    this.resetVisit();
    super.disconnectedCallback();
  }

  private restoreVisit = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    this.resetVisit();
    this.log.retry();
    this.preference.retry();
    this.requestUpdate();
  };

  protected override willUpdate() {
    const runtime = runtimeFor(this.ownerDocument);
    if (this.session !== runtime.session) {
      this.session = runtime.session;
      this.resetVisit();
    }
    this.stock.show(runtime, this.view.kind === "details" ? this.view.entry : undefined);
    const ids = visibleProfiles(this.data, this.selected);
    const key = JSON.stringify(ids);
    if (key !== this.profiles) {
      this.profiles = key;
      this.authors.use(runtime, ids.length > 0 ? namesResource(ids) : undefined);
    }
  }

  protected override updated() {
    if (this.focusCompletion) {
      const entry = this.focusCompletion;
      const button = Array.from(this.querySelectorAll<HTMLButtonElement>("[data-maintenance-completion]")).find(
        (button) => button.dataset["maintenanceCompletion"] === entry,
      );
      if (button) {
        this.focusCompletion = undefined;
        button.focus();
      }
    }
    if (!this.focusNext) return;
    (this.querySelector<HTMLElement>(this.focusNext) ?? this.querySelector<HTMLElement>("h1"))?.focus();
    this.focusNext = undefined;
  }

  private get selected() {
    return new URLSearchParams(this.ownerDocument.location.search).get("printer");
  }

  private get group(): MaintenanceGroup {
    if (this.groupChoice) return this.groupChoice;
    const read = this.preference.value;
    if (read?.status === "ready" && read.data && read.data.profileScope === this.session?.access.profile) {
      return read.data.group;
    }
    return "due";
  }

  private get data() {
    const value = this.log.value;
    return value?.status === "ready" && value.data.status === "ready" ? value.data.log : undefined;
  }

  private href = (printer?: Printer) => appHref(maintenancePath(printer?.id), this.ownerDocument);

  private profileName = (profile: ProfileId) => {
    const read = this.authors.value;
    return (
      (read?.status === "ready" ? read.data.get(profile) : undefined) ??
      (profile === this.session?.access.profile ? "You" : undefined)
    );
  };

  private resetVisit() {
    this.view = { kind: "log" };
    this.pending = undefined;
    this.notice = undefined;
    this.focusNext = undefined;
    this.focusCompletion = undefined;
    this.groupChoice = undefined;
    this.receipts.clear();
  }

  private show = (view: View, { notice, focus = true }: ViewOptions = {}) => {
    if (focus)
      this.focusNext =
        this.view.kind === "edit-hours" && view.kind === "log"
          ? "[data-maintenance-hours-edit]"
          : ".printers-maintenance-title[tabindex]";
    this.view = view;
    this.notice = notice;
    this.requestUpdate();
  };

  private write = async (change: Change) => {
    if (this.pending) return;
    this.pending = change;
    this.notice = undefined;
    this.requestUpdate();
    const result = await runtimeFor(this.ownerDocument)
      .mutate(changeLog, change)
      .catch((): WriteResult => "failed");
    if (!this.isConnected || this.pending !== change) return;
    this.pending = undefined;
    this.trackCompletion(change, result);
    this.finishWrite(typeof result === "string" ? result : "saved");
  };

  private trackCompletion(change: Change, result: ChangeResult) {
    if (typeof result !== "string" && change.kind === "complete") {
      this.receipts.set(change.task.id, result.entry);
      this.focusCompletion = result.entry;
    }
    if (result === "saved" && change.kind === "remove") {
      const { id, task_id } = change.entry;
      if (task_id && this.receipts.get(task_id) === id) this.receipts.delete(task_id);
    }
  }

  private finishWrite(result: WriteResult) {
    if (result === "failed" || result === "invalid" || result === "maintenance_hours_required") {
      this.notice = result;
      this.focusNext = "[data-maintenance-notice]";
      this.requestUpdate();
      return;
    }
    const notice = result === "missing" || result === "forbidden" || result === "task_off" ? result : undefined;
    this.show({ kind: "log" }, { notice, focus: this.view.kind !== "log" });
  }

  private get actions(): PageActions {
    return {
      busy: this.pending !== undefined,
      admin: this.session?.access.role === "admin",
      href: this.href,
      show: this.show,
      write: this.write,
      author: (entry: Entry) => this.profileName(entry.author_id) ?? "Unknown profile",
      profileName: this.profileName,
      stock: this.stock.items,
    };
  }

  private selectGroup = (group: MaintenanceGroup) => {
    this.groupChoice = group;
    this.requestUpdate();
  };

  protected override render() {
    const data = this.data;
    const selected = data?.printers.find(({ id }) => id === this.selected);
    const addressed = this.selected !== null;
    const view = this.view;
    const actions = this.actions;
    const title = heading(selected, addressed, view.kind !== "log", actions);
    if (!data) {
      return html`${title}${readStatus(
        this.log.value,
        () => this.log.retry(),
        () => this.ownerDocument.defaultView?.location.reload(),
      )}`;
    }
    if (!selected && addressed) {
      return html`${title}<p role="status" data-result="printer-unavailable">This printer is not available.</p>`;
    }
    return html`
      ${title}
      ${this.notice ? noticeBanner(this.notice) : nothing}
      ${
        view.kind === "log"
          ? work(data, selected, {
              ...actions,
              receipts: this.receipts,
              grouping: { group: this.group, select: this.selectGroup },
            })
          : editor(data, view, selected, actions)
      }`;
  }
}

export { Maintenance as element };
