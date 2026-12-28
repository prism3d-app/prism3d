/** Modified keyboard activation cannot rely on the click: Firefox drops Shift from it. */
export function shiftActivate(event: KeyboardEvent, activate: () => void) {
  if (!event.shiftKey || (event.key !== "Enter" && event.key !== " ")) return false;
  event.preventDefault();
  if (!event.repeat) activate();
  return true;
}
