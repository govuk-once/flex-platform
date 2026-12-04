import { randomUUID } from "node:crypto";

import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import type {
  SecretChanges,
  SecretObject,
  SecretReader,
  SecretWriter,
} from "@repo/gateway-core";
import { isRecord } from "@repo/utils/is-record";

import { AWS_REQUEST_HANDLER } from "./aws-request-handler.ts";
import { GatewayError } from "./errors.ts";
import { asSecretObject } from "./secret-provider.ts";

export type SecretsClient = Pick<SecretsManagerClient, "send">;

// The client a schedule reads and writes the gateway's secret with. The SDK retries a call that
// fails, as it does for every AWS client a gateway builds. A write is safe to retry: it carries
// one ClientRequestToken, made once per update, so Secrets Manager takes a retry as the same
// write rather than a second version. A write lost after the upstream changed a credential is
// the costliest failure a schedule has.
export function createSecretsClient(region: string): SecretsManagerClient {
  return new SecretsManagerClient({
    region,
    requestHandler: AWS_REQUEST_HANDLER,
  });
}

// What a schedule reads, from the store every time, since a run is rare and a cache would only
// hide a write made since. The whole secret, as a JSON object, with no field checked: the
// script decides what it needs.
export function createSecretReader(
  arn: string,
  client: SecretsClient,
): SecretReader {
  return {
    async read(): Promise<SecretObject> {
      let text: string | undefined;
      try {
        const output = await client.send(
          new GetSecretValueCommand({ SecretId: arn }),
        );
        text = output.SecretString;
      } catch {
        // The SDK's error can carry the request or the response; nothing of it is kept.
        throw new GatewayError("INTERNAL", "Failed to read the gateway secret");
      }
      let value: unknown;
      try {
        value = text === undefined ? undefined : JSON.parse(text);
      } catch {
        // The parser's message quotes the text it failed on.
        throw new GatewayError("INTERNAL", "Gateway secret is not JSON");
      }
      return asSecretObject(value);
    },
  };
}

// The secret as it is, with the changes made: a field given as `undefined` is removed, and one
// not given is kept. Built from entries, so a field named `__proto__` is a field like any other.
function changed(current: SecretObject, changes: SecretChanges): string {
  const fields = new Map(Object.entries(current));
  for (const [name, value] of Object.entries(changes)) {
    if (value === undefined) fields.delete(name);
    else fields.set(name, value);
  }
  try {
    return JSON.stringify(Object.fromEntries(fields));
  } catch {
    throw new GatewayError(
      "INTERNAL",
      "Secret changes must be values JSON can hold",
    );
  }
}

// What a schedule with `"read-write"` access is given. An update reads the secret, changes the
// fields it is given and writes the whole secret back as one new version. Nothing holds the
// secret between the read and the write, so two updates at once may each lose the other's
// change. Nothing checks what is written, either: the script decides that too.
export function createSecretWriter(
  arn: string,
  client: SecretsClient,
): SecretWriter {
  const reader = createSecretReader(arn, client);
  return {
    read: () => reader.read(),
    async update(changes: SecretChanges): Promise<void> {
      // The script is JavaScript once bundled, so its argument is checked as well as typed.
      if (!isRecord(changes)) {
        throw new GatewayError(
          "INTERNAL",
          "A secret update takes an object of the fields to change",
        );
      }
      const secretString = changed(await reader.read(), changes);
      const token = randomUUID();
      try {
        await client.send(
          new PutSecretValueCommand({
            SecretId: arn,
            SecretString: secretString,
            ClientRequestToken: token,
          }),
        );
      } catch {
        throw new GatewayError(
          "INTERNAL",
          "Failed to write the gateway secret",
        );
      }
    },
  };
}
