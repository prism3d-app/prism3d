import { html, nothing } from "lit";
import { isPrintUploads, PRINT_QUEUE } from "../../../../shared/web/src/print-uploads";
import { type SignInChoices, signInError } from "./flow";
import { type Product, products } from "./product";

function guidance(product: Product, data: SignInChoices | null) {
  const { name, installation, admin } = products[product];
  if (!data) return nothing;
  if (data.setup) {
    return html`<p>
      You’re at <strong>${location.origin}</strong>. Check it matches the address in the server console.
      Enter the setup code from the console, choose a name, and make a passkey on your own computer or phone.
      This first profile becomes ${admin}.
    </p>`;
  }
  if (data.passkeys && !data.hosted && data.providers.length === 0) {
    return html`<p>Use the passkey you made for ${installation}.</p>`;
  }
  return html`<p>Use ${data.passkeys ? "a passkey or " : ""}an account ${installation} already accepts. ${name} does not keep a password.</p>`;
}

export function intro(product: Product, data: SignInChoices | null, next: string) {
  const { name, installation } = products[product];
  const destination = product === "filament" ? null : profileDestination(next, product);
  return html`
    <p class="brand-name">${name}</p>
    <h1>${data?.setup ? `Set up ${installation}` : "Sign in"}</h1>
    ${guidance(product, data)}
    ${destination ? html`<p>Sign in to continue to ${destination}.</p>` : nothing}
  `;
}

export function sessionNotice(data: SignInChoices | null, error: string | null) {
  if (!data) return nothing;
  if (data.setup) return problem(error);
  if (error === "session-ended") {
    return html`<div class="setup-notice" role="status" data-session="session-ended"><p>${signInError(error)}</p></div>`;
  }
  if (location.search === "?stay=1") {
    return html`<div class="setup-notice" role="status" data-session="signed-out">
      <p>You’re signed out of this browser. Your passkeys and your other browsers are not affected.</p>
    </div>`;
  }
  return problem(error);
}

/** This names the protected destination, but does not rewrite the original return path. */
function profileDestination(next: string, product: Product) {
  const path = next.split(/[?#]/, 1)[0] ?? "";
  if (/^\/workspace(?:\/discover|\/library(?:\/import|\/projects\/[^/]+)?)?$/.test(path)) return "Library";
  if (product === "workshop" && (path === PRINT_QUEUE || isPrintUploads(path))) return "Print queue";
  if (path === "/workspace/cad") return "CAD";
  if (path === "/workspace/slicer") return "Slicer";
  return null;
}

export function atAnotherAddress(product: Product, there: string) {
  const standalone = product !== "workshop";
  const { name, installation } = products[product];
  const address = new URL(there).host;
  return html`
    <p class="brand-name">${name}</p>
    <h1>Open ${standalone ? installation : "the workshop"} at ${address}</h1>
    <p>
      ${standalone ? installation : "This workshop"} signs people in at ${address}, and a passkey made there works only
      there. This page was opened at ${window.location.host}.
    </p>
    <div class="continues">
      <a class="continue primary" href=${there}>Go to ${address}</a>
    </div>
  `;
}

export function problem(code: string | null) {
  if (code === null) return nothing;
  const message = signInError(code);
  return message ? html`<p class="banner" role="alert" data-error=${code}>${message}</p>` : nothing;
}

export function setupUnavailable(product: Product) {
  const { name, installation } = products[product];
  return html`
    <p class="brand-name">${name}</p>
    <h1>Set up ${installation}</h1>
    <p>Use a browser that supports passkeys to finish setup.</p>
    <div class="setup-notice" role="status">
      <strong data-consequence="setup-code-unused">The setup code has not been used</strong>
      <p data-recovery="open-secure-address-on-personal-device">
        Open ${product === "workshop" ? "the workshop" : installation}’s secure address on your own computer or phone.
        The server console shows the address.
      </p>
    </div>
  `;
}

export function codeInput(label: "Setup code" | "Invite code" | "Device or recovery code") {
  return html`<label>${label} <input name="code" required autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX-XXXX" /></label>`;
}

export function addForm(error: string | null, busy: boolean, submit: (event: SubmitEvent) => void) {
  return html`
    <form class="join-form" @submit=${submit}>
      ${problem(error)}
      <p>
        Enter your Add a device code or your saved personal recovery code. Recovery replaces your old passkeys and signs
        out your other sessions.
      </p>
      ${codeInput("Device or recovery code")}
      <div class="continues">
        <button type="submit" class="continue primary" ?disabled=${busy}>Add a passkey</button>
      </div>
    </form>
  `;
}
