import { expect, test } from "bun:test";
import { fireEvent, within } from "@testing-library/dom";
import type { Entry } from "../api";
import { answer, calendarTask, entry, mockToday, mount } from "./fixture";

test("details saves a zero-stock selection and history uses the recorded name and unit", async () => {
  let completed: Entry | undefined;
  const receipt = {
    part_id: "oil",
    name: "Lubricant oil",
    unit: "bottle",
    deducted: false,
  };
  const { screen } = mount((url, init) => {
    if (url === "/api/printers/supplies") {
      return Response.json({
        items: [
          {
            id: receipt.part_id,
            revision: 1,
            name: receipt.name,
            category: null,
            unit: receipt.unit,
            on_hand: 0,
            part_number: null,
            location: null,
            seller: null,
            reorder_level: null,
            compatibility: { kind: "unknown" },
            last_paid: null,
          },
        ],
        models: [],
        categories: [],
      });
    }
    if (url.endsWith("/complete") && init.method === "POST") {
      expect(init.body).toBeUndefined();
      completed = { ...entry, task_id: calendarTask.id, performed_on: mockToday };
      return Response.json(completed.id, { status: 201 });
    }
    if (url.endsWith(`/maintenance/${entry.id}`) && init.method === "PUT") {
      expect(JSON.parse(String(init.body))).toMatchObject({
        stock_part_id: receipt.part_id,
        note: "Had a bottle already open.",
      });
      completed = { ...entry, task_id: calendarTask.id, performed_on: mockToday, part_used: receipt };
      return new Response(null, { status: 204 });
    }
    return answer(completed ? [completed] : [], [
      completed ? { ...calendarTask, is_due: false, last_done_on: mockToday } : calendarTask,
    ]);
  });

  fireEvent.click(await screen.findByRole("button", { name: "Mark done" }));
  fireEvent.click(await screen.findByRole("button", { name: "Add details" }));
  const form = within(await screen.findByRole("form", { name: "Add details" }));
  await form.findByRole("option", { name: "Lubricant oil · None left" });
  const picker = form.getByRole<HTMLSelectElement>("combobox", { name: "Part used (optional)" });
  expect(picker.value).toBe("");
  fireEvent.input(form.getByLabelText("Note (optional)"), { target: { value: "Had a bottle already open." } });
  fireEvent.change(picker, { target: { value: receipt.part_id } });
  await form.findByText(/The part is recorded and stock stays at zero/);
  fireEvent.click(form.getByRole("button", { name: "Save changes" }));

  const history = within(await screen.findByRole("region", { name: "Recent work" }));
  await history.findByText("Used Lubricant oil (1 bottle) · No stock deducted");
  fireEvent.click(await screen.findByRole("button", { name: "Change details" }));
  expect(screen.queryByRole("combobox", { name: "Part used (optional)" })).toBeNull();
});
