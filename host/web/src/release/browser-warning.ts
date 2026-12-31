import { html, nothing, render } from "lit";
import { signOutError, submitSignOut } from "../sign-out";
import type { BrowserWarning, WarningActions } from "./browser-session";

export function showBrowserWarning(
  outlet: HTMLElement,
  warning: BrowserWarning | undefined,
  { stay, acknowledge }: WarningActions,
) {
  if (!warning) {
    outlet.hidden = true;
    render(nothing, outlet);
    return;
  }
  outlet.hidden = false;
  const limit = warning.ending === "limit";
  const time = warning.minutes === 1 ? "1 minute" : `${warning.minutes} minutes`;
  render(
    html`
      <h2>${limit ? "This session is ending" : "Still there?"}</h2>
      <p role="status">
        This shared browser signs out in ${time}.
        ${limit ? "It has reached its 8-hour limit, so the session can’t be extended." : nothing}
        Save your work before it ends.
      </p>
      ${warning.failed ? html`<p role="alert">Could not extend your session. Try again before it ends.</p>` : nothing}
      <div class="browser-warning-actions">
        <form action="/logout" method="post" @submit=${submitSignOut}>
          <button type="submit" data-action="secondary">Sign out now</button>
          ${signOutError()}
        </form>
        ${
          limit
            ? html`<button type="button" data-action="text" @click=${acknowledge}>OK</button>`
            : html`<button type="button" data-action="primary" ?disabled=${warning.renewing} @click=${stay}>Stay signed in</button>`
        }
      </div>
    `,
    outlet,
  );
}
