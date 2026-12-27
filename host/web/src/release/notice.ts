/** The shell's own message above the page: loading, or why nothing is shown. */
export class ShellNotice {
  #shown: HTMLElement | undefined;

  constructor(private readonly main: HTMLElement) {}

  status(text: string) {
    this.#text("status", text);
  }

  unavailable(label: string) {
    const alert = this.#text("alert", `${label} could not load. Reload the page to try again.`);
    alert.dataset["error"] = "publication_unavailable";
  }

  replace(notice: HTMLElement) {
    this.clear();
    this.#shown = notice;
    this.main.prepend(notice);
  }

  clear() {
    this.#shown?.remove();
    this.#shown = undefined;
  }

  #text(role: "alert" | "status", text: string) {
    const notice = this.main.ownerDocument.createElement("p");
    notice.setAttribute("role", role);
    notice.dataset["shellNotice"] = "";
    notice.textContent = text;
    this.replace(notice);
    return notice;
  }
}
