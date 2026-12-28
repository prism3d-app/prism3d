const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const midnight = (time: number) => new Date(time).setHours(0, 0, 0, 0);

/** When it was last edited, as a person says it. */
export function ago(then: number, now = Date.now()) {
  const past = now - then;
  if (past < MINUTE) return "just now";
  const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  if (past < HOUR) return relative.format(-Math.floor(past / MINUTE), "minute");
  // The clocks can change in between, so a day is not always 24 hours.
  const days = Math.round((midnight(now) - midnight(then)) / DAY);
  if (days === 0) return relative.format(-Math.floor(past / HOUR), "hour");
  if (days < 30) return relative.format(-days, "day");
  return `on ${new Date(then).toLocaleDateString("en", { day: "numeric", month: "long", year: "numeric" })}`;
}

/** The same, with the time when it was today. */
export function edited(then: number, now = Date.now()) {
  if (midnight(then) !== midnight(now)) return `Edited ${ago(then, now)}`;
  return `Edited at ${new Date(then).toLocaleTimeString([], { timeStyle: "short" })}`;
}
