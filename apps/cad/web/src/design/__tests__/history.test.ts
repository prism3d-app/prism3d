import { describe, expect, test } from "bun:test";
import type { SingleCommand } from "../commands";
import { type Design, randomId } from "../design";
import { readDesign, writeDesign } from "../document";
import { DesignHistory } from "../history";
import { block, open, outline, plate, send, types, wall } from "./fixtures";

const thicker = { type: "parameter.change", parameter: wall, value: "3 mm" } as const;
const wallOf = (history: DesignHistory) => history.state.design.parameters[0]?.value;

test("the agent is refused until it has seen the person's edit", () => {
  const history = open(plate);
  const seen = history.state.number;
  send(history, thicker, "person");
  const agent = { type: "step.change", step: block, name: "Taller" } as const;
  expect(history.run(agent, seen, "agent")).toEqual({ ok: false, refusal: { code: "changed", state: 2 } });
  expect(history.run(agent, 2, "agent").ok).toBe(true);
  expect(wallOf(history)).toBe("3 mm");
});

test("the person and the agent get the same design from the same command", () => {
  const [person, agent] = [open(plate), open(plate)];
  send(person, thicker, "person");
  send(agent, thicker, "agent");
  expect(writeDesign(agent.state.design)).toBe(writeDesign(person.state.design));
});

describe("undo and redo", () => {
  test("move through every change by anyone", () => {
    const history = open(plate);
    send(history, thicker, "person");
    send(history, { type: "design.units", units: "in" }, "agent");
    history.undo();
    expect([history.state.design.units, wallOf(history)]).toEqual(["mm", "3 mm"]);
    history.undo();
    expect(history.state.design).toEqual(plate);
    expect([history.canUndo, history.canRedo]).toEqual([false, true]);
    history.redo();
    history.redo();
    expect([history.state.design.units, wallOf(history)]).toEqual(["in", "3 mm"]);
    expect([history.canUndo, history.canRedo]).toEqual([true, false]);
  });

  test("count as a change for whoever looked before", () => {
    const history = open(plate);
    send(history, thicker);
    const seen = history.state.number;
    history.undo();
    expect(history.run(thicker, seen, "agent")).toEqual({ ok: false, refusal: { code: "changed", state: 3 } });
  });

  test("a new change after an undo drops what was undone, and a refused one does not", () => {
    const history = open(plate);
    send(history, thicker);
    history.undo();
    history.run({ type: "nonsense" }, history.state.number, "agent");
    expect(history.canRedo).toBe(true);
    send(history, { type: "design.units", units: "in" });
    expect(history.canRedo).toBe(false);
  });

  test("with nothing to undo or redo leave the state alone", () => {
    const history = open(plate);
    history.undo();
    history.redo();
    expect(history.state).toEqual({ number: 1, design: plate });
  });
});

/** The same sequence on every run. */
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

function randomCommand({ parameters, steps }: Design, pick: (below: number) => number, turn: number): SingleCommand {
  const any = <T extends { readonly id: string }>(items: readonly T[], other: string) =>
    items[pick(items.length)]?.id ?? other;
  const [step, target] = [any(steps, outline), any(steps, outline)];
  const parameter = any(parameters, wall);
  const name = parameters[pick(parameters.length)]?.name;
  const size = name ? `${name} + ${turn} mm` : `${turn} mm`;
  const from = { kind: "step", step: target } as const;
  const allowBroken = pick(2) === 0;
  const commands: readonly SingleCommand[] = [
    { type: "parameter.add", name: `n${turn}`, kind: "length", value: size },
    { type: "parameter.change", parameter, name: `r${turn}`, value: size },
    { type: "parameter.move", parameter },
    { type: "parameter.remove", parameter },
    { type: "step.add", step: "outline", name: `Outline ${turn}`, input: { size } },
    { type: "step.add", step: "raise", name: `Raise ${turn}`, input: { from, height: size, result: "join" } },
    { type: "step.change", step, enabled: pick(3) > 0, allowBroken },
    { type: "step.move", step, before: target, allowBroken },
    { type: "step.remove", step, allowBroken },
    { type: "body.rename", body: `${step}/1`, name: `Body ${turn}` },
  ];
  return commands[pick(commands.length)] ?? thicker;
}

test.each([1, 2, 3, 4, 5, 6, 7, 8])(
  "random edits %i always leave a design that opens, and undo back to the first",
  (seed) => {
    const pick = random(seed);
    const history = new DesignHistory(plate, { types, newId: randomId });
    let accepted = 0;
    for (let turn = 1; turn <= 300; turn += 1) {
      const before = history.state;
      const written = writeDesign(before.design);
      const outcome = send(history, randomCommand(before.design, pick, turn));
      // Whether it was accepted or not, the design it was given is untouched.
      expect(writeDesign(before.design)).toBe(written);
      if (!outcome.ok) continue;
      accepted += 1;
      expect(readDesign(writeDesign(history.state.design), types)).toEqual({
        status: "ready",
        design: history.state.design,
        unavailable: [],
      });
    }
    expect(accepted).toBeGreaterThan(50);
    while (history.canUndo) history.undo();
    expect(history.state.design).toEqual(plate);
  },
);
