import { expect, test } from "bun:test";
import type { DesignSession } from "../../session/session";
import { sendExport } from "../worker-export";
import type { FromWorker } from "../worker-messages";

const asked = { type: "export", id: 7, seen: 3, bodies: [], file: { format: "step" }, title: "Bracket" } as const;

test("an export that breaks is reported and still answered, so the page stops waiting", async () => {
  const broken = new Error("The engine stopped");
  const session: Pick<DesignSession, "ask"> = {
    ask: () => {
      throw broken;
    },
  };
  const sent: FromWorker[] = [];
  const faults: unknown[] = [];

  await sendExport(session as DesignSession, asked, {
    send: (message) => sent.push(message),
    onFault: (error) => faults.push(error),
  });

  expect(faults).toEqual([broken]);
  expect(sent).toEqual([{ type: "exported", id: 7 }]);
});

test("an export asked before a design is open is answered with no file", async () => {
  const sent: FromWorker[] = [];

  await sendExport(undefined, asked, { send: (message) => sent.push(message), onFault: () => {} });

  expect(sent).toEqual([{ type: "exported", id: 7, exported: undefined }]);
});
