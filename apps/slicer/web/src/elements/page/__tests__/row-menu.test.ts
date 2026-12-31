import { expect, mock, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { html, render } from "lit";
import { RowMenu } from "../row-menu";
import { stubMenu } from "./row-menu-fixture";

function fixture() {
  const host = document.body.appendChild(document.createElement("div"));
  const controls = new RowMenu();
  const pick = mock();
  render(
    html`<button type="button">Part selection</button>
      ${controls.render("Plate actions", "plate1", () => [controls.item("Rename", pick), controls.item("Delete")])}
      ${controls.render("Part actions", undefined, () => [controls.item("Copy", pick), controls.item("Remove", pick)])}`,
    host,
  );
  const button = (name: string) => within(host).getByRole("button", { name });
  const selection = button("Part selection");
  const plate = button("Plate actions");
  const part = button("Part actions");
  const plateMenu = stubMenu(plate);
  const partMenu = stubMenu(part);
  const close = () => {
    controls.close();
    host.remove();
  };
  return { selection, plate, part, plateMenu, partMenu, pick, close, controls };
}

const expanded = (button: HTMLElement) => button.getAttribute("aria-expanded");

test("mouse hover is transient, lets the pointer cross to the menu, and leaves the current focus alone", async () => {
  const f = fixture();
  try {
    f.selection.focus();
    fireEvent.pointerEnter(f.plate, { pointerType: "touch" });
    fireEvent.pointerEnter(f.plate, { pointerType: "mouse", buttons: 1 });
    expect(expanded(f.plate)).toBe("false");
    fireEvent.pointerEnter(f.plate, { pointerType: "mouse", buttons: 0 });
    expect(expanded(f.plate)).toBe("true");
    expect(document.activeElement).toBe(f.selection);
    expect(f.controls.escape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }))).toBe(true);
    expect(document.activeElement).toBe(f.selection);
    fireEvent.pointerEnter(f.plate, { pointerType: "mouse" });
    const wrapper = f.plate.parentElement;
    if (!wrapper) throw new Error("Missing menu wrapper");
    fireEvent.pointerLeave(wrapper, { pointerType: "mouse" });
    fireEvent.pointerEnter(wrapper, { pointerType: "mouse" });
    expect(expanded(f.plate)).toBe("true");
    fireEvent.pointerEnter(f.part, { pointerType: "mouse" });
    expect(expanded(f.plate)).toBe("false");
    expect(expanded(f.part)).toBe("true");
    if (!f.part.parentElement) throw new Error("Missing part menu wrapper");
    fireEvent.pointerLeave(f.part.parentElement, { pointerType: "mouse" });
    await waitFor(() => expect(expanded(f.part)).toBe("false"));
    expect(f.pick).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

test("keyboard activation skips disabled commands, restores focus for actions, and Escape dismisses", () => {
  const f = fixture();
  try {
    fireEvent.keyDown(f.plate, { key: "ArrowUp" });
    const rename = within(f.plateMenu).getByRole("menuitem", { name: "Rename", hidden: true });
    expect(document.activeElement).toBe(rename);
    fireEvent.keyDown(rename, { key: "ArrowUp" });
    expect(document.activeElement).toBe(rename);
    fireEvent.keyDown(rename, { key: "Enter" });
    fireEvent.click(rename);
    expect(f.pick).toHaveBeenCalledWith(f.plate);
    expect(document.activeElement).toBe(f.plate);
    fireEvent.pointerEnter(f.part, { pointerType: "mouse" });
    fireEvent.click(f.part);
    const copy = within(f.partMenu).getByRole("menuitem", { name: "Copy", hidden: true });
    expect(document.activeElement).toBe(copy);
    if (!f.part.parentElement) throw new Error("Missing part menu wrapper");
    fireEvent.pointerLeave(f.part.parentElement, { pointerType: "mouse" });
    expect(expanded(f.part)).toBe("true");
    fireEvent(f.partMenu, Object.assign(new Event("beforetoggle"), { newState: "closed" }));
    expect(expanded(f.part)).toBe("false");
    fireEvent.keyDown(f.part, { key: "ArrowDown" });
    fireEvent.keyDown(copy, { key: "Escape" });
    expect(expanded(f.part)).toBe("false");
    expect(document.activeElement).toBe(f.part);
    fireEvent.click(f.part);
    f.partMenu.remove();
    f.controls.updated();
    expect(expanded(f.part)).toBe("false");
  } finally {
    f.close();
  }
});
