import type { Flat } from "./engine";

export const difference = ([ax, ay]: Flat, [bx, by]: Flat): Flat => [ax - bx, ay - by];
export const cross = ([ax, ay]: Flat, [bx, by]: Flat) => ax * by - ay * bx;
export const dot = ([ax, ay]: Flat, [bx, by]: Flat) => ax * bx + ay * by;
export const length = ([x, y]: Flat) => Math.hypot(x, y);
export const finite = (point: Flat) => point.every(Number.isFinite);
export const offset = ([x, y]: Flat, [dx, dy]: Flat, scale: number): Flat => [x + dx * scale, y + dy * scale];
export const unit = ([x, y]: Flat, span: number): Flat => [x / span, y / span];
