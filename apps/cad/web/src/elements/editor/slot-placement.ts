import type { Units } from "../../design/design";
import { SAME } from "../../engine/outline";
import { type Corner, type SizedInput, sizeIn } from "./sketch-input";

type SlotInput = Extract<SizedInput, { shape: "slot" }>;
const degrees = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 10 });

function axis([x, y]: Corner, [bx, by]: Corner) {
  const dx = bx - x;
  const dy = by - y;
  return { dx, dy, span: Math.hypot(dx, dy) };
}

export function slotAxis(input: SlotInput, first: Corner, second: Corner, units: Units): SlotInput | undefined {
  const { dx, dy, span } = axis(first, second);
  if (span <= SAME) return undefined;
  const angle = degrees.format((Math.atan2(dy, dx) * 180) / Math.PI);
  return { ...input, spacing: sizeIn(span, units), angle: `${angle} deg` };
}

export function slotSide(input: SlotInput, first: Corner, second: Corner, [x, y]: Corner, units: Units): SlotInput {
  const { dx, dy, span } = axis(first, second);
  const distance = Math.abs((dx / span) * (y - first[1]) - (dy / span) * (x - first[0]));
  return { ...input, width: sizeIn(distance * 2, units) };
}
