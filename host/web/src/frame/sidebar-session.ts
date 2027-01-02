import { html, nothing } from "lit";
import { type Appearance, readAppearance, saveAppearance } from "../../../../shared/web/src/appearance";
import { signOutError, submitSignOut } from "../sign-out";
import { sidebarIcon } from "./icons";
import type { SidebarTooltips } from "./tooltips";

const themes: readonly { label: string; value: Appearance; icon: string }[] = [
  {
    label: "Light",
    value: "light",
    icon: "M8 1v2m0 10v2M1 8h2m10 0h2M3 3l1.4 1.4m7.2 7.2L13 13M3 13l1.4-1.4m7.2-7.2L13 3M11 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  },
  { label: "Dark", value: "dark", icon: "M14 9.4A6 6 0 0 1 6.6 2 6 6 0 1 0 14 9.4Z" },
  { label: "System", value: "system", icon: "M2 2.5h12v8.5H2zM8 11v2.5m-3 0h6" },
];

/** The theme belongs to this browser, so anyone who can see the sidebar can change it. Radios sharing
 * a name form one group across the document: give each rendered picker its own name. */
function themePicker(name: string, tips: SidebarTooltips, chosen: () => void) {
  const current = readAppearance();
  return html`
    <div class="sidebar-theme">
      <div class="sidebar-theme-segments" role="radiogroup" aria-label="Theme">
        ${themes.map(({ label, value, icon }) => {
          const id = `${name}-${value}`;
          return html`
            <label class="sidebar-theme-option">
              <input class="sidebar-theme-radio" type="radio" name=${name} aria-label=${label}
                .checked=${current === value} data-sidebar-tooltip=${id}
                @pointerenter=${tips.enter} @pointerleave=${tips.leave} @pointerdown=${tips.pointerDown}
                @focus=${tips.focus} @blur=${tips.blur}
                @change=${() => {
                  saveAppearance(value);
                  chosen();
                }} />
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d=${icon}></path></svg>
              ${tips.label(id, label)}
            </label>`;
        })}
      </div>
    </div>`;
}

/** Both sign-out surfaces submit to the same Host route. */
function signOut() {
  return html`
    <form class="sidebar-sign-out" action="/logout" method="post" @submit=${submitSignOut}>
      <button type="submit" class="sidebar-link">
        ${sidebarIcon("M10 3H3v14h7M8 10h10m-4-4 4 4-4 4")}<span class="sidebar-link-label">Sign out</span>
      </button>
      ${signOutError()}
    </form>`;
}

/** The end of the expanded sidebar and of the phone menu, which shows only below the phone width. */
export function session(
  place: "menu" | "footer",
  signedIn: boolean,
  name: string,
  tips: SidebarTooltips,
  chosen: () => void,
) {
  return html`<div class=${place === "menu" ? "sidebar-session sidebar-menu-only" : "sidebar-session"}>
    ${signedIn ? signOut() : nothing}
    ${themePicker(name, tips, chosen)}
  </div>`;
}
