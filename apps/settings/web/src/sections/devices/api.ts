import type { BrowserRuntime, RequestContext, Resource, Session, WriteEffects } from "@prism3d/shared/runtime";
import type {
  Answer,
  Candidate,
  Connection,
  DeviceSettings,
  Problem,
} from "../../../../../../shared/web/src/devices/contracts";
import { connectionMutation, settingsResource } from "../home-assistant/connection-api";
import { host } from "../sign-in/session";
import type { Setup } from "./providers";

export type Connections = Answer<readonly Connection[]>;
export function inventory(port: DeviceSettings, session: Session): Resource<Connections> {
  return {
    owner: host,
    key: ["device-connections"],
    oneVisit: true,
    reportRefreshing: true,
    read: async (context) => (context.session === session ? port.connections(context) : { error: "denied" }),
  };
}

export function catalog(source: Connection, candidates: readonly Candidate[]): Answer<readonly Candidate[]> {
  const seen = new Set<string>();
  for (const { target } of candidates) {
    const { endpoint, revision } = target;
    if (
      endpoint.source !== source.source ||
      endpoint.generation !== source.generation ||
      revision !== source.revision
    ) {
      return { error: "changed" };
    }
    const identity = JSON.stringify([endpoint.device, endpoint.channel, endpoint.capability]);
    if (seen.has(identity)) return { error: "ambiguous" };
    seen.add(identity);
  }
  return { data: candidates };
}

export async function run<T>(
  runtime: BrowserRuntime,
  signal: AbortSignal,
  record: readonly string[],
  operation: (context: RequestContext) => Promise<Answer<T>>,
  effects?: (cache: WriteEffects) => void,
): Promise<Answer<T>> {
  // Query Core may keep settled mutation definitions. Don't retain the
  // enrollment closure (credentials or pairing code) for that lifetime.
  let execute: typeof operation | undefined = operation;
  try {
    return await runtime.mutate(
      {
        owner: host,
        record: () => record,
        write: (_, context) => {
          signal.throwIfAborted();
          if (!execute) throw new Error("Device operation already finished");
          return execute({ ...context, signal: AbortSignal.any([signal, context.signal]) });
        },
        effects: (_, __, cache) => effects?.(cache),
      },
      undefined,
    );
  } catch {
    return { error: "uncertain" };
  } finally {
    execute = undefined;
  }
}

export function enroll(runtime: BrowserRuntime, port: DeviceSettings, signal: AbortSignal, input: Setup) {
  if (input.provider !== "Home Assistant") {
    if ("probe" in input) {
      return run(runtime, signal, ["device-connections"], (context) =>
        port.confirmSensors(input.probe, input.sensors, context),
      );
    }
    return run(runtime, signal, ["device-connections"], (context) => port.enroll(input, context));
  }
  const { url, token } = input;
  return run<null>(
    runtime,
    signal,
    ["home-assistant", "settings"],
    async (context) => {
      if (await settingsResource.read(context)) return { error: "changed" };
      context.signal.throwIfAborted();
      const result = await connectionMutation.write({ kind: "save", body: { url, token } }, context);
      if (result.ok) return { data: null };
      const status = result.error.status;
      const error: Problem =
        status === 401 || status === 403
          ? "denied"
          : status === 409
            ? "changed"
            : status === 422
              ? "invalid"
              : "uncertain";
      return { error };
    },
    (cache) => cache.invalidate(settingsResource.key),
  );
}
