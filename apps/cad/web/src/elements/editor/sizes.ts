import { html, nothing } from "lit";
import type { SingleCommand } from "../../design/apply";
import type { Design, Parameter, Step } from "../../design/design";
import { type ParameterUse, parameterUses } from "../../design/parameter-uses";
import type { OpenDesign } from "../../open/open-design";
import { STEP_TYPES } from "../../step-types";
import type { CadEditor } from "./editor";
import { refusedField, type SizeIssue, sizeNotices, sizeRefusal, unconfirmedSize } from "./size-messages";
import {
  type SizeDestination,
  type SizeDraft,
  type SizeFields,
  type SizeUseRow,
  sameSizeFields,
  sizeForm,
  sizeList,
  stepSizeUse,
  usedSize,
} from "./sizes-card";
import { withUnit } from "./sketch-input";

type Mode =
  | { readonly kind: "list"; readonly change?: SizeChange }
  | { readonly kind: "edit"; readonly draft: SizeDraft; readonly pending?: true }
  | { readonly kind: "used"; readonly id: string };

type ParameterCommand = Extract<SingleCommand, { type: `parameter.${string}` }>;
interface SizeChange {
  readonly revision: number;
  readonly command: ParameterCommand["type"];
  readonly parameter?: string;
}

function editable(open: OpenDesign) {
  const { shown, editing, agent } = open;
  return !editing?.readOnly && !agent.busy && !shown.unavailable && shown.stopped !== "fault" && !shown.isBuilding;
}

const title = "#cad-size-title";
const nameField = "#cad-size-name";
const formulaField = "#cad-size-value";
const manage = ".cad-editor-manage-sizes";

/** This card owns drafts only; the open design owns every saved size and its history. */
export class CadSizes {
  #mode: Mode | undefined;

  constructor(
    private readonly host: CadEditor,
    private readonly destination: (step: Step, field: string, back: () => void) => SizeDestination,
  ) {}

  get editing() {
    return this.#mode?.kind === "edit";
  }

  reset() {
    this.#mode = undefined;
  }

  #show(mode: Mode | undefined, focus?: string) {
    this.#mode = mode;
    this.host.requestUpdate();
    if (focus)
      void this.host.updateComplete.then(() => {
        if (this.#mode === mode) this.host.querySelector<HTMLElement>(focus)?.focus();
      });
  }

  #list = () => this.#show({ kind: "list" }, title);
  #close = () => this.#show(undefined, manage);

  escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || !this.#mode) return false;
    if (this.#mode.kind !== "edit" || !this.#mode.pending) this.#close();
    return true;
  }

  trigger(open: OpenDesign, disabled: boolean) {
    return html`<div class="cad-editor-sizes-trigger">
      <h2 class="cad-editor-sizes-heading">Sizes</h2>
      ${
        editable(open)
          ? html`<button type="button" class="chip" aria-label="Add size" ?disabled=${disabled || this.editing}
              @click=${this.#add}>+ Add</button>`
          : nothing
      }
      <button type="button" data-action="text" class="cad-editor-manage-sizes" aria-expanded=${!!this.#mode}
        ?disabled=${disabled || this.editing} @click=${() => (this.#mode ? this.#close() : this.#list())}>Manage sizes</button>
    </div>`;
  }

  #add = () => this.#edit();

  #edit = (original?: Parameter, focus = nameField) => {
    const open = this.host.design;
    if (!open || !editable(open)) return;
    const fields = original ?? { name: "", note: "", kind: "length", value: "" };
    const draft: SizeDraft = { fields, ...(original && { original }), revision: open.shown.state.number };
    this.#show({ kind: "edit", draft }, focus);
  };

  #change = (name: keyof SizeFields, value: string) => {
    const mode = this.#mode;
    if (mode?.kind !== "edit" || mode.pending) return;
    this.#show({
      kind: "edit",
      draft: { ...mode.draft, fields: { ...mode.draft.fields, [name]: value }, issue: undefined, invalid: undefined },
    });
  };

  #save = () => {
    const open = this.host.design;
    if (!open || this.#mode?.kind !== "edit") return;
    const { original, fields } = this.#mode.draft;
    const { kind, name, note } = fields;
    const unit = kind === "length" ? open.shown.state.design.units : "deg";
    const value = kind === "number" ? fields.value : withUnit(fields.value, unit);
    const input = { name: name.trim(), kind, value, note };
    if (original && sameSizeFields(input, original)) {
      this.#list();
      return;
    }
    void this.#run(
      original ? { type: "parameter.change", parameter: original.id, ...input } : { type: "parameter.add", ...input },
    );
  };

  #move = (direction: -1 | 1) => {
    const open = this.host.design;
    const parameter = this.#mode?.kind === "edit" && this.#mode.draft.original?.id;
    if (!open || !parameter) return;
    const { parameters } = open.shown.state.design;
    const at = parameters.findIndex(({ id }) => id === parameter);
    if (at < 0 || !parameters[at + direction]) return;
    const before = parameters[direction < 0 ? at - 1 : at + 2]?.id;
    void this.#run({ type: "parameter.move", parameter, ...(before && { before }) });
  };

  #remove = () => {
    const parameter = this.#mode?.kind === "edit" && this.#mode.draft.original?.id;
    if (parameter) void this.#run({ type: "parameter.remove", parameter });
  };

  async #run(command: ParameterCommand) {
    const open = this.host.design;
    const mode = this.#mode;
    if (!open || mode?.kind !== "edit" || mode.pending || !editable(open)) return;
    const { draft } = mode;
    const state = open.shown.state;
    if (draft.revision !== state.number)
      return this.#error(draft, sizeRefusal({ code: "changed", state: state.number }, state.design));
    const pending = { ...mode, pending: true } as const;
    this.#show(pending);
    const answer = await open.run(command);
    if (this.#mode !== pending || this.host.design !== open) return;
    this.#completed(draft, command, state.design, open.shown.state.number, answer);
  }

  #error(draft: SizeDraft, issue: SizeIssue, invalid?: SizeDraft["invalid"]) {
    this.#show({ kind: "edit", draft: { ...draft, issue, invalid } }, invalid ? `#cad-size-${invalid}` : title);
  }

  #completed(
    draft: SizeDraft,
    command: ParameterCommand,
    design: Design,
    revision: number,
    answer: Awaited<ReturnType<OpenDesign["run"]>>,
  ) {
    if (answer?.ok) {
      const parameter = "parameter" in command ? command.parameter : answer.value[0];
      const change = { revision, command: command.type, ...(parameter && { parameter }) };
      this.#show({ kind: "list", change }, title);
      return;
    }
    if (!answer) return this.#error(draft, unconfirmedSize);
    const { refusal } = answer;
    if (refusal.code === "in-use" && command.type === "parameter.remove") {
      this.#show({ kind: "used", id: command.parameter }, title);
      return;
    }
    this.#error(draft, sizeRefusal(refusal, design), refusedField(refusal));
  }

  #useRow(use: ParameterUse, canEdit: boolean): SizeUseRow {
    if (use.kind === "step") {
      const site = this.destination(use.step, use.field, this.#list);
      return stepSizeUse(use.step.name, use.text, canEdit ? site : { label: site.label });
    }
    const { parameter } = use;
    return {
      title: `${parameter.name} · Value or formula`,
      text: parameter.value,
      ...(canEdit && { label: "Open formula", open: () => this.#edit(parameter, formulaField) }),
    };
  }

  render(open: OpenDesign) {
    const mode = this.#mode;
    if (!mode) return nothing;
    const { design } = open.shown.state;
    const canEdit = editable(open);
    if (mode.kind === "edit")
      return sizeForm(
        mode.draft,
        design,
        { change: this.#change, save: this.#save, cancel: this.#list, move: this.#move, remove: this.#remove },
        !canEdit || !!mode.pending,
        !!mode.pending,
      );
    const change = mode.kind === "list" ? mode.change : undefined;
    const notice = change?.revision === open.shown.state.number ? change : undefined;
    const usage = mode.kind === "used" ? this.#usage(design, mode.id, canEdit) : undefined;
    return usage ?? this.#renderList(design, canEdit, notice);
  }

  #usage(design: Design, id: string, canEdit: boolean) {
    const parameter = design.parameters.find((item) => item.id === id);
    if (!parameter) return undefined;
    const uses = parameterUses(design, parameter.name, STEP_TYPES);
    if (!uses.length) return undefined;
    return usedSize(
      parameter.name,
      uses.map((use) => this.#useRow(use, canEdit)),
      this.#list,
    );
  }

  #renderList(design: Design, canEdit: boolean, change?: SizeChange) {
    const review = canEdit && change ? this.#review(design, change) : undefined;
    return sizeList(
      design.parameters,
      canEdit ? this.#add : undefined,
      canEdit ? this.#edit : undefined,
      this.#close,
      change && sizeNotices[change.command],
      review,
    );
  }

  #review(design: Design, change: SizeChange) {
    const parameter = design.parameters.find(({ id }) => id === change.parameter);
    if (!parameter || change.command === "parameter.add") return undefined;
    const formulas = parameterUses(design, parameter.name, STEP_TYPES).filter((use) => use.kind === "step");
    const [use] = formulas;
    return use && formulas.length === 1 ? this.destination(use.step, use.field, this.#list) : undefined;
  }
}
