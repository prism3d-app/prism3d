import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { input, list, listUrl, missing, mount } from "./fixture";
import { click, refused, review, reviewUrl, startReview, upload } from "./invoice-fixture";

test.each([
  [413, undefined, "invoice_too_large"],
  [422, "invoice_pdf_required", "invoice_pdf_required"],
  [422, "unreadable_invoice", "unreadable_invoice"],
  [422, "unsupported_invoice", "unsupported_invoice"],
  [422, "invalid_invoice", "invalid_invoice"],
  [403, undefined, "no_access"],
] as const)("intake reports a refused PDF (%i, %s) without preparing a draft", async (status, code, error) => {
  const { screen } = mount((url) => {
    if (url === listUrl) return list([]);
    return url === reviewUrl ? refused(status, code) : missing();
  });
  await click(screen, "Add from invoice");
  await upload(screen);
  const failure = await screen.findByRole("alert");
  expect(failure.getAttribute("data-error")).toBe(error);
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  await click(screen, "Add an item by hand");
  await screen.findByRole("form", { name: "Add item" });
});

test("a broken intake response can be retried, and cancellation aborts the PDF upload", async () => {
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  let order = 0;
  const { screen } = mount((url, init) => {
    if (url === listUrl) return list();
    if (url !== reviewUrl) return missing();
    order += 1;
    if (order === 1) return new Response("not-json", { status: 503 });
    started.resolve(init.signal);
    return pending.promise;
  });
  await click(screen, "Add from invoice");
  const picker = await screen.findByLabelText("Choose PDF");
  let activation: Event | undefined;
  picker.addEventListener(
    "click",
    (event) => {
      activation = event;
    },
    { once: true },
  );
  await click(screen, "Choose PDF");
  expect(activation?.target).toBe(picker);
  await upload(screen);
  const failure = await screen.findByRole("alert");
  expect(failure.getAttribute("data-error")).toBe("load_failed");
  await click(within(failure), "Try again");
  const signal = await started.promise;
  await click(screen, "Cancel");
  await screen.findByRole("heading", { name: "Parts & supplies" });
  expect(signal?.aborted).toBe(true);
  pending.resolve(Response.json(review));
  await click(screen, "Add from invoice");
  expect(screen.queryByRole("heading", { name: "Review purchase" })).toBeNull();
});

test("an invoice without part numbers or order metadata can be reviewed but no blank item can be added", async () => {
  const { screen } = mount((url) => {
    if (url === listUrl) return list([]);
    if (url !== reviewUrl) return missing();
    return Response.json({
      ...review,
      vendor: "prusa",
      seller: "Prusa",
      lines: review.lines.slice(3),
      order_number: null,
      currency: null,
      bought_on: null,
    });
  });
  await startReview(screen);
  const line = within(screen.getByRole("article", { name: "Hotend" }));
  await click(line, "Choose item");
  fireEvent.change(line.getByLabelText("Inventory item"), { target: { value: "" } });
  await click(line, "Skip");
  expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(true);
  await click(line, "Choose item");
  fireEvent.change(line.getByLabelText("Inventory item"), { target: { value: "new" } });
  await line.findByLabelText("New item name");
  input(line, "New item name", "  ");
  await waitFor(() => expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(true));
  await click(screen, "Add from invoice");
  await screen.findByRole("heading", { name: "Choose an invoice" });
});
