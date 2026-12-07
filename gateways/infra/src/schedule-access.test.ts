import { Stack } from "aws-cdk-lib";
import { describe, expect, it } from "vitest";

import { ACCOUNT } from "../test/helpers.ts";
import { scheduleAccess } from "./schedule-access.ts";

const OWN = `arn:aws:secretsmanager:eu-west-2:${ACCOUNT}:secret:gateway-sandbox-dvla-??????`;
const UPSTREAM =
  "arn:aws:secretsmanager:eu-west-2:200000000001:secret:dvla/consumer-AbCdEf";
const ENDPOINT = "vpce-0secretsmanager";

// Each statement as IAM would read it.
function resolved(access: Parameters<typeof scheduleAccess>[0]) {
  const stack = new Stack();
  const { statements, acknowledgements } = scheduleAccess(access);
  return {
    statements: statements.map((statement): unknown =>
      stack.resolve(statement.toStatementJson()),
    ),
    acknowledgements,
  };
}

const DENY_OUTSIDE_ENDPOINT = {
  Effect: "Deny",
  Action: ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"],
  Resource: "*",
  Condition: { StringNotEquals: { "aws:SourceVpce": ENDPOINT } },
};

describe("scheduleAccess", () => {
  it("grants nothing where the entry grants nothing", () => {
    expect(
      resolved({
        access: "none",
        secretArn: OWN,
        upstreamSecret: false,
        endpointId: ENDPOINT,
      }),
    ).toEqual({ statements: [], acknowledgements: [] });
  });

  it("lets a read schedule read its gateway's secret, through the endpoint alone", () => {
    expect(
      resolved({
        access: "read",
        secretArn: OWN,
        upstreamSecret: false,
        endpointId: ENDPOINT,
      }).statements,
    ).toEqual([
      {
        Effect: "Allow",
        Action: "secretsmanager:GetSecretValue",
        Resource: OWN,
      },
      DENY_OUTSIDE_ENDPOINT,
    ]);
  });

  it("lets a read-write schedule write it too, through the endpoint alone", () => {
    expect(
      resolved({
        access: "read-write",
        secretArn: OWN,
        upstreamSecret: false,
        endpointId: ENDPOINT,
      }).statements,
    ).toEqual([
      {
        Effect: "Allow",
        Action: [
          "secretsmanager:GetSecretValue",
          "secretsmanager:PutSecretValue",
        ],
        Resource: OWN,
      },
      DENY_OUTSIDE_ENDPOINT,
    ]);
  });

  it("lets a read schedule decrypt an upstream's secret, as its gateway may", () => {
    const { statements, acknowledgements } = resolved({
      access: "read",
      secretArn: UPSTREAM,
      upstreamSecret: true,
      endpointId: ENDPOINT,
    });
    expect(statements).toContainEqual({
      Effect: "Allow",
      Action: "kms:Decrypt",
      Resource: "arn:aws:kms:eu-west-2:200000000001:key/*",
      Condition: {
        StringEquals: {
          "kms:ViaService": "secretsmanager.eu-west-2.amazonaws.com",
          "kms:EncryptionContext:SecretARN": UPSTREAM,
        },
      },
    });
    expect(acknowledgements).toHaveLength(1);
  });

  it("refuses to let a schedule write an upstream's secret", () => {
    expect(() =>
      scheduleAccess({
        access: "read-write",
        secretArn: UPSTREAM,
        upstreamSecret: true,
        endpointId: ENDPOINT,
      }),
    ).toThrow(
      "A schedule may write only a secret its gateway's stack creates.",
    );
  });
});
