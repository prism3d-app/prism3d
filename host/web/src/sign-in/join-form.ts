import { html, nothing } from "lit";
import { codeInput, problem } from "./card";
import type { SignInChoices } from "./flow";
import { hostedMethods, hostedProvider, isWorkshopSignup } from "./hosted-card";
import type { Invite } from "./invite";

interface JoinActions {
  readonly next: string;
  readonly busy: boolean;
  readonly error: string | null;
  readonly invite: Invite | null;
  readonly submit: (event: SubmitEvent) => void;
}

// Only arm the next formdata event after an explicit configured-provider submit.
// Reading the form to collect a name must never collect the link secret.
function localProvider(button: HTMLElement | null, form: HTMLFormElement): button is HTMLButtonElement {
  return (
    button instanceof HTMLButtonElement &&
    button.name === "provider" &&
    !button.hasAttribute("formaction") &&
    !button.hasAttribute("formmethod") &&
    form.method === "post" &&
    form.action === `${location.origin}/login/join`
  );
}

function providerPost(event: SubmitEvent, form: HTMLFormElement, invite: Invite) {
  const button = event.submitter;
  if (!localProvider(button, form)) {
    event.preventDefault();
    return;
  }
  form.addEventListener(
    "formdata",
    ({ formData }) => {
      const code = invite.joinCode;
      if (code && formData.get("provider") === button.value) formData.set("code", code);
    },
    { once: true },
  );
}

/** Leave the configured provider submission to the browser. */
export function localJoin(event: SubmitEvent, invite: Invite | null) {
  const { currentTarget, submitter } = event;
  const provider = hostedProvider(submitter);
  if (!(currentTarget instanceof HTMLFormElement)) return null;
  if (!isWorkshopSignup(provider, submitter)) {
    if (invite) providerPost(event, currentTarget, invite);
    return null;
  }
  event.preventDefault();
  const form = new FormData(currentTarget);
  const code = invite?.joinCode ?? String(form.get("code") ?? "");
  const name = String(form.get("name") ?? "");
  return { provider, code, name };
}

export function joinForm({ setup, passkeys, providers, hosted }: SignInChoices, actions: JoinActions) {
  const { invite, busy } = actions;
  const verb = setup ? "Set up" : "Join";
  const online = hosted && passkeys;
  return html`
    <form class="join-form" method="post" action="/login/join" autocomplete="off" @submit=${actions.submit}>
      ${problem(actions.error)}
      <input type="hidden" name="next" .value=${actions.next} />
      ${invite ? nothing : codeInput(setup ? "Setup code" : "Invite code")}
      <label>Your name <input name="name" required maxlength="60" autocomplete="off" /></label>
      <div class="continues">
        ${
          passkeys
            ? html`<button type="submit" class="continue primary" data-passkey ?disabled=${busy}>${verb} with a passkey</button>`
            : nothing
        }
        ${online ? hostedMethods(verb, busy) : nothing}
        ${providers.map(
          ({ id, name }) =>
            html`<button type="submit" class="continue" name="provider" value=${id} ?disabled=${busy}>${verb} with ${online ? `${name} (workshop-configured)` : name}</button>`,
        )}
      </div>
    </form>
  `;
}
