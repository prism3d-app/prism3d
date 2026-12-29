import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { admin, input, list, listUrl, missing, mount, nozzle } from "./fixture";
import {
  click,
  confirmUrl,
  prior,
  readSelection,
  refused,
  review,
  reviewUrl,
  saved,
  simpleReview,
  startReview,
  upload,
} from "./invoice-fixture";

test("review keeps evidence read-only and sends only chosen lines with the confirmed counts", async () => {
  const requests: RequestInit[] = [];
  let preview: RequestInit | undefined;
  const second = { ...nozzle, id: prior.id, name: "Spare nozzle", on_hand: 0 };
  const { screen } = mount((url, init) => {
    if (url === listUrl) return list([nozzle, { ...second, on_hand: requests.length ? 1 : 0 }]);
    if (url === reviewUrl) {
      preview = init;
      return Response.json(review);
    }
    if (url === confirmUrl) {
      requests.push(init);
      return saved();
    }
    return missing();
  });
  const file = await startReview(screen);
  expect(preview?.method).toBe("POST");
  expect(new Headers(preview?.headers).get("content-type")).toBe("application/octet-stream");
  expect(preview?.body).toBe(file);
  expect(requests).toEqual([]);
  expect(screen.getByRole("heading", { name: "Not added here" })).toBeTruthy();
  expect(screen.getAllByRole("article")).toHaveLength(3);
  expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(true);

  const nozzleLine = within(screen.getByRole("article", { name: "Nozzle" }));
  await click(nozzleLine, "Change match");
  const choice = nozzleLine.getByLabelText("Inventory item");
  expect(choice).toHaveProperty("value", nozzle.id);
  fireEvent.change(choice, { target: { value: second.id } });
  await click(nozzleLine, "Edit count");
  input(nozzleLine, "Count to add", "0");
  await waitFor(() => expect(nozzleLine.getByLabelText("Count to add").getAttribute("aria-invalid")).toBe("true"));
  input(nozzleLine, "Count to add", "3");
  const lubricant = within(screen.getByRole("article", { name: "Lubricant" }));
  await click(lubricant, "Choose item");
  fireEvent.change(lubricant.getByLabelText("Inventory item"), { target: { value: "new" } });
  await lubricant.findByLabelText("New item name");
  input(lubricant, "New item name", "  Grease tube  ");
  expect(lubricant.getByLabelText("Count to add")).toHaveProperty("value", "");
  input(lubricant, "Count to add", "6");
  await click(within(screen.getByRole("article", { name: "Hotend" })), "Skip");
  await click(screen, "Continue");
  await screen.findByRole("heading", { name: "Have the parts arrived?" });
  await click(screen, "Some arrived");
  const arrival = within(screen.getByRole("listitem", { name: second.name }));
  input(arrival, "Arrived now", "4");
  await waitFor(() => expect(arrival.getByLabelText("Arrived now").getAttribute("aria-invalid")).toBe("true"));
  input(arrival, "Arrived now", "1");
  await click(screen, "Confirm purchase");
  await screen.findByRole("button", { name: /Spare nozzle.*1 on hand/ });
  const request = requests[0];
  if (!request) throw new Error("Expected confirmation");
  const sent = readSelection(request);
  expect(await sent.file?.text()).toBe(await file.text());
  expect(sent.selection).toEqual({
    id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    repeat: null,
    lines: [
      { index: 1, ordered: 3, arrived: 1, item: { kind: "existing", id: second.id } },
      { index: 2, ordered: 6, arrived: 0, item: { kind: "new", name: "Grease tube" } },
    ],
  });
});

test("late repeat requires explicit acknowledgement and uncertain saves retry the exact selection", async () => {
  const requests: RequestInit[] = [];
  const { screen } = mount((url, init) => {
    if (url === listUrl) return list();
    if (url === reviewUrl) return Response.json(simpleReview);
    if (url !== confirmUrl) return missing();
    requests.push(init);
    if (requests.length === 1) return Response.json({ code: "repeat_invoice", repeat: prior }, { status: 409 });
    if (requests.length === 2) return refused(503);
    return saved();
  }, admin);
  await startReview(screen);
  await click(screen, "Continue");
  await click(screen, "Still on order");
  await click(screen, "Confirm purchase");
  const repeatNotice = await screen.findByRole("alert");
  expect(repeatNotice.ownerDocument.activeElement).toBe(repeatNotice);
  await click(screen, "Add again");
  await click(screen, "Still on order");
  await click(screen, "Confirm purchase");
  const fault = await screen.findByRole("alert");
  expect(fault.getAttribute("data-error")).toBe("save_failed");
  expect(screen.queryByRole("button", { name: "Review purchase" })).toBeNull();
  await click(within(fault), "Try again");
  await screen.findByRole("heading", { name: "Parts & supplies" });
  const [original, repeat, retried] = requests.map((request) => readSelection(request).selection);
  expect(original?.repeat).toBeNull();
  expect(repeat?.repeat).toBe(prior.id);
  expect(repeat?.id).not.toBe(original?.id);
  expect(retried).toEqual(repeat);
  expect(retried?.lines[0]).toMatchObject({ arrived: 0 });
});

test("a definite rejection lets the operator correct the draft using a new confirmation ID", async () => {
  const requests: RequestInit[] = [];
  const { screen } = mount((url, init) => {
    if (url === listUrl) return list();
    if (url === reviewUrl) return Response.json(simpleReview);
    if (url !== confirmUrl) return missing();
    requests.push(init);
    return requests.length === 1 ? refused(422) : saved();
  });
  await startReview(screen);
  await click(screen, "Continue");
  await click(screen, "All arrived");
  await click(screen, "Confirm purchase");
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("invalid_selection");
  await click(screen, "Review selections");
  await click(screen, "Review purchase");
  const line = within(await screen.findByRole("article", { name: "Nozzle" }));
  await click(line, "Edit count");
  await click(line, "Edit count");
  expect(line.queryByLabelText("Count to add")).toBeNull();
  await click(line, "Edit count");
  input(line, "Count to add", "5");
  await click(screen, "Continue");
  await click(screen, "All arrived");
  await click(screen, "Confirm purchase");
  await screen.findByRole("heading", { name: "Parts & supplies" });
  const [before, after] = requests.map((request) => readSelection(request).selection);
  expect(after?.id).not.toBe(before?.id);
  expect(after?.lines[0]).toEqual({ index: 1, ordered: 5, arrived: 5, item: { kind: "existing", id: nozzle.id } });
});

test("preview repeat can be declined without posting or retaining the draft", async () => {
  const confirmations: RequestInit[] = [];
  const { screen } = mount((url, init) => {
    if (url === listUrl) return list();
    if (url === reviewUrl) return Response.json({ ...simpleReview, repeat: prior });
    if (url === confirmUrl) confirmations.push(init);
    return missing();
  });
  await startReview(screen);
  expect(screen.getByRole("alert")).toBeTruthy();
  await click(screen, "Don't add again");
  await click(screen, "Add from invoice");
  expect(screen.queryByRole("heading", { name: "Review purchase" })).toBeNull();
  expect(confirmations).toEqual([]);
});

test("a preview that outlives its session or component cannot restore its draft", async () => {
  const response = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  const { screen, runtime, node } = mount((url, init) => {
    if (url === listUrl) return list();
    if (url === reviewUrl) {
      started.resolve(init.signal);
      return response.promise;
    }
    return missing();
  });
  await click(screen, "Add from invoice");
  await upload(screen);
  const signal = await started.promise;
  runtime.setSession({ ...admin, epoch: 2 });
  await screen.findByRole("heading", { name: "Parts & supplies" });
  expect(signal?.aborted).toBe(true);
  response.resolve(Response.json(simpleReview));
  await click(screen, "Add from invoice");
  await screen.findByRole("heading", { name: "Choose an invoice" });
  expect(screen.queryByRole("heading", { name: "Review purchase" })).toBeNull();
  node.remove();
});
