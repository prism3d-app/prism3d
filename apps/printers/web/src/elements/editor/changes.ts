/** These appear only when the person asks to forget something. */
const forgets = (name: string) => name.startsWith("forget_");

/** Finds unsaved changes in a form that leaves its values to the browser. */
export class FormChanges {
  private form: HTMLFormElement | undefined;
  /** Each field as it was first shown. Some appear later, once the printer models are read. */
  private readonly shown = new Map<string, string>();

  mark(form: HTMLFormElement | null) {
    if (!form) return;
    if (form !== this.form) this.shown.clear();
    this.form = form;
    form.toggleAttribute("data-unsaved", this.changed(form));
  }

  private changed(form: HTMLFormElement) {
    let changed = false;
    for (const [name, entry] of new FormData(form)) {
      const value = String(entry);
      if (!this.shown.has(name)) this.shown.set(name, value);
      if (forgets(name) || this.shown.get(name) !== value) changed = true;
    }
    return changed;
  }
}
