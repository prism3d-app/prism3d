import { expect, test } from "bun:test";
import { emptyMembership, placePart, takePart, transferPart } from "../part-membership";

test("moving a source occurrence and returning it restores the original membership", () => {
  const part = { source: 0, plate: 7, index: 3 };
  const removed = takePart(emptyMembership, 7, part);
  const moved = placePart(emptyMembership, 1, part);
  if (!removed || !moved) throw new Error("Expected a movable occurrence");
  expect(removed).toEqual({ excluded: [3], added: [] });
  expect(moved).toEqual({ excluded: [], added: [part] });
  expect(takePart(removed, 7, part)).toBeUndefined();
  expect(placePart(moved, 1, part)).toBeUndefined();
  expect(takePart(moved, 1, part)).toEqual(emptyMembership);
  expect(placePart(removed, 7, part)).toEqual(emptyMembership);
  expect(placePart(emptyMembership, 7, part)).toBeUndefined();
});

test("identical occurrence indices from different sources do not collide", () => {
  const first = { source: 1, plate: 1, index: 0 };
  const second = { source: 2, plate: 1, index: 0 };
  expect(takePart(emptyMembership, 1, second)).toBeUndefined();
  const one = placePart(emptyMembership, 1, first);
  if (!one) throw new Error("Expected an imported part");
  const two = placePart(one, 1, second);
  if (!two) throw new Error("Expected two separate source parts");
  expect(takePart(two, 1, first)).toEqual({ excluded: [], added: [second] });
  expect(one).toEqual({ excluded: [], added: [first] });
});

test("a transfer to an incompatible membership does not detach the source part", () => {
  const part = { source: 0, plate: 1, index: 0 };
  const source = { sourceNumber: 1, membership: emptyMembership };
  const destination = { sourceNumber: null, membership: { excluded: [], added: [part] } };
  expect(transferPart(source, destination, part)).toBeUndefined();
  expect(source.membership).toEqual(emptyMembership);
  expect(destination.membership.added).toEqual([part]);
  expect(transferPart(source, { ...destination, membership: emptyMembership }, part)).toEqual({
    remaining: { excluded: [0], added: [] },
    placed: { excluded: [], added: [part] },
  });
});
