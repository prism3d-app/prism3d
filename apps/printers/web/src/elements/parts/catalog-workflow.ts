import type { CatalogPart } from "@prism3d/shared/hardware-catalog";
import { runtimeFor } from "@prism3d/shared/runtime";
import type { LitElement } from "lit";
import { type CatalogFailure, type CatalogResult, type CatalogWrite, saveCatalogPart } from "./catalog-api";
import { searchParts } from "./catalog-facts";
import { catalogDraft } from "./catalog-form";
import { catalogSearch, catalogSelection, chooseWhatToAdd, confirmUnlink } from "./catalog-screens";
import type { IndividualPart, ListedPart } from "./individual-api";

type Search = {
  readonly kind: "search";
  readonly part: IndividualPart | undefined;
  readonly query: string;
  readonly expanded: boolean;
};

type Stage =
  | { readonly kind: "choose" }
  | Search
  | { readonly kind: "select"; readonly from: Search; readonly entry: CatalogPart }
  | { readonly kind: "unlink"; readonly part: IndividualPart };

const errors: Record<CatalogFailure, string> = {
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

export class CatalogWorkflow {
  private stage: Stage | undefined;
  private saving = false;
  private blocked = false;
  private error: string | undefined;

  constructor(
    private readonly host: LitElement,
    private readonly focus: (selector: string) => void,
    private readonly supply: () => void,
    private readonly saved: (id: string, message: string) => void,
  ) {}

  reset() {
    this.stage = undefined;
    this.saving = false;
    this.blocked = false;
    this.error = undefined;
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
    this.show({ kind: "search", part, query: "", expanded: false }, "[data-catalog-search]");
  }

  private cancel = () => {
    if (this.saving) return;
    this.show();
  };

  private chooseSupply = () => {
    this.reset();
    this.supply();
  };

  private renderSearch(stage: Search) {
    return catalogSearch({
      ...stage,
      results: searchParts(stage.query, stage.part?.details.kind),
      find: (query) => {
        this.stage = { ...stage, query, expanded: false };
        this.host.requestUpdate();
      },
      pick: (entry) => this.show({ kind: "select", entry, from: stage }),
      showAll: () => {
        this.stage = { ...stage, expanded: true };
        this.focus("[data-catalog-search]");
        this.host.requestUpdate();
      },
      back: stage.part ? this.cancel : this.start,
      cancel: this.cancel,
    });
  }

  private get formActions() {
    return { saving: this.saving, blocked: this.blocked, error: this.error, cancel: this.cancel };
  }

  render(parts: readonly ListedPart[]) {
    const stage = this.stage;
    switch (stage?.kind) {
      case "choose":
        return chooseWhatToAdd(() => this.startSearch(), this.chooseSupply, this.cancel);
      case "search":
        return this.renderSearch(stage);
      case "select":
        return catalogSelection(
          stage.entry,
          shelfNames(parts),
          { ...this.formActions, part: stage.from.part, back: () => this.show(stage.from, "[data-catalog-search]") },
          (data) => this.confirmSelection(stage, data),
        );
      case "unlink":
        return confirmUnlink(stage.part, this.formActions, () => this.confirmUnlink(stage.part));
      case undefined:
        return undefined;
    }
  }

  private confirmSelection(stage: Extract<Stage, { kind: "select" }>, data: FormData) {
    const draft = catalogDraft(stage.entry, data, stage.from.part);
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
    this.focus("[data-catalog-feedback]");
    this.host.requestUpdate();
  }

  private async write(change: CatalogWrite) {
    if (this.saving || this.blocked) return;
    const stage = this.stage;
    const session = this.runtime.session;
    this.saving = true;
    this.error = undefined;
    this.host.requestUpdate();
    const result = await this.runtime
      .mutate(saveCatalogPart, change)
      .catch((): CatalogResult => ({ status: "unconfirmed" }));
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

function savedMessage(change: CatalogWrite) {
  if (change.kind === "add") {
    return change.quantity === 1 ? `${change.details.name} added.` : `${change.quantity} parts added.`;
  }
  return change.reference.catalog_entry ? "Linked to the catalog." : "Unlinked from the catalog.";
}
