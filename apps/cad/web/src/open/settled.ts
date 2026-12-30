import type { OpenDesign } from "./open-design";
import { LAST_WRITE } from "./requests";

/** Whether this browser has every change of the design, once that is known. */
export function settled(design: OpenDesign) {
  if (design.temporary) return Promise.resolve(!design.isUnkept);
  return new Promise<boolean>((resolve) => {
    const finish = (isKept: boolean) => {
      clearTimeout(limit);
      unsubscribe();
      resolve(isKept);
    };
    const look = () => {
      if (design.isAtRisk || !design.isUnkept) finish(!design.isAtRisk);
    };
    const limit = setTimeout(() => finish(false), LAST_WRITE);
    const unsubscribe = design.subscribe(look);
    look();
  });
}
