import { nothing, render, type TemplateResult } from "lit";

/** One narrow dialog surface owns focus across transitions between part actions. */
export class PartDialog {
  readonly element: HTMLDialogElement;
  opener: HTMLElement | undefined;

  constructor(
    private readonly host: HTMLElement,
    cancel: () => void,
  ) {
    this.element = host.ownerDocument.createElement("dialog");
    this.element.className = "slicer-page-plate-dialog";
    this.element.addEventListener("cancel", (event) => {
      event.preventDefault();
      cancel();
    });
  }

  show(label: string, content: TemplateResult, event?: Event) {
    if (event?.currentTarget instanceof HTMLElement) this.opener = event.currentTarget;
    this.element.setAttribute("aria-label", label);
    render(content, this.element);
    if (!this.element.open) {
      this.host.append(this.element);
      this.element.showModal();
    }
    this.element.querySelector<HTMLElement>("[autofocus]")?.focus();
  }

  close() {
    this.element.close();
    this.element.remove();
    render(nothing, this.element);
    this.opener?.focus();
    this.opener = undefined;
  }
}
