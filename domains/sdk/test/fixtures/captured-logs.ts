// A destination for a logger that keeps every line it is given, oldest first.

import { isRecord } from "@repo/utils/is-record";

export type LogLine = Readonly<Record<string, unknown>>;

export interface CapturedLogs {
  readonly lines: LogLine[];
  readonly destination: { readonly write: (line: string) => void };
}

export function captureLogs(): CapturedLogs {
  const lines: LogLine[] = [];

  return {
    lines,
    destination: {
      write: (line) => {
        const parsed: unknown = JSON.parse(line);

        if (isRecord(parsed)) lines.push(parsed);
      },
    },
  };
}
