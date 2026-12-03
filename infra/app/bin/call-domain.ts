// Signs in as a test user and calls a domain through the Frontdoor:
// `tsx bin/call-domain.ts <stage> <environment> [<method>] <path> [<body>]`, with
// FLEX_TEST_USERNAME and FLEX_TEST_PASSWORD set. The method is GET unless one is given, and a body
// is sent as JSON, exactly as written:
//
//   tsx bin/call-domain.ts platform-dev development /app/example/v1/hello
//   tsx bin/call-domain.ts platform-dev development /app/example/v1/topics
//   tsx bin/call-domain.ts platform-dev development PUT /app/example/v1/topics \
//     '{"topics":[{"id":"t1","title":"Tax"}]}'
//
// It takes the pool, its client and the Frontdoor's address from config, and needs no AWS
// credentials: Cognito's InitiateAuth is public. It prints the answer and how long the Frontdoor
// took to give it, and never the token or the password. Exits non-zero unless the answer is a 2xx.

import { isRecord } from "@repo/utils/is-record";
import { printable } from "@repo/utils/printable";
import { printableText } from "@repo/utils/printable-text";
import { requiredEnv } from "@repo/utils/required-env";

import { STAGES } from "../src/config/stages.ts";
import { selectStage } from "../src/config/utils/select-stage.ts";

const USAGE =
  "Usage: call-domain.ts <stage> <environment> [<method>] <path> [<body>], where <path> is /app/<domain>/...";

function stringField(value: unknown, name: string): string | undefined {
  const field = isRecord(value) ? value[name] : undefined;
  return typeof field === "string" ? field : undefined;
}

const [stageName, environmentName, ...call] = process.argv.slice(2);
// A path starts with a "/" and a method never does, so the method may be left out.
const [method, path, body, ...extra] = call[0]?.startsWith("/")
  ? ["GET", ...call]
  : [call[0]?.toUpperCase(), ...call.slice(1)];
// The path is written straight after the Frontdoor's host, so it starts as the Frontdoor's paths
// do: anything else could name another host, and send the token there.
if (
  stageName === undefined ||
  environmentName === undefined ||
  method === undefined ||
  path?.startsWith("/app/") !== true ||
  extra.length > 0
) {
  throw new Error(USAGE);
}

const stage = selectStage(STAGES, stageName);
const environment = stage.environments.find(
  ({ name }) => name === environmentName,
);
if (!environment) {
  const known = stage.environments.map(({ name }) => name).join(", ");
  throw new Error(
    `Unknown environment ${JSON.stringify(environmentName)}. ${stage.name} has: ${known}`,
  );
}
const pool = environment.frontdoor.testUserIssuer;
const clientId = pool?.clientIds[0];
if (!pool || clientId === undefined) {
  throw new Error(
    `${stage.name}/${environment.name} doesn't trust test users, so its Frontdoor would refuse the token`,
  );
}

// Cognito's API is at the issuer's origin: the issuer is that origin and the pool's ID.
const cognito = new URL("/", pool.issuer);

async function signIn(username: string, password: string): Promise<string> {
  const response = await fetch(cognito, {
    method: "POST",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": "AWSCognitoIdentityProviderService.InitiateAuth",
    },
    body: JSON.stringify({
      AuthFlow: "USER_PASSWORD_AUTH",
      ClientId: clientId,
      AuthParameters: { USERNAME: username, PASSWORD: password },
    }),
  });
  const body: unknown = await response.json();
  if (!response.ok) {
    throw new Error(
      `Cognito refused the sign-in with ${stringField(body, "__type") ?? String(response.status)}: ${stringField(body, "message") ?? "no message"}`,
    );
  }
  // A user created with a temporary password is asked for a new one, not given a token.
  const challenge = stringField(body, "ChallengeName");
  if (challenge !== undefined) {
    throw new Error(
      `Cognito answered with the challenge ${challenge}, not a token. Give the user a permanent password.`,
    );
  }
  const result = isRecord(body) ? body["AuthenticationResult"] : undefined;
  const token = stringField(result, "AccessToken");
  if (token === undefined) throw new Error("Cognito answered with no token");
  return token;
}

const token = await signIn(
  requiredEnv("FLEX_TEST_USERNAME"),
  requiredEnv("FLEX_TEST_PASSWORD"),
);

const url = `https://${environment.frontdoor.zone.name}${path}`;
// The call to the Frontdoor alone, to the end of its answer: signing in is over by now. It
// includes connecting, which a caller that already holds a connection doesn't wait for.
const started = performance.now();
// A redirect is the answer, not somewhere to follow with the token.
const response = await fetch(url, {
  method,
  headers: {
    authorization: `Bearer ${token}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  },
  ...(body === undefined ? {} : { body }),
  redirect: "manual",
});
const answer = await response.text();
const took = Math.round(performance.now() - started);

console.log(printable(`${method} ${url}`));
console.log(printable(`${String(response.status)} ${response.statusText}`));
console.log(`took: ${String(took)} ms`);
for (const name of ["x-correlation-id", "x-rejected-by", "content-type"]) {
  const value = response.headers.get(name);
  if (value !== null) console.log(printable(`${name}: ${value}`));
}
console.log();
// The method and the path came from the command line and the rest from the domain, so each is
// printable. The body keeps its own lines, so a JSON answer stays readable.
console.log(printableText(answer));

if (!response.ok) process.exitCode = 1;
