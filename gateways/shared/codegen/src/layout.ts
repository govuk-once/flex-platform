// The shape of a gateway's directory: the modules it is generated from, and the generated
// directory beside them. Four build targets, kept apart because they are deployed separately:
// `runtime/` is what the gateway itself runs, `schedules/` is what each of its schedules runs,
// `mock/` is what its mock runs, and `client/` is what a service calling it imports.
//
// gateway.config.ts       the configuration, named the same way for every gateway
// schemas/                the schemas it is generated from, one file for each version
//   0001.json             the first version; the highest number is the one generated from
// schedules/              the script each schedule runs, if the gateway declares any
//   <name>.ts             the default export is the script; the configuration imports it
// fixtures/               what the mock answers, one file for each operation
//   <operation>.json
// .gen/
//   runtime/
//     entry.js          the handler, wiring the configuration, validators and driver
//     validators/       compiled input and outcome validators
//       index.js        what the entry point imports them from
//     bundle.mjs        entry.js and everything it imports, bundled for deployment
//   schedules/
//     manifest.json     every schedule, with its defaults applied; an empty list when none
//     <name>/
//       entry.js        the handler, wiring the schedule's script alone
//       bundle.mjs      entry.js and everything it imports, bundled for deployment
//   mock/
//     config.js         what the runtime reads from the configuration, and nothing else
//     fixtures.js       the fixtures, as codegen checked them
//     entry.js          the handler, wiring those to the runtime's validators and the mock executor
//     bundle.mjs        entry.js and everything it imports, bundled for deployment
//   client/
//     rpc.ts            the call contract, as types
//     index.ts          the contract and a client typed by it, which the package is built from
//     mock.ts           a client answered in process by the gateway's mock, the package's `./mock`
//     package/          the package a domain installs: package.json, its modules and declarations

export const CONFIG_FILE = "gateway.config.ts";

// The versions of a gateway's schemas, kept beside its configuration. JSON rather than a module:
// a version is data to be parsed, never code to be evaluated, and one written once is history,
// which a type keyed by today's operations could not go on checking.
export const SCHEMAS_DIR = "schemas";

// Everything a gateway generates, beside the configuration it was generated from.
export const GENERATED_DIR = ".gen";

export const RUNTIME_DIR = "runtime";
export const MOCK_DIR = "mock";
export const CLIENT_DIR = "client";
export const SCHEDULES_DIR = "schedules";

export const VALIDATORS_DIR = "validators";
export const VALIDATORS_MODULE = "index.js";
export const ENTRY_MODULE = "entry.js";
export const BUNDLE_MODULE = "bundle.mjs";
export const CONTRACT_MODULE = "rpc.ts";
export const CLIENT_ENTRY_MODULE = "index.ts";
export const CLIENT_MOCK_MODULE = "mock.ts";
export const PACKAGE_DIR = "package";
export const MANIFEST_FILE = "manifest.json";
export const MOCK_CONFIG_MODULE = "config.js";
export const FIXTURES_MODULE = "fixtures.js";

// A gateway's fixtures, beside its schemas. One JSON file for each operation, named for it, so
// a gateway with many operations keeps each one's answers apart.
export const FIXTURES_DIR = "fixtures";

// The gateway configuration, as the entry point reaches it from inside the runtime directory:
// up through it and the generated directory.
export const CONFIG_MODULE = `../../${CONFIG_FILE}`;

// Where a gateway keeps each schedule's script, beside its configuration, one module a schedule.
export const SCRIPTS_DIR = "schedules";

export function scriptFile(name: string): string {
  return `${SCRIPTS_DIR}/${name}.ts`;
}

// A schedule's script, as its entry point reaches it from inside the schedule's own directory: up
// through it, the schedules directory and the generated directory.
export function scriptModule(name: string): string {
  return `../../../${scriptFile(name)}`;
}
