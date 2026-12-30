// Test users a domain's pipeline asks for, to run its tests against an environment as. Each is new,
// made in the stage's test user pool with a password nobody is told, and signed in at once. Only
// its access token leaves the function. Nothing removes a test user.

import { randomBytes } from "node:crypto";

import {
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  InitiateAuthCommand,
} from "@aws-sdk/client-cognito-identity-provider";

import { awsClient } from "./aws-client.ts";
import type { CiConfig, CiTesting } from "./types.ts";

/** The most test users one request may ask for. */
export const MAX_TEST_USERS = 5;

/** Where an environment trusts test users, or `undefined` where it doesn't. */
export type TestingLookup = (environment: string) => CiTesting | undefined;

export function createTestingLookup(
  config: Pick<CiConfig, "environments">,
): TestingLookup {
  const testing = new Map(
    config.environments.flatMap(({ name, testing }) =>
      testing === null ? [] : [[name, testing] as const],
    ),
  );
  return (environment) => testing.get(environment);
}

/** Makes `count` new test users for the domain, and answers an access token for each. */
export type CreateTestUsers = (
  testing: CiTesting,
  domain: string,
  count: number,
) => Promise<string[]>;

// Its name says which domain asked for it. The rest is random, so no two runs share a user.
const username = (domain: string) =>
  `ci-${domain}-${randomBytes(12).toString("hex")}`;

// 384 random bits, then one of each kind of character the pool's policy requires. Used once, to
// sign in, and never stored or returned.
const password = () => `${randomBytes(48).toString("base64url")}aA1!`;

export function createTestUserMaker({
  region,
  client = new CognitoIdentityProviderClient(awsClient(region)),
}: {
  readonly region: string;
  readonly client?: CognitoIdentityProviderClient;
}): CreateTestUsers {
  const make = async (testing: CiTesting, domain: string): Promise<string> => {
    const Username = username(domain);
    const Password = password();

    // No invitation: a test user has no address to send one to.
    await client.send(
      new AdminCreateUserCommand({
        UserPoolId: testing.userPoolId,
        Username,
        MessageAction: "SUPPRESS",
      }),
    );
    // Permanent, so signing in gives a token rather than asking for a new password.
    await client.send(
      new AdminSetUserPasswordCommand({
        UserPoolId: testing.userPoolId,
        Username,
        Password,
        Permanent: true,
      }),
    );
    const signedIn = await client.send(
      new InitiateAuthCommand({
        AuthFlow: "USER_PASSWORD_AUTH",
        ClientId: testing.clientId,
        AuthParameters: { USERNAME: Username, PASSWORD: Password },
      }),
    );
    const token = signedIn.AuthenticationResult?.AccessToken;
    if (token === undefined) {
      throw new Error("Cognito signed a test user in without a token");
    }
    return token;
  };

  return (testing, domain, count) =>
    Promise.all(Array.from({ length: count }, () => make(testing, domain)));
}
