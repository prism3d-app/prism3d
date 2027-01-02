import type { CatalogPart } from "@prism3d/shared/hardware-catalog";
import { ResourceController, runtimeFor } from "@prism3d/shared/runtime";
import type { LitElement } from "lit";
import type { PrinterModel } from "../../fleet-data/printers";
import { modelsResource } from "../../fleet-data/resources";
import { type CatalogFilters, searchParts } from "./catalog-facts";
import { allCatalogParts, filterChips } from "./catalog-filters";
import { catalogDraft } from "./catalog-form";
import { catalogSearch, catalogSelection, chooseWhatToAdd, confirmUnlink } from "./catalog-screens";
import { customDraft, customPartForm } from "./custom-part-form";
import type { FitKind } from "./fit-fields";
import type { IndividualPart, ListedPart, PartKind } from "./individual-api";
import { type PartIntakeFailure, type PartIntakeResult, type PartIntakeWrite, savePart } from "./part-intake-api";
import type { PartDraft } from "./part-intake-fields";

type Search = {
  readonly kind: "search";
  readonly part: IndividualPart | undefined;
  readonly query: string;
  readonly expanded: boolean;
  readonly filters: CatalogFilters;
};

type Choose = { readonly kind: "choose" };
type Stage =
  | Choose
  | Search
  | { readonly kind: "select"; readonly from: Search; readonly entry: CatalogPart }
  | { readonly kind: "custom"; readonly from: Choose | Search }
  | { readonly kind: "unlink"; readonly part: IndividualPart };

const errors: Record<PartIntakeFailure, string> = {
  changed: "The part changed. Go back and review its current details.",
  invalid: "The part was not saved. Check the details and try again.",
  no_access: "This session cannot change the part.",
  unconfirmed: "Could not confirm the save. Go back and check the inventory before trying again.",
};

function shelfNames(parts: readonly ListedPart[]) {
  return [
    ...new Set(
      parts.flatMap(({ place, return_shelf }) =>
        place.kind === "shelf" ? [place.name] : return_shelf ? [return_shelf] : [],
      ),
    ),
  ].sort();
}

export class PartIntake {
  private stage: Stage | undefined;
  private saving = false;
  private blocked = false;
  private error: string | undefined;
  private customKind: PartKind | undefined;
  private fit: FitKind = "unknown";
  private readonly models: ResourceController<PrinterModel[]>;

  constructor(
    private readonly host: LitElement,
    private readonly focus: (selector: string) => void,
    private readonly supply: () => void,
    private readonly saved: (id: string, message: string) => void,
  ) {
    this.models = new ResourceController(host);
  }

  reset() {
    this.stage = undefined;
    this.saving = false;
    this.blocked = false;
    this.error = undefined;
    this.customKind = undefined;
    this.fit = "unknown";
    this.models.use(undefined, undefined);
  }

  start = () => this.show({ kind: "choose" });
  link = (part: IndividualPart) => this.startSearch(part);
  unlink = (part: IndividualPart) => this.show({ kind: "unlink", part });

  private get runtime() {
    return runtimeFor(this.host.ownerDocument);
  }

  private show(stage?: Stage, focus = "h1") {
    this.reset();
    this.stage = stage;
    this.focus(focus);
    this.host.requestUpdate();
  }

  private startSearch(part?: IndividualPart) {
    this.show({ kind: "search", part, query: "", expanded: false, filters: allCatalogParts }, "[data-catalog-search]");
  }

  private startCustom(from: Choose | Search) {
    this.show({ kind: "custom", from }, "[data-custom-part-name]");
  }

  private chooseFit = (fit: FitKind) => {
    this.fit = fit;
    this.models.use(this.runtime, fit === "models" ? modelsResource : undefined);
    this.host.requestUpdate();
  };

  private cancel = () => {
    if (this.saving) return;
    this.show();
  };

  private chooseSupply = () => {
    this.reset();
    this.supply();
  };

  private renderSearch(stage: Search) {
    const change = (change: Partial<Search>) => {
      this.stage = { ...stage, ...change, expanded: false };
      this.host.requestUpdate();
    };
    return catalogSearch({
      ...stage,
      results: searchParts(stage.query, stage.filters, stage.part?.details.kind),
      chips: stage.part ? undefined : filterChips(stage.filters, (filters) => change({ filters })),
      find: (query) => change({ query }),
      pick: (entry) => this.show({ kind: "select", entry, from: stage }),
      showAll: () => {
        this.stage = { ...stage, expanded: true };
        this.focus("[data-catalog-search]");
        this.host.requestUpdate();
      },
      back: stage.part ? this.cancel : this.start,
      cancel: this.cancel,
      custom: () => this.startCustom(stage),
    });
  }

  private get formActions() {
    return { saving: this.saving, blocked: this.blocked, error: this.error, cancel: this.cancel };
  }

  render(parts: readonly ListedPart[]) {
    const stage = this.stage;
    switch (stage?.kind) {
      case "choose":
        return chooseWhatToAdd({
          catalog: () => this.startSearch(),
          custom: () => this.startCustom(stage),
          supply: this.chooseSupply,
          cancel: this.cancel,
        });
      case "search":
        return this.renderSearch(stage);
      case "select":
        return catalogSelection(
          stage.entry,
          shelfNames(parts),
          { ...this.formActions, part: stage.from.part, back: () => this.show(stage.from, "[data-catalog-search]") },
          (data) => this.confirm(catalogDraft(stage.entry, data, stage.from.part)),
        );
      case "custom":
        return this.renderCustom(stage.from, shelfNames(parts));
      case "unlink":
        return confirmUnlink(stage.part, this.formActions, () => this.confirmUnlink(stage.part));
      case undefined:
        return undefined;
    }
  }

  private renderCustom(from: Choose | Search, shelves: readonly string[]) {
    return customPartForm({
      ...this.formActions,
      shelves,
      kind: this.customKind,
      chooseKind: (kind) => {
        this.customKind = kind;
        this.host.requestUpdate();
      },
      fit: this.fit,
      models: this.models.value,
      chooseFit: this.chooseFit,
      retryModels: () => this.models.retry(),
      back: () => this.show(from, from.kind === "search" ? "[data-catalog-search]" : "h1"),
      submit: (data) => this.confirm(customDraft(data)),
    });
  }

  private confirm(draft: PartDraft) {
    if ("error" in draft) {
      this.setError(draft.error, false);
      return;
    }
    void this.write(draft);
  }

  private confirmUnlink({ id, revision }: IndividualPart) {
    void this.write({ kind: "link", id, revision, reference: { catalog_entry: null, catalog_size: null } });
  }

  private setError(message: string, blocked: boolean) {
    this.error = message;
    this.blocked = blocked;
    this.focus("[data-part-intake-feedback]");
    this.host.requestUpdate();
  }

  private async write(change: PartIntakeWrite) {
    if (this.saving || this.blocked) return;
    const stage = this.stage;
    const session = this.runtime.session;
    this.saving = true;
    this.error = undefined;
    this.host.requestUpdate();
    const result = await this.runtime
      .mutate(savePart, change)
      .catch((): PartIntakeResult => ({ status: "unconfirmed" }));
    if (!this.host.isConnected || this.runtime.session !== session || this.stage !== stage) return;
    this.saving = false;
    if (result.status !== "saved") {
      this.setError(errors[result.status], result.status !== "invalid");
      return;
    }
    const [id] = result.ids;
    if (!id) return this.setError(errors.unconfirmed, true);
    this.reset();
    this.saved(id, savedMessage(change));
  }
}

function savedMessage(change: PartIntakeWrite) {
  if (change.kind === "add") {
    return change.quantity === 1 ? `${change.details.name} added.` : `${change.quantity} parts added.`;
  }
  return change.reference.catalog_entry ? "Linked to the catalog." : "Unlinked from the catalog.";
}
