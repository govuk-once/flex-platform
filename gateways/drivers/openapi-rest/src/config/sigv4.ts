import type { SigV4Deps } from "../runtime/sigv4.ts";
import type { OpenApiRestAuth } from "./auth.ts";
import {
  isSecretField,
  type SecretField,
  type Setting,
} from "./secret-field.ts";

// AWS Signature Version 4, for an upstream behind IAM authorisation: an API Gateway stage, say.
// Unlike a token, it is not a credential attached to a request but a signature over one, the
// method, the address, the headers and a hash of the body, which is why an authentication is
// shown the request it authenticates.
//
// The credentials are a role's that the upstream's owner grants the gateway's account, assumed
// through STS with the gateway's own: the role's ARN, and the external ID its trust policy may
// ask for, are fields of the secret the configuration names. What the assumed role may call is
// granted where it is defined. Its credentials are short-lived; they are held until shortly
// before they expire and assumed again then.

export interface SigV4Role {
  // The role to assume, from the secret.
  readonly arn: SecretField;
  // The value the role's trust policy asks for, where it asks for one: it guards the role
  // against a caller acting for someone else. From the secret.
  readonly externalId?: SecretField;
  // Who is calling, as it appears in the upstream's own audit trail. Written in the
  // configuration.
  readonly sessionName: string;
}

export interface SigV4Options {
  // What the upstream is, as AWS names it for signing: "execute-api" for an API Gateway stage.
  readonly service: string;
  // The region the upstream is in, which need not be the gateway's: written in the
  // configuration, or read from the secret where the upstream keeps it there.
  readonly region: Setting;
  readonly role: SigV4Role;
}

// The header a payload hash is written in. The signer takes the value already on a request as
// the hash rather than computing one from the body, so a request that carried its own would be
// signed over a body it did not send: a caller mapping this header and sending
// "UNSIGNED-PAYLOAD" would sign every body the same. It is the authentication's, so nothing
// else may set it, and it is taken off whatever reaches the signer.
export const PAYLOAD_HASH = "x-amz-content-sha256";

// The headers a signature travels in. The session token is a role's; a long-lived key has none.
// `date` is owned so nothing else sets it: the signer leaves it out, for `x-amz-date`.
export const OWNED: readonly string[] = [
  "authorization",
  "date",
  PAYLOAD_HASH,
  "x-amz-date",
  "x-amz-security-token",
];

// What this signs for. Signing is not one algorithm with a service name in it: S3 wants the
// payload hash in a header and its path left unnormalised, and others differ again. What is
// listed is what this was written for; another is added by implementing what it asks for rather
// than by naming it, so one that is merely named is refused.
const SERVICES: ReadonlySet<string> = new Set(["execute-api"]);

// A service or a region, as AWS names one.
export const NAME = /^[a-z0-9-]+$/;
// What STS accepts as a session name.
const SESSION_NAME = /^[\w+=,.@-]{2,64}$/;

function checked(value: unknown, what: string): string {
  if (typeof value !== "string" || !NAME.test(value)) {
    throw new TypeError(
      `sigV4 auth: ${what} must be a name of lowercase letters, digits and hyphens`,
    );
  }
  return value;
}

function secretField(value: unknown, what: string): SecretField {
  if (!isSecretField(value)) {
    throw new TypeError(
      `sigV4 auth: ${what} must name the secret field that holds it, with fromSecret`,
    );
  }
  return value;
}

// The signing itself, under whatever service name it is given: AWS publishes the examples this
// is checked against under names no upstream has. Not exported from the package, so a gateway
// reaches this only through `sigV4`, which is where a service is held to one this signs for.
export function sigV4With(
  options: SigV4Options,
  deps: SigV4Deps = {},
): OpenApiRestAuth {
  const service = checked(options.service, "service");
  const { region } = options;
  if (typeof region === "string") checked(region, "region");
  else secretField(region, "region");
  const arn = secretField(options.role?.arn, "role.arn");
  const externalId =
    options.role.externalId === undefined
      ? undefined
      : secretField(options.role.externalId, "role.externalId");
  const { sessionName } = options.role;
  if (typeof sessionName !== "string" || !SESSION_NAME.test(sessionName)) {
    throw new TypeError(
      "sigV4 auth: role.sessionName must be 2 to 64 letters, digits or any of + = , . @ _ -",
    );
  }

  return {
    headers: OWNED,
    fields: [
      arn,
      ...(externalId === undefined ? [] : [externalId]),
      ...(typeof region === "string" ? [] : [region]),
    ],
    // Loaded when the executor is created, so a configuration brings in no AWS code.
    create: async ({ secret }) => {
      const { createSigner } = await import("../runtime/sigv4.ts");
      return createSigner(
        {
          service,
          region,
          arn,
          ...(externalId === undefined ? {} : { externalId }),
          sessionName,
        },
        secret,
        deps,
      );
    },
  };
}

export function sigV4(options: SigV4Options): OpenApiRestAuth {
  const service = checked(options.service, "service");
  if (!SERVICES.has(service)) {
    throw new TypeError(
      `sigV4 auth: service "${service}" is not one this signs for (${[...SERVICES].join(", ")}): it puts the payload hash in the signature rather than in a header, and leaves the path to be normalised, neither of which every service accepts`,
    );
  }
  return sigV4With(options);
}
