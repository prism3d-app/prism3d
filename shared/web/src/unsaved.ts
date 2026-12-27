export const leaving = "prism3d:leaving";

/** The app has already decided to leave, so the release shell does not ask about unsaved changes. */
export function leaveWithoutAsking(view: Window = window) {
  view.dispatchEvent(new Event(leaving));
}

/** Go to sign-in, or to anywhere else that must not wait for the person. */
export function leaveFor(href: string, view: Window = window) {
  leaveWithoutAsking(view);
  view.location.assign(href);
}
