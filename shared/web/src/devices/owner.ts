import type { Mutation, Session } from "@prism3d/shared/runtime";
import type { SettingsSession } from "../settings";
import type { Answer, BindingEdit, BindingPort, Owner } from "./contracts";

export function currentAdmin(actual: Session | null, expected: SettingsSession): actual is Session {
  return (
    actual?.access.role === "admin" &&
    expected.access.role === "admin" &&
    actual.epoch === expected.epoch &&
    actual.access.profile === expected.access.profile &&
    actual.access.version === expected.access.version
  );
}

export function bindingMutation(
  owner: Owner,
  port: BindingPort,
  signal: AbortSignal,
): Mutation<readonly BindingEdit[], Answer<null>> {
  return {
    owner: { id: owner },
    record: ([first]) => ["device-links", first?.resource],
    write: async (input, context) => {
      signal.throwIfAborted();
      const request = { ...context, signal: AbortSignal.any([context.signal, signal]) };
      if (input.length === 1 && input[0]) return port.edit(input[0], request);
      if (input.length > 1 && port.detachGroup) return port.detachGroup(input, request);
      return { error: "unavailable" };
    },
    effects: (answer, _, cache) => {
      if (!("error" in answer && answer.error === "denied")) cache.invalidate(["device-links"]);
    },
  };
}
