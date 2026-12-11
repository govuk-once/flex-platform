import { SecretsProvider } from "@aws-lambda-powertools/parameters/secrets";
import type { SecretsGetOptions } from "@aws-lambda-powertools/parameters/secrets/types";
import type { SecretObject, SecretProvider } from "@repo/gateway-core";
import { isRecord } from "@repo/utils/is-record";

import { AWS_REQUEST_HANDLER } from "./aws-request-handler.ts";
import { cacheLoadTimer } from "./cache-timing.ts";
import { GatewayError } from "./errors.ts";

// arn:<partition>:secretsmanager:<region>:<account>:secret:<name>. The secret must be in the
// gateway's own region: the gateway reaches Secrets Manager through its network's endpoint, which
// serves that region only. A secret held elsewhere is replicated to it.
const SECRET_ARN = /^arn:[^:\s]+:secretsmanager:([^:\s]+):[^:\s]*:secret:\S+$/;

// How long Powertools serves a retrieved secret before the next call retrieves it again.
// Concurrent calls on a cold or expired cache may each retrieve; nothing coordinates them, and
// a duplicate read costs a request and nothing else.
const MAX_AGE_SECONDS = 300;

function describeJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

// The deployment contract requires a JSON object. Diagnostics say what shape was found, never
// what it contained.
export function asSecretObject(value: unknown): SecretObject {
  if (value === undefined) {
    throw new GatewayError(
      "INTERNAL",
      "Gateway secret has no value; it must be a JSON object",
    );
  }
  if (!isRecord(value)) {
    throw new GatewayError(
      "INTERNAL",
      `Gateway secret must be a JSON object, not ${describeJsonType(value)}`,
    );
  }
  return value;
}

// The region of the secret the ARN names, which must be the gateway's own. Refused as the gateway
// starts, rather than timing out on the first read.
export function secretRegion(arn: string, gatewayRegion: string): string {
  const region =
    typeof arn === "string" ? SECRET_ARN.exec(arn)?.[1] : undefined;
  if (region === undefined) {
    throw new TypeError("Gateway secret needs a Secrets Manager secret ARN");
  }
  if (region !== gatewayRegion) {
    throw new TypeError(
      `Gateway secret needs to be in the gateway's region, ${gatewayRegion}, not ${region}; replicate it there`,
    );
  }
  return region;
}

// Powertools fetches from the store only when its cache can't answer, through `_get`, the method
// a provider built on its base implements. Each fetch is timed there.
class TimedSecretsProvider extends SecretsProvider {
  readonly #timeFetch = cacheLoadTimer("secret");

  protected override _get(
    name: string,
    options?: NonNullable<SecretsGetOptions>,
  ): Promise<string | Uint8Array | undefined> {
    return this.#timeFetch(() => super._get(name, options));
  }
}

// One Powertools SecretsProvider per gateway, reading the secret the ARN names with the
// workload's AWS identity, in the gateway's region. Powertools keeps the cache; this wrapper adds
// the deployment contract and controlled diagnostics. Nothing here knows what the secret
// contains: validating its fields is the driver's job, on every read.
export function createSecretProvider(
  arn: string,
  gatewayRegion: string,
): SecretProvider {
  const region = secretRegion(arn, gatewayRegion);
  const secrets = new TimedSecretsProvider({
    clientConfig: {
      region,
      requestHandler: AWS_REQUEST_HANDLER,
    },
  });
  return {
    async get(options) {
      let value: unknown;
      try {
        value = await secrets.get(arn, {
          maxAge: MAX_AGE_SECONDS,
          transform: "json",
          ...(options?.fresh === true ? { forceFetch: true } : {}),
        });
      } catch {
        // The SDK's or the transform's error can carry the request, the response or the text
        // that failed to parse; nothing of it is kept.
        throw new GatewayError("INTERNAL", "Failed to retrieve gateway secret");
      }
      return asSecretObject(value);
    },
  };
}
