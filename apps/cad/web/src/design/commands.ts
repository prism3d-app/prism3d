import type { Json, QuantityKind, Units } from "./design";

/**
 * The only ways to change a design. The screen and the agent send the same ones. `id` lets later commands of a group
 * name what this one adds. `before` places it, and leaving it out means last.
 */
export type SingleCommand =
  | {
      readonly type: "parameter.add";
      readonly id?: string;
      readonly name: string;
      readonly kind: QuantityKind;
      readonly value: string;
      readonly note?: string;
      readonly before?: string;
    }
  | {
      readonly type: "parameter.change";
      readonly parameter: string;
      readonly name?: string;
      readonly kind?: QuantityKind;
      readonly value?: string;
      readonly note?: string;
    }
  | { readonly type: "parameter.move"; readonly parameter: string; readonly before?: string }
  | { readonly type: "parameter.remove"; readonly parameter: string }
  | {
      readonly type: "step.add";
      readonly id?: string;
      readonly step: string;
      readonly name: string;
      readonly input: Readonly<Record<string, Json>>;
      readonly before?: string;
    }
  | {
      readonly type: "step.change";
      readonly step: string;
      readonly name?: string;
      readonly enabled?: boolean;
      /** Replaces the whole input. */
      readonly input?: Readonly<Record<string, Json>>;
      readonly allowBroken?: boolean;
    }
  | { readonly type: "step.move"; readonly step: string; readonly before?: string; readonly allowBroken?: boolean }
  | { readonly type: "step.remove"; readonly step: string; readonly allowBroken?: boolean }
  | { readonly type: "body.rename"; readonly body: string; readonly name: string }
  | { readonly type: "design.units"; readonly units: Units };

/** All of the commands, or none. */
export interface GroupCommand {
  readonly type: "group";
  readonly commands: readonly SingleCommand[];
}

export type Command = SingleCommand | GroupCommand;
