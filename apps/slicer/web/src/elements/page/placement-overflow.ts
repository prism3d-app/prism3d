export type PlacementTier = "full" | "medium" | "tight" | "icons";

/** Which automatic actions leave the labelled toolbar. An unmeasured bar stays open. */
export function placementTier(width: number): PlacementTier {
  if (width <= 0 || width >= 1700) return "full";
  if (width >= 1220) return "medium";
  if (width >= 1024) return "tight";
  return "icons";
}

export function overflows(tier: PlacementTier, action: "reduce" | "orient") {
  if (tier === "tight") return true;
  return tier === "medium" && action === "reduce";
}

/** A dialog opened from a hidden overflow action returns focus to More. */
export function overflowOpener(opener: HTMLElement) {
  if (!opener.hasAttribute("data-overflow")) return opener;
  const more = opener.closest("slicer-placement-tools")?.querySelector<HTMLElement>("[data-placement-more]");
  return more instanceof HTMLElement && !more.hidden ? more : opener;
}

const shortcut = (button: HTMLButtonElement) =>
  button.dataset["keyLabel"] || button.getAttribute("aria-keyshortcuts")?.replace("+", " + ") || "";

function hint(button: HTMLButtonElement) {
  const label = shortcut(button);
  let node = button.querySelector<HTMLElement>("[data-key-hint]");
  if (!label) {
    node?.remove();
    return;
  }
  if (!node) {
    node = button.ownerDocument.createElement("span");
    node.dataset["keyHint"] = "";
    node.className = "slicer-page-key-hint";
    node.setAttribute("aria-hidden", "true");
    button.append(node);
  }
  if (node.textContent !== label) node.textContent = label;
  node.classList.toggle("slicer-page-key-hint-shown", button.hasAttribute("data-overflow") && !button.hidden);
}

function present(button: HTMLButtonElement, icons: boolean, menu: boolean) {
  button.querySelector(".slicer-page-tool-icon")?.classList.toggle("slicer-page-tool-icon-active", icons);
  button.querySelector("span:not([data-key-hint])")?.classList.toggle("slicer-page-tool-label-hidden", icons);
  button.classList.toggle("slicer-page-overflow-action", menu);
  const name = button.querySelector("span:not([data-key-hint])")?.textContent?.trim();
  if (icons && name) button.title = shortcut(button) ? `${name} (${shortcut(button)})` : name;
  else button.removeAttribute("title");
}

function placeAction(
  button: HTMLButtonElement,
  folded: boolean,
  open: boolean,
  icons: boolean,
  menu: HTMLElement | null,
  more: HTMLButtonElement | null,
  host: HTMLElement,
) {
  button.toggleAttribute("data-overflow", folded);
  button.hidden = folded && !open;
  present(button, icons, open);
  if (open && menu) menu.append(button);
  else if (more && button.parentElement !== host) host.insertBefore(button, more);
  hint(button);
  return folded;
}

/** Keep Reduce supports and Auto Orient on the bar, under More, or as icons. */
export class PlacementTools extends HTMLElement {
  #menuOpen = false;
  #observer: ResizeObserver | undefined;

  #changes: MutationObserver | undefined;

  connectedCallback() {
    this.#observer = new ResizeObserver(() => this.#apply());
    this.#observer.observe(this.bar);
    this.#changes = new MutationObserver(() => this.#apply());
    this.#changes.observe(this, { childList: true });
    this.addEventListener("click", this.#click);
    this.addEventListener("keydown", this.#key);
    this.ownerDocument.addEventListener("pointerdown", this.#outside);
    this.#apply();
  }

  disconnectedCallback() {
    this.#observer?.disconnect();
    this.#changes?.disconnect();
    this.ownerDocument.removeEventListener("pointerdown", this.#outside);
  }

  get bar(): HTMLElement {
    return this.closest(".slicer-page-tools") ?? this;
  }

  #button(selector: string) {
    return this.querySelector<HTMLButtonElement>(selector);
  }

  #apply() {
    this.#changes?.disconnect();
    const tier = placementTier(this.bar.getBoundingClientRect().width);
    const reduce = this.#button("[data-reduce-supports]");
    const orient = this.#button("[data-auto-orient]");
    const arrange = this.#button("[data-arrange]");
    const icons = tier === "icons";
    if (arrange) present(arrange, icons, false);
    const menu = this.querySelector<HTMLElement>("[data-placement-menu]");
    const more = this.#button("[data-placement-more]");
    const overflow = (button: HTMLButtonElement | null, action: "reduce" | "orient") =>
      button
        ? placeAction(
            button,
            overflows(tier, action),
            overflows(tier, action) && this.#menuOpen,
            icons,
            menu,
            more,
            this,
          )
        : false;
    const reduced = overflow(reduce, "reduce");
    const oriented = overflow(orient, "orient");
    const any = reduced || oriented;
    this.dataset["tier"] = tier;
    if (!any) this.#menuOpen = false;
    this.toggleAttribute("data-menu-open", this.#menuOpen);
    if (menu) menu.hidden = !this.#menuOpen;
    if (more) {
      more.hidden = !any;
      more.setAttribute("aria-expanded", String(this.#menuOpen));
    }
    this.#changes?.observe(this, { childList: true });
  }

  #actions() {
    return [...this.querySelectorAll<HTMLButtonElement>("[data-overflow]:not([hidden])")];
  }

  #open(focus: boolean) {
    this.#menuOpen = true;
    this.#apply();
    if (!focus) return;
    this.#actions()[0]?.focus();
  }

  #close(restore: boolean) {
    const more = this.#button("[data-placement-more]");
    this.#menuOpen = false;
    this.#apply();
    if (restore) more?.focus();
  }

  #click = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest("[data-placement-more]")) {
      event.preventDefault();
      if (this.#menuOpen) this.#close(true);
      else this.#open(true);
      return;
    }
    if (target.closest("[data-overflow]")) this.#close(!this.ownerDocument.querySelector("dialog[open]"));
  };

  #move(event: KeyboardEvent) {
    const actions = this.#actions();
    const more = this.#button("[data-placement-more]");
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest("[data-placement-more]")) {
      event.preventDefault();
      if (!this.#menuOpen) this.#open(false);
      const opened = this.#actions();
      (event.key === "ArrowUp" ? opened.at(-1) : opened[0])?.focus();
      return;
    }
    const index = actions.indexOf(target as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const next = actions[index + (event.key === "ArrowDown" ? 1 : -1)];
    if (next) next.focus();
    else if (event.key === "ArrowUp") more?.focus();
  }

  #key = (event: KeyboardEvent) => {
    if (event.key === "Escape" && this.#menuOpen) {
      this.#close(true);
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (!(event.target instanceof Element)) return;
    if (!event.target.closest("[data-placement-more], [data-overflow]")) return;
    this.#move(event);
  };

  #outside = (event: Event) => {
    if (!this.#menuOpen || !(event.target instanceof Node) || this.contains(event.target)) return;
    this.#close(false);
  };
}

declare global {
  interface HTMLElementTagNameMap {
    "slicer-placement-tools": PlacementTools;
  }
}

if (!customElements.get("slicer-placement-tools")) customElements.define("slicer-placement-tools", PlacementTools);
