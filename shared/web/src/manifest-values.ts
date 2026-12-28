/** Checks for the values in an app manifest, which is JSON. */
export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function path(value: unknown): value is string {
  return typeof value === "string" && /^\/(?:[a-z0-9_{}-]+(?:\/[a-z0-9_{}-]+)*)?$/.test(value);
}

export function list<T>(value: unknown, item: (value: unknown) => value is T): value is T[] {
  return Array.isArray(value) && value.every(item);
}

export const destinationAccess = ["member", "admin"] as const;

export function placement({ access, order }: Record<string, unknown>) {
  return (
    (access === undefined || destinationAccess.some((name) => name === access)) &&
    (order === undefined || Number.isInteger(order))
  );
}
