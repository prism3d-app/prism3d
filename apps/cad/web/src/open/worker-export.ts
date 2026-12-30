import type { DesignSession } from "../session/session";
import type { FromWorker, ToWorker } from "./worker-messages";

interface Options {
  readonly send: (message: FromWorker) => void;
  readonly onFault: (error: unknown) => void;
}

/** Always answers, so the page never waits for a file that will not come. */
export async function sendExport(
  session: DesignSession | undefined,
  { id, seen, bodies, file, title }: Extract<ToWorker, { type: "export" }>,
  { send, onFault }: Options,
) {
  try {
    const exported = await session?.ask(seen, (builder) => builder.write(bodies, file, title));
    send({ type: "exported", id, exported });
  } catch (error) {
    onFault(error);
    send({ type: "exported", id });
  }
}
