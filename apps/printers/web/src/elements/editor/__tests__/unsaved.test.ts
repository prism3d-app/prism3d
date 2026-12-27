import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor } from "@testing-library/dom";
import { asksToLeave } from "../../../../../../../shared/web/__tests__/unsaved";
import { choose, cleanEditorFixtures, click, enter, local, member, mount, submit } from "./fixture";

afterEach(cleanEditorFixtures);

test("adding a printer asks once something is entered or chosen, and not after it is cleared again", async () => {
  const view = mount();
  await view.screen.findByRole("combobox", { name: "Model" });
  expect(asksToLeave(view.doc)).toBe(false);
  enter(view, "Printer name", "Bench");
  expect(asksToLeave(view.doc)).toBe(true);
  enter(view, "Printer name", "");
  expect(asksToLeave(view.doc)).toBe(false);
  await choose(view, "Model", /Generic Klipper/);
  expect(asksToLeave(view.doc)).toBe(true);
  await click(view, "Cancel");
  expect(asksToLeave(view.doc)).toBe(false);
});

test("editing a printer asks only while its details differ from the saved ones", async () => {
  const view = mount({ mode: "edit", printer: local.id });
  await view.screen.findByLabelText("Printer name");
  await view.screen.findByRole("combobox", { name: "Model" });
  expect(asksToLeave(view.doc)).toBe(false);
  await click(view, "Forget the saved key");
  expect(asksToLeave(view.doc)).toBe(true);
  await click(view, "Keep it");
  expect(asksToLeave(view.doc)).toBe(false);
  fireEvent.click(view.screen.getByRole("radio", { name: "Custom URL" }));
  await view.control.updateComplete;
  expect(asksToLeave(view.doc)).toBe(true);
});

test("Prusa Connect asks from the first chosen printer until the printers are added", async () => {
  const account = {
    id: "67156da3-620e-499c-889b-8359d95ddd16",
    revision: "1896056c-abd2-4660-9835-8a297c78f4b4",
    name: "Garage Prusa",
    status: "connected",
    checked_at: "2025-01-01T12:00:00Z",
    prusa_connect_verified: true,
    printables_verified: false,
  };
  const base = "/api/connected-accounts/prusa";
  const view = mount({
    mode: "prusa-return",
    session: member,
    search: `?prusa=connected&prusa_id=${account.id}`,
    routes: {
      [`GET ${base}`]: () => Response.json({ enabled: true, connections: [account] }),
      [`POST ${base}/printers`]: () =>
        Response.json({
          printers: [{ id: "a", organization_id: null, name: "Blue", model: "XL", online: true, state: "Idle" }],
          truncated: false,
        }),
      [`POST ${base}/test-printers`]: () =>
        Response.json({
          results: [
            {
              id: "a",
              organization_id: null,
              status: "passed",
              proof: "fixture-proof",
              local_id: local.id,
              local_name: local.name,
            },
          ],
        }),
      [`POST ${base}/enroll`]: () => new Response(null, { status: 204 }),
    },
  });
  await view.screen.findByRole("checkbox", { name: /Blue/ });
  expect(asksToLeave(view.doc)).toBe(false);
  await click(view, /Blue/, "checkbox");
  expect(asksToLeave(view.doc)).toBe(true);
  await click(view, "Test selected");
  await click(view, "Continue with 1 printer");
  await submit(view, "Review");
  expect(asksToLeave(view.doc)).toBe(true);
  await click(view, `Link to ${local.name}`);
  await waitFor(() => expect(asksToLeave(view.doc)).toBe(false));
});
