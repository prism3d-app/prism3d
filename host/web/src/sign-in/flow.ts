import { loginPath, safeNext } from "../../../../shared/web/src/app-path";

export { loginPath, safeNext };

export type SignInChoice = {
  id: string;
  name: string;
};

/**
 * What the sign-in page offers: passkeys, when browsers offer them at this address, the enabled
 * providers, and whether the workshop still needs setting up.
 */
export type SignInChoices = {
  /** The workshop's address. Passkeys and providers work only there. */
  address?: string;
  misconfigured?: boolean;
  hosted?: boolean;
  passkeys: boolean;
  providers: SignInChoice[];
  setup: boolean;
};

const failed = "Sign-in did not finish. Nothing was saved. Try again.";

const messages: Record<string, string> = {
  "session-ended": "This shared browser session ended. Sign in again to return to the page you were on.",
  denied: failed,
  unavailable: failed,
  unknown: "That account or passkey is not part of this workshop yet. Enter an invite code from someone in it.",
  cancelled: "No passkey was used. Try again, or use your phone.",
  held: "This device already has a passkey for this profile. Sign in with it instead.",
  address: "This browser will not make a passkey at this address. Open the workshop at its own address and try again.",
  browser: "This browser could not make or use a passkey here. Try another browser, or use your phone.",
  code: "That code does not work. It may have been used, ended, or been withdrawn.",
  signed_in: "You’re already signed in. Open the invite link again to choose whether to sign out and use it.",
  name: "Enter a name of up to 60 characters.",
};

export function signInError(error: string | null): string | null {
  return error && Object.hasOwn(messages, error) ? (messages[error] ?? null) : null;
}

/** True when an error is about joining, so the code form opens with it. */
export function joinError(error: string | null): boolean {
  return error === "unknown" || error === "code" || error === "name";
}

export function signInStart(id: string, next: string): string {
  const params = new URLSearchParams({ provider: id, next: safeNext(next) });
  return `/login/start?${params.toString()}`;
}

export function shouldSkipSignIn(choices: SignInChoices, error: string | null, stay: boolean): boolean {
  return (
    !choices.hosted && !choices.passkeys && choices.providers.length === 1 && !choices.setup && error === null && !stay
  );
}

/** Why a workshop at this address offers no passkeys. */
export const noPasskeys = "Passkeys need this workshop at an https address with a domain name, or at localhost.";

/**
 * Where this page should be opened instead, or null when it is at the workshop's address: a
 * passkey made for `localhost` cannot be made or used at `127.0.0.1`, nor can a provider return.
 */
export function elsewhere(address: string | undefined, here: Location): string | null {
  if (!address) return null;
  let target: URL;
  try {
    target = new URL(address);
  } catch {
    return null;
  }
  if (target.origin === here.origin || !["http:", "https:"].includes(target.protocol)) return null;
  return target.origin + loginPath(new URLSearchParams(here.search).get("next") ?? "/");
}
