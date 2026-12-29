/// <reference path="../../../../shared/web/node_modules/vite/client.d.ts" />

declare const ORCA_MEASURED: boolean;

declare module "virtual:stock-u1" {
  export const encoded: string;
  interface Engine {
    readonly HEAPU8: Uint8Array<ArrayBuffer>;
    _mesh(): number;
    _slice(triangles: number): number;
    _gcode(): number;
  }
  export function create(options: { wasmBinary: Uint8Array; locateFile: () => string }): Promise<Engine>;
}
