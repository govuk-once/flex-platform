import { type KeyTableItem, wholeNumber } from "./item.ts";

/** When a key is used, in seconds since the epoch. Both tables hold a key's times. */
export interface KeyTimes {
  /** When it is first used. */
  readonly activeFrom: number;
  /** When it stops: when the key after it starts. Not set until that key is scheduled. */
  readonly activeUntil?: number;
}

/** The times an item holds, or undefined when they are not a key's: an end must follow its start. */
export function keyTimesOf(item: KeyTableItem): KeyTimes | undefined {
  const activeFrom = wholeNumber(item.activeFrom);
  if (activeFrom === undefined) return undefined;
  if (item.activeUntil === undefined) return { activeFrom };
  const activeUntil = wholeNumber(item.activeUntil);
  if (activeUntil === undefined || activeUntil <= activeFrom) return undefined;
  return { activeFrom, activeUntil };
}

/** A key's times, as an item holds them. */
export function keyTimesItem({
  activeFrom,
  activeUntil,
}: KeyTimes): KeyTableItem {
  return {
    activeFrom: { N: String(activeFrom) },
    ...(activeUntil !== undefined && {
      activeUntil: { N: String(activeUntil) },
    }),
  };
}

/** Whether a key is in use at `seconds`: it has started, and has not stopped. */
export function activeAt(
  { activeFrom, activeUntil }: KeyTimes,
  seconds: number,
): boolean {
  return (
    activeFrom <= seconds &&
    (activeUntil === undefined || activeUntil > seconds)
  );
}
