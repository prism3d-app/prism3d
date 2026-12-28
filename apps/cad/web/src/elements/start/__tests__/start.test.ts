import { expect, test } from "bun:test";
import { fireEvent, within } from "@testing-library/dom";
import { element } from "../start";

customElements.define("cad-start", element);

async function open(given: Partial<Pick<InstanceType<typeof element>, "status" | "isSupported">> = {}) {
  const start = Object.assign(new element(), given);
  document.body.append(start);
  await start.updateComplete;
  const asked: (string | File)[] = [];
  document.body.addEventListener("cad-blank", () => asked.push("blank"));
  document.body.addEventListener("cad-file", ({ detail }) => asked.push(detail));
  return { start, view: within(start), asked };
}

const picker = (view: ReturnType<typeof within>) => view.getByLabelText("CAD design");
const names = (view: ReturnType<typeof within>) =>
  view.queryAllByRole("button").map(({ textContent }: HTMLElement) => textContent);

test("Blank design asks the page for one", async () => {
  const { view, asked } = await open();
  fireEvent.click(view.getByRole("button", { name: "Blank design" }));
  expect(asked).toEqual(["blank"]);
});

test("From this device opens the browser's picker, and gives the page the file chosen in it", async () => {
  const { view, asked } = await open();
  let opened = 0;
  picker(view).addEventListener("click", () => {
    opened += 1;
  });
  fireEvent.click(view.getByRole("button", { name: "From this device" }));
  expect(opened).toBe(1);
  const file = new File([], "Case.cad");
  Object.defineProperty(picker(view), "files", { value: [file] });
  fireEvent.change(picker(view));
  expect(asked).toEqual([file]);
});

test("closing the picker without a file asks for nothing", async () => {
  const { view, asked } = await open();
  fireEvent.change(picker(view));
  expect(asked).toEqual([]);
});

test("while a file opens nothing else can be started", async () => {
  const { view } = await open({ status: { name: "Case.cad" } });
  expect(view.getByRole("progressbar", { name: /Case.cad/ })).toBeTruthy();
  expect(names(view)).toEqual([]);
  expect(document.activeElement?.localName).toBe("h2");
});

test.each(["damaged", "not-a-design", "too-large", "failed"] as const)(
  "a file refused as %s says so and offers another",
  async (reason) => {
    const { view } = await open({ status: { name: "Case.cad", reason } });
    expect(within(view.getByRole("alert")).getByText(/Case.cad/)).toBeTruthy();
    const another = view.getByRole("button", { name: "Choose another file" });
    expect(document.activeElement).toBe(another);
  },
);

test("a browser that cannot run CAD offers only Library, below the ingress path too", async () => {
  document.documentElement.dataset["filamentHost"] = "home-assistant";
  document.documentElement.dataset["ingressPath"] = "/ingress/one";
  const { view } = await open({ isSupported: false });
  expect(names(view)).toEqual([]);
  expect(view.queryByLabelText("CAD design")).toBeNull();
  expect(view.getByRole("link", { name: "Go to Library" }).getAttribute("href")).toBe("/ingress/one/library");
});
