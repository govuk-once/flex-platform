import { fromTemporaryCredentials } from "@aws-sdk/credential-providers";
import {
  AWS_REQUEST_HANDLER,
  cacheLoadTimer,
  GatewayError,
} from "@repo/gateway-runtime";
import { keptWhile } from "@repo/utils/kept-while";
import { Hash } from "@smithy/hash-node";
import { SignatureV4 } from "@smithy/signature-v4";

import type {
  OpenApiRestAuthDeps,
  OpenApiRestAuthInstance,
} from "../config/auth.ts";
import type {
  SecretField,
  SecretValues,
  Setting,
} from "../config/secret-field.ts";
import { NAME, OWNED, PAYLOAD_HASH } from "../config/sigv4.ts";

// The signing sigV4 defines: config/sigv4.ts checks the options and imports this when the
// executor is created.

export interface Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly expiration?: Date;
}

// What assuming a role is given, read from the secret on the request that needs it.
export interface AssumedRole {
  readonly arn: string;
  readonly externalId?: string;
  readonly sessionName: string;
}

// What a test supplies in place of the platform's: credentials that STS did not issue, and a
// time that is not now.
export interface SigV4Deps {
  readonly assumeRole?: (role: AssumedRole) => () => Promise<Credentials>;
  readonly now?: () => Date;
}

// STS is called in the gateway's own region, the SDK's default from `AWS_REGION`, whatever region
// the upstream signs in: that is where the network's STS endpoint is, and credentials from a
// regional STS endpoint are valid in every region.
const assumeWithSts = (role: AssumedRole): (() => Promise<Credentials>) =>
  fromTemporaryCredentials({
    params: {
      RoleArn: role.arn,
      RoleSessionName: role.sessionName,
      ...(role.externalId === undefined ? {} : { ExternalId: role.externalId }),
    },
    clientConfig: {
      // Bounded, since an assumption is shared by every request that waits for it.
      requestHandler: AWS_REQUEST_HANDLER,
    },
  });

// How long before they expire credentials are assumed again: a request signed with ones about
// to lapse can be refused by the time it arrives.
const RENEW_BEFORE_MS = 5 * 60 * 1000;

// One role's credentials, assumed once and held until they are about to expire. Requests that
// arrive while they are being assumed wait for the same assumption; one that fails is not held,
// so the next request assumes the role again.
function heldCredentials(
  assume: () => Promise<Credentials>,
): () => Promise<Credentials> {
  return keptWhile(
    assume,
    ({ expiration }) =>
      expiration === undefined ||
      expiration.getTime() - Date.now() > RENEW_BEFORE_MS,
  );
}

// A query name an object literal reads as its prototype rather than as a name. The signer
// canonicalises a query through an ordinary object, so such a name would be left out of the
// signature while the request still carried it, and the upstream would check a signature over a
// query it did not receive. A null-prototype object here would not help: the loss is the
// signer's, which is not this driver's to change.
const PROTOTYPE_NAME = "__proto__";

// Signature Version 4's own query names, whatever their case. The signer leaves `X-Amz-Signature`
// out as well, and the rest are how a request is signed in its query, which this one is not.
const SIGNING_NAME_PREFIX = "x-amz-";

// A value the secret holds, read for one request. A required field is always there, since the
// secret is refused without it; a region is held to the shape of one, since the secret is not
// the configuration's to check. Failures name the field, never what it held.
function read(values: SecretValues, field: SecretField): string | undefined {
  return values.get(field);
}

// What to sign with, as sigV4 checked it.
export interface SigningOptions {
  readonly service: string;
  readonly region: Setting;
  readonly arn: SecretField;
  readonly externalId?: SecretField;
  readonly sessionName: string;
}

export function createSigner(
  { service, region, arn, externalId, sessionName }: SigningOptions,
  secret: OpenApiRestAuthDeps["secret"],
  deps: SigV4Deps = {},
): OpenApiRestAuthInstance {
  const assume = deps.assumeRole ?? assumeWithSts;

  // Each assumption is made for the call that needs it, and logged with its IDs. One timer for
  // every role, so an assumption after a refusal or a rotation is a refresh.
  const timeAssumption = cacheLoadTimer("role_credentials");

  // One held set of credentials for each role the secret has named: usually one, and a new
  // one when the secret is rotated to another role or another external ID.
  const roles = new Map<string, () => Promise<Credentials>>();
  const credentialsFor = (role: AssumedRole) => {
    const key = JSON.stringify([role.arn, role.externalId]);
    let credentials = roles.get(key);
    if (credentials === undefined) {
      const assumeRole = assume(role);
      credentials = heldCredentials(() => timeAssumption(assumeRole));
      roles.set(key, credentials);
    }
    return credentials;
  };

  return {
    // Credentials the upstream refused are assumed again, not held until they expire.
    refused: () => {
      roles.clear();
    },
    async headers({ method, url, headers, body }) {
      const values = await secret.get();
      const roleArn = read(values, arn);
      const signingRegion =
        typeof region === "string" ? region : read(values, region);
      if (roleArn === undefined || signingRegion === undefined) {
        throw new GatewayError(
          "INTERNAL",
          "sigV4 auth: the secret holds no role or no region to sign with",
        );
      }
      if (!NAME.test(signingRegion)) {
        throw new GatewayError(
          "INTERNAL",
          "sigV4 auth: the secret's region is not a region name",
        );
      }
      const external =
        externalId === undefined ? undefined : read(values, externalId);
      const signer = new SignatureV4({
        service,
        region: signingRegion,
        credentials: credentialsFor({
          arn: roleArn,
          ...(external === undefined ? {} : { externalId: external }),
          sessionName,
        }),
        sha256: Hash.bind(null, "sha256"),
        // The hash of the body is part of what is signed either way; the header that repeats
        // it is for services that ask for it, which an API Gateway stage does not.
        applyChecksum: false,
      });

      const query: Record<string, string | string[]> = {};
      for (const name of new Set(url.searchParams.keys())) {
        if (
          name === PROTOTYPE_NAME ||
          name.toLowerCase().startsWith(SIGNING_NAME_PREFIX)
        ) {
          throw new GatewayError(
            "INTERNAL",
            `sigV4 auth: a query parameter named "${PROTOTYPE_NAME}", or starting "${SIGNING_NAME_PREFIX}", cannot be signed`,
          );
        }
        const repeated = url.searchParams.getAll(name);
        query[name] = repeated.length === 1 ? (repeated[0] ?? "") : repeated;
      }
      // The host is signed, and is the transport's to send: it is named here so the
      // signature covers the one the request goes to. The payload hash is not taken from
      // what reached here; the signer computes it from the body below.
      const given: Record<string, string> = {
        ...Object.fromEntries(headers),
        host: url.host,
      };
      delete given[PAYLOAD_HASH];

      const signed = await signer.sign(
        {
          method,
          protocol: url.protocol,
          hostname: url.hostname,
          ...(url.port === "" ? {} : { port: Number(url.port) }),
          path: url.pathname,
          query,
          headers: given,
          ...(body === undefined ? {} : { body }),
        },
        deps.now === undefined ? {} : { signingDate: deps.now() },
      );

      const found = new Headers(signed.headers);
      return Object.fromEntries(
        OWNED.flatMap((name) => {
          const value = found.get(name);
          return value === null ? [] : [[name, value]];
        }),
      );
    },
  };
}
