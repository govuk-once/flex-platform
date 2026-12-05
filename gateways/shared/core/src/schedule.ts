// A gateway's schedules, as types only: what a script that runs on a schedule is, and what it is
// given. The runtime builds the context, and a gateway's configuration holds the scripts.

import type { DriverLogger } from "./driver.ts";
import type { SecretObject } from "./secret.ts";

// What a schedule may do with the gateway's secret. Its entry in the configuration grants it.
export type ScheduleAccess = "none" | "read" | "read-write";

// The gateway's secret, to a schedule that may read it. No cache: a schedule acts on the value it
// read, so every read reaches the store. Nothing has checked what the secret holds, so a script
// checks each field it uses.
export interface SecretReader {
  read(): Promise<SecretObject>;
}

// The fields of the secret to change, by name. A field given as `undefined` is removed.
export type SecretChanges = Readonly<Record<string, unknown>>;

// The gateway's secret, to a schedule that may also write it.
export interface SecretWriter extends SecretReader {
  // Changes the fields named and leaves every other as the store holds it. Nothing checks what a
  // script stores, so it checks each value before it gives it: the gateway reads the same secret.
  update(changes: SecretChanges): Promise<void>;
}

interface ScheduleRun<TAccess extends ScheduleAccess> {
  // What the schedule's entry grants. It keeps a script written for one level out of an entry
  // that grants another, in either direction.
  readonly access: TAccess;
  // Aborts shortly before the run's deadline.
  readonly signal: AbortSignal;
  // A script's log lines are held to a driver's: never a credential, a payload value, or text an
  // upstream wrote.
  readonly log: DriverLogger;
  // How a script reaches the network. Each call is held to the run's signal. Nothing validates
  // what comes back, so a script checks an answer before it uses it.
  readonly fetch: typeof fetch;
  // The schedule's own address, which its deployment gives it. It is set apart from the
  // gateway's upstream target, since a schedule may call somewhere else, and may be the same
  // address.
  readonly target: string;
}

interface ScheduleContexts {
  readonly none: ScheduleRun<"none">;
  readonly read: ScheduleRun<"read"> & { readonly secret: SecretReader };
  readonly "read-write": ScheduleRun<"read-write"> & {
    readonly secret: SecretWriter;
  };
}

// What one run of a schedule is given. The secret is there only where the entry grants access to
// it, and can be written only where the entry grants "read-write".
export type ScheduleContext<TAccess extends ScheduleAccess> =
  ScheduleContexts[TAccess];

// A script that runs on a schedule: a function of its context and nothing else. It says which
// access it was written for by the context it takes.
export type ScheduleScript<TAccess extends ScheduleAccess> = (
  ctx: ScheduleContext<TAccess>,
) => Promise<void>;
