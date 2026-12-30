import type { Notice } from "./worker-side";

/** STEP notes describe omissions or small gaps that need not interrupt opening. */
export function isNote({ kind }: Notice) {
  return kind === "step-gaps" || kind === "step" || kind === "step-lines";
}
