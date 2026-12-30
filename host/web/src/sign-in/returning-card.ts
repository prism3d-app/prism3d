import { html, nothing } from "lit";
import { problem } from "./card";
import { type SignInChoices, signInStart } from "./flow";
import { hostedMethods } from "./hosted-card";

type Actions = {
  next: string;
  busy: boolean;
  error: string | null;
  passkey: () => void;
  hosted: (event: Event) => void;
  direct: (event: Event) => void;
};

export function hasChoices({ passkeys, hosted, providers, setup }: SignInChoices) {
  return passkeys || providers.length > 0 || (hosted && !setup);
}

export function rememberInput(card: HTMLElement) {
  return card.querySelector<HTMLInputElement>("input[name='remember']");
}

function rememberBrowser(disabled: boolean) {
  return html`
    <label class="checkbox">
      <input type="checkbox" name="remember" autocomplete="off" aria-describedby="remember-browser-hint" ?disabled=${disabled} />
      Remember this browser for 14 days
    </label>
    <p id="remember-browser-hint">Leave off on a shared computer.</p>
  `;
}

export function returningMethods({ hosted, passkeys, providers }: SignInChoices, actions: Actions) {
  const browserChoice = passkeys || hosted === true;
  return html`
    ${browserChoice ? rememberBrowser(actions.busy) : nothing}
    <div class="continues">
      ${
        passkeys
          ? html`
            ${problem(actions.error)}
            <button type="button" class="continue primary" ?disabled=${actions.busy} @click=${actions.passkey}>
              Sign in with a passkey
            </button>
          `
          : nothing
      }
      ${hosted ? hostedMethods("Continue", actions.busy, actions.hosted) : nothing}
      ${directMethods(providers, hosted === true, browserChoice, actions)}
    </div>
  `;
}

function directMethods(
  providers: SignInChoices["providers"],
  hosted: boolean,
  browserChoice: boolean,
  actions: Actions,
) {
  return html`
    ${
      browserChoice && providers.length > 0
        ? html`<p>The browser choice does not apply to workshop-configured providers.</p>`
        : nothing
    }
    ${providers.map(
      ({ id, name }) => html`
      <a class="continue" href=${actions.busy ? nothing : signInStart(id, actions.next)} @click=${actions.direct}>
        Continue with ${hosted ? `${name} (workshop-configured)` : name}
      </a>
    `,
    )}
  `;
}
