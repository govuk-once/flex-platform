import type { DriverDefinition, RefineOperation } from "./driver.ts";
import { standardPolicy } from "./presets.ts";
import type {
  GatewayConfig,
  OperationConfig,
  ScheduleConfig,
} from "./types.ts";

// Inferred operation types keep every key the author wrote, so a misspelled field such as
// `hanlder` would otherwise pass. Each key not in the operation type must be `never`, which
// the value never is; the error lands on the misspelled property.
type ExactKeys<TExpected, TActual> = {
  readonly [K in Exclude<keyof TActual, keyof TExpected>]: never;
};

type SchedulesNamed<TNames extends string> = Readonly<
  Record<TNames, ScheduleConfig>
>;

// Operation keys and literals are inferred from the plain GatewayConfig side; NoInfer keeps the
// checks out of inference. A driver with no refinement gets identity from RefineOperation. Only
// the schedules' names are inferred. Each entry is held to ScheduleConfig as it is written, which
// refuses a misspelled field and types a script written in the entry by the access it grants.
export function defineGateway<
  const TDriver extends DriverDefinition,
  const TOps extends Readonly<Record<string, OperationConfig<TDriver>>>,
  TScheduleNames extends string = never,
>(
  config: GatewayConfig<TDriver, TOps, SchedulesNamed<TScheduleNames>> & {
    readonly operations: NoInfer<{
      readonly [K in keyof TOps]: RefineOperation<TDriver, TOps[K]> &
        ExactKeys<OperationConfig<TDriver>, TOps[K]>;
    }>;
  },
): GatewayConfig<TDriver, TOps, SchedulesNamed<TScheduleNames>> {
  return { ...config, policy: { ...standardPolicy, ...config.policy } };
}
