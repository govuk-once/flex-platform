type StackFormatter = (error: Error, callSites: NodeJS.CallSite[]) => unknown;

// Reads V8's structured frames for one error by formatting its stack under a temporary
// Error.prepareStackTrace that hands that error's call sites to `read`, and then delegates to the
// formatter already installed, so the stack ends up exactly as it would have anyway. Nothing is
// read from the resulting string. V8 formats a stack once, so an error whose stack was already
// read, or replaced, yields nothing. Installed and restored synchronously; without a usable
// formatter to delegate to, nothing is installed and nothing is read.
export function readCallSites<T>(
  target: Error,
  read: (callSites: readonly NodeJS.CallSite[]) => T,
): T | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(
    Error,
    "prepareStackTrace",
  );
  if (descriptor === undefined || typeof descriptor.value !== "function") {
    return undefined;
  }
  const previous = descriptor.value as StackFormatter;
  let result: { readonly value: T } | undefined;
  const hook: StackFormatter = (error, callSites) => {
    if (error === target && result === undefined) {
      result = { value: read(callSites) };
    }
    return previous.call(Error, error, callSites);
  };
  try {
    Object.defineProperty(Error, "prepareStackTrace", {
      ...descriptor,
      value: hook,
    });
  } catch {
    return undefined;
  }
  try {
    void target.stack; // NOSONAR: reading it is what runs the hook
  } finally {
    Object.defineProperty(Error, "prepareStackTrace", descriptor);
  }
  return result?.value;
}
