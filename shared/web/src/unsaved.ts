export const leaving = "prism3d:leaving";
export const accessEnding = "prism3d:access-ending";

/** The app has already decided to leave, so the release shell does not ask about unsaved changes. */
export function leaveWithoutAsking(view: Window = window) {
  view.dispatchEvent(new Event(leaving));
}

/** The person is signing out or has to sign in again. Open work ends with their access. */
export function leaveSignedOut(view: Window = window) {
  leaveWithoutAsking(view);
  view.dispatchEvent(new Event(accessEnding));
}

/** Go to sign-in, which must not wait for the person. */
export function leaveFor(href: string, view: Window = window) {
  leaveSignedOut(view);
  view.location.assign(href);
}
