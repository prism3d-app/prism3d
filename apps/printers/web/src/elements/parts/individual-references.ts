import { type BrowserRuntime, ResourceController, type Session } from "@prism3d/shared/runtime";
import type { LitElement } from "lit";
import { type ReadAnswer, readyData } from "../../fleet-data/parts";
import type { PrinterModel } from "../../fleet-data/printers";
import { modelsResource } from "../../fleet-data/resources";
import { authorNamesResource } from "./api";
import { type IndividualDetail, type ListedPart, type PrinterOption, partPrinters } from "./individual-api";
import { partAuthors, refersToPrinter } from "./individual-view";

export class IndividualReferences {
  private readonly printers: ResourceController<ReadAnswer<PrinterOption[]>>;
  private readonly models: ResourceController<PrinterModel[]>;
  private readonly authors: ResourceController<ReadonlyMap<string, string>>;
  private readPrinters = false;
  private readModels = false;
  private namesKey = "";

  constructor(host: LitElement) {
    this.printers = new ResourceController(host);
    this.models = new ResourceController(host);
    this.authors = new ResourceController(host);
  }

  get printerRead() {
    return this.printers.value;
  }

  get printerNames() {
    return readyData(this.printers.value) ?? [];
  }

  get modelNames() {
    return this.models.value?.status === "ready" ? this.models.value.data : [];
  }

  refreshPrinters() {
    this.printers.retry();
  }

  observe(
    runtime: BrowserRuntime,
    parts: readonly ListedPart[],
    detail: IndividualDetail | undefined,
    moving: boolean,
  ) {
    const wantPrinters = moving || refersToPrinter(parts, detail);
    if (wantPrinters !== this.readPrinters) {
      this.readPrinters = wantPrinters;
      this.printers.use(runtime, wantPrinters ? partPrinters : undefined);
    }
    const wantModels = parts.some(({ details }) => details.fit.kind === "models");
    if (wantModels !== this.readModels) {
      this.readModels = wantModels;
      this.models.use(runtime, wantModels ? modelsResource : undefined);
    }
    const ids = partAuthors(detail);
    const key = ids.join(",");
    if (this.namesKey !== key) {
      this.namesKey = key;
      this.authors.use(runtime, ids.length ? authorNamesResource(ids) : undefined);
    }
  }

  author(actor: IndividualDetail["history"][number]["actor"], session: Session | null) {
    if (actor.kind === "printer") return "Reported by the printer";
    if (actor.kind === "factory") return `Factory setup · catalog ${actor.catalog_version}`;
    const names = this.authors.value;
    return (
      (names?.status === "ready" ? names.data.get(actor.profile_id) : undefined) ??
      (session?.access.profile === actor.profile_id ? "You" : "Unknown profile")
    );
  }
}
