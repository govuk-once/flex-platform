import { readCallSites } from "./internal/call-sites.ts";
import { selectFrameLocations } from "./internal/frame-locations.ts";

export interface UnexpectedErrorSummary {
  readonly frames: readonly string[];
}

// The locations of the frames where one error was created, or none when they can't be read.
function captureFrames(target: Error): string[] {
  return readCallSites(target, selectFrameLocations) ?? [];
}

// What to log for an error nothing declared: where it was created, and nothing else.
// The message, name, properties, cause and stack text can all carry a payload, so none of them
// is copied. Total by construction: a throwing getter or formatter yields an empty list.
export function describeUnexpectedError(err: unknown): UnexpectedErrorSummary {
  try {
    if (Error.isError(err)) {
      return { frames: captureFrames(err) };
    }
  } catch {
    // A throwing getter or formatter says nothing safe about the error either.
  }
  return { frames: [] };
}
