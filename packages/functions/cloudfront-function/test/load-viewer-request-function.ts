import type { ViewerRequestEvent } from "../src/function/event.ts";

export interface LoadedViewerRequestFunction {
  readonly handler: (event: ViewerRequestEvent) => unknown;
  readonly accessLog: readonly string[];
}

const RUNTIME_IMPORT = /import (\w+) from\s*"cloudfront";?/;

// Loads a built viewer request function as a module: the code as CloudFront receives it, with the
// export the build removed put back so a test can call it, and the runtime's cloudfront module,
// which Node lacks, replaced by one that keeps what is written to the access log. A data: URL needs
// no file, and a module loaded from one can still import built-ins such as crypto.
export async function loadViewerRequestFunction(
  code: string,
): Promise<LoadedViewerRequestFunction> {
  if (!RUNTIME_IMPORT.test(code)) {
    throw new Error("The code doesn't import the runtime's cloudfront module");
  }

  const source = [
    "const accessLog = [];",
    code.replace(
      RUNTIME_IMPORT,
      "const $1 = { logCustomData: (value) => { accessLog.push(value); } };",
    ),
    "export { handler, accessLog };",
  ].join("\n");

  return (await import(
    `data:text/javascript,${encodeURIComponent(source)}`
  )) as LoadedViewerRequestFunction;
}
