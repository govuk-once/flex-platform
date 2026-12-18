// Which kind of test a client is created in, from the test file's name, and whether its gateways
// suit it. An `*.api.test.*` file runs in process and against the deployed domain, so every gateway
// it calls is mocked. An `*.e2e.test.*` file runs only against the deployed domain, so it calls at
// least one deployed gateway. The file is the nearest one on the call stack named as a test, so a
// helper between it and the harness is passed over. With none on the stack, nothing is checked.

import type { GatewayTarget } from "./index.ts";

const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const API_TEST_FILE = /\.api\.test\.[cm]?[jt]sx?$/;
const E2E_TEST_FILE = /\.e2e\.test\.[cm]?[jt]sx?$/;

// A path or a `file:` URL without a query or fragment a runner added.
function withoutQuery(file: string): string {
  const ends = [file.indexOf("?"), file.indexOf("#")].filter((at) => at >= 0);
  return ends.length === 0 ? file : file.slice(0, Math.min(...ends));
}

// A file's name as a message shows it: what follows the path's last separator.
function fileName(file: string): string {
  const path = withoutQuery(file);
  return path.slice(
    Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1,
  );
}

/** The nearest file named as a test, of `files`, nearest first, without a query a runner added. */
export function nearestTestFile(files: readonly string[]): string | undefined {
  return files.map(withoutQuery).find((file) => TEST_FILE.test(file));
}

/**
 * What is wrong with creating a client of `targets` in `file`, or `undefined` when nothing is: a
 * file of neither kind, an api test that calls a deployed gateway, or an e2e test that calls none.
 */
export function testFileProblem(
  file: string,
  targets: ReadonlyMap<string, GatewayTarget>,
): string | undefined {
  const name = fileName(file);
  const deployed = [...targets]
    .filter(([, target]) => target === "deployed")
    .map(([gateway]) => JSON.stringify(gateway));

  if (API_TEST_FILE.test(file)) {
    return deployed.length === 0
      ? undefined
      : `${name} is an api test, which runs in process too, so it mocks every gateway. Mock ${deployed.join(", ")}, or name the file *.e2e.test.ts`;
  }
  if (E2E_TEST_FILE.test(file)) {
    return deployed.length > 0
      ? undefined
      : `${name} is an e2e test, which runs only against the deployed domain, so it calls at least one deployed gateway. Mark one "deployed", or name the file *.api.test.ts`;
  }
  return deployed.length === 0
    ? `${name} creates a test client, so it is named *.api.test.ts, which runs in process and against the deployed domain`
    : `${name} creates a test client that calls a deployed gateway, so it is named *.e2e.test.ts, which runs only against the deployed domain`;
}
