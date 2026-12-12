// Signs in as a test user and calls a domain through the Frontdoor:
// `tsx bin/call-domain.ts <stage> <environment> [<method>] <path> [<body>] [--seal <value>]`, with
// FLEX_TEST_USERNAME and FLEX_TEST_PASSWORD set. The method is GET unless one is given, and a body
// is sent as JSON, exactly as written:
//
//   tsx bin/call-domain.ts platform-dev development /app/example/v1/hello
//   tsx bin/call-domain.ts platform-dev development /app/example/v1/topics
//   tsx bin/call-domain.ts platform-dev development PUT /app/example/v1/topics \
//     '{"topics":[{"id":"t1","title":"Tax"}]}'
//   tsx bin/call-domain.ts platform-dev development /app/example/v1/linked \
//     --seal '{"linkId":"l1"}'
//
// `--seal` seals its value, as UTF-8 text, for the domain the path names, as an external system
// would: to the newest key the Frontdoor's JWKS endpoint publishes. The request sends it as
// `x-flex-sealed`.
//
// It takes the pool, its client and the Frontdoor's address from config, and needs no AWS
// credentials: Cognito's InitiateAuth is public. It prints the answer and how long the Frontdoor
// took to give it, and never the token or the password. Exits non-zero unless the answer is a 2xx.

import {
  constants,
  createCipheriv,
  createPublicKey,
  publicEncrypt,
  randomBytes,
} from "node:crypto";

import {
  CORRELATION_ID_HEADER,
  REJECTED_BY_HEADER,
  SEALED_HEADER,
  SEALED_VALUE_MAX_LENGTH,
} from "@repo/platform-contract/headers";
import { isRecord } from "@repo/utils/is-record";
import { printable } from "@repo/utils/printable";
import { printableText } from "@repo/utils/printable-text";
import { requiredEnv } from "@repo/utils/required-env";

import { STAGES } from "../src/config/stages.ts";
import { selectStage } from "../src/config/utils/select-stage.ts";

const USAGE =
  "Usage: call-domain.ts <stage> <environment> [<method>] <path> [<body>] [--seal <value>], where <path> is /app/<domain>/...";

function stringField(value: unknown, name: string): string | undefined {
  const field = isRecord(value) ? value[name] : undefined;
  return typeof field === "string" ? field : undefined;
}

// `--seal` and its value may come anywhere after the environment.
const args = process.argv.slice(2);
const sealAt = args.indexOf("--seal");
const sealValue = sealAt === -1 ? undefined : args[sealAt + 1];
if (sealAt !== -1) {
  if (sealValue === undefined || sealValue === "") throw new Error(USAGE);
  args.splice(sealAt, 2);
}

const [stageName, environmentName, ...call] = args;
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
const pool = environment.testing?.userIssuer;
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

const frontdoor = `https://${environment.frontdoor.zone.name}`;

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

// The steps in the docs' "Sealing a value", with Node's crypto: the newest published key, the
// protected header's four members, RSA-OAEP-256 for a fresh content key, and AES-256-GCM for the
// value, with the header's base64url text as the additional authenticated data.
async function seal(value: string, domain: string): Promise<string> {
  const response = await fetch(`${frontdoor}/.well-known/jwks.json`, {
    headers: { "user-agent": "flex-call-domain" },
    redirect: "manual",
  });
  if (!response.ok) {
    throw new Error(
      `The JWKS endpoint answered with ${String(response.status)}`,
    );
  }
  const set: unknown = await response.json();
  const keys = isRecord(set) ? set["keys"] : undefined;
  const jwk: unknown = Array.isArray(keys) ? keys.at(-1) : undefined;
  const kid = stringField(jwk, "kid");
  if (!isRecord(jwk) || kid === undefined || jwk["kty"] !== "RSA") {
    throw new Error("The JWKS endpoint answered with no RSA key to seal to");
  }

  const header = base64url(
    Buffer.from(
      JSON.stringify({ alg: "RSA-OAEP-256", enc: "A256GCM", kid, domain }),
    ),
  );
  const contentKey = randomBytes(32);
  const iv = randomBytes(12);
  const encryptedKey = publicEncrypt(
    {
      key: createPublicKey({ key: jwk, format: "jwk" }),
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    contentKey,
  );
  const cipher = createCipheriv("aes-256-gcm", contentKey, iv, {
    authTagLength: 16,
  });
  cipher.setAAD(Buffer.from(header, "ascii"));
  const ciphertext = Buffer.concat([
    cipher.update(value, "utf8"),
    cipher.final(),
  ]);
  const sealed = [
    header,
    base64url(encryptedKey),
    base64url(iv),
    base64url(ciphertext),
    base64url(cipher.getAuthTag()),
  ].join(".");
  if (sealed.length > SEALED_VALUE_MAX_LENGTH) {
    throw new Error(
      `The sealed value is ${String(sealed.length)} characters, over the Frontdoor's ${String(SEALED_VALUE_MAX_LENGTH)}`,
    );
  }
  console.log(
    printable(
      `sealed for ${domain} with key ${kid}: ${String(sealed.length)} characters`,
    ),
  );
  return sealed;
}

// The domain is the segment after /app/, which is what the Frontdoor routes by.
const domain = path.split("/")[2] ?? "";
const sealed =
  sealValue === undefined ? undefined : await seal(sealValue, domain);

const url = `${frontdoor}${path}`;
// The call to the Frontdoor alone, to the end of its answer: signing in is over by now. It
// includes connecting, which a caller that already holds a connection doesn't wait for.
const started = performance.now();
// A redirect is the answer, not somewhere to follow with the token.
const response = await fetch(url, {
  method,
  headers: {
    authorization: `Bearer ${token}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
    ...(sealed === undefined ? {} : { [SEALED_HEADER]: sealed }),
  },
  ...(body === undefined ? {} : { body }),
  redirect: "manual",
});
const answer = await response.text();
const took = Math.round(performance.now() - started);

console.log(printable(`${method} ${url}`));
console.log(printable(`${String(response.status)} ${response.statusText}`));
console.log(`took: ${String(took)} ms`);
for (const name of [
  CORRELATION_ID_HEADER,
  REJECTED_BY_HEADER,
  "content-type",
]) {
  const value = response.headers.get(name);
  if (value !== null) console.log(printable(`${name}: ${value}`));
}
console.log();
// The method and the path came from the command line and the rest from the domain, so each is
// printable. The body keeps its own lines, so a JSON answer stays readable.
console.log(printableText(answer));

if (!response.ok) process.exitCode = 1;
