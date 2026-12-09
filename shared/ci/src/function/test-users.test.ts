import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { describe, expect, it } from "vitest";

import { answering, CONFIG, TESTING } from "../../test/helpers.ts";
import { createTestingLookup, createTestUserMaker } from "./test-users.ts";

function maker(answer: () => object = () => ({})) {
  const client = new CognitoIdentityProviderClient({ region: "eu-west-2" });
  let signedIn = 0;
  const sent = answering(client, () => {
    const answered = answer();
    if (sent.at(-1)?.command !== "InitiateAuthCommand") return answered;
    signedIn += 1;
    return {
      AuthenticationResult: { AccessToken: `SYNTHETIC_TOKEN_${signedIn}` },
      ...answered,
    };
  });
  return {
    createTestUsers: createTestUserMaker({ region: "eu-west-2", client }),
    sent,
  };
}

interface Asked {
  readonly UserPoolId?: string;
  readonly Username?: string;
  readonly Password?: string;
  readonly AuthParameters?: { USERNAME: string; PASSWORD: string };
}

describe("createTestUserMaker", () => {
  it("makes each user with a permanent password, and answers the token it signs in with", async () => {
    const { createTestUsers, sent } = maker();

    const tokens = await createTestUsers(TESTING, "example", 2);

    expect(tokens).toEqual(["SYNTHETIC_TOKEN_1", "SYNTHETIC_TOKEN_2"]);
    const commands = sent.map(({ command }) => command);
    expect(commands.filter((c) => c === "AdminCreateUserCommand")).toHaveLength(
      2,
    );
    expect(commands.filter((c) => c === "InitiateAuthCommand")).toHaveLength(2);

    const created = sent.filter(
      ({ command }) => command === "AdminCreateUserCommand",
    );
    const usernames = created.map(({ input }) => (input as Asked).Username);
    expect(created.map(({ input }) => input)).toEqual(
      usernames.map((Username) => ({
        UserPoolId: TESTING.userPoolId,
        Username,
        MessageAction: "SUPPRESS",
      })),
    );
    for (const name of usernames) {
      expect(name).toMatch(/^ci-example-[0-9a-f]{24}$/);
    }
    expect(new Set(usernames).size).toBe(2);
  });

  it("signs each user in with the password it set, through the pool's client", async () => {
    const { createTestUsers, sent } = maker();

    await createTestUsers(TESTING, "example", 1);

    const [created, set, signedIn] = sent.map(({ input }) => input as Asked);
    expect(set).toEqual({
      UserPoolId: TESTING.userPoolId,
      Username: created?.Username,
      Password: expect.stringMatching(/^[\w-]{64}aA1!$/) as unknown,
      Permanent: true,
    });
    expect(signedIn).toEqual({
      AuthFlow: "USER_PASSWORD_AUTH",
      ClientId: TESTING.clientId,
      AuthParameters: { USERNAME: created?.Username, PASSWORD: set?.Password },
    });
  });

  it("gives every user a password of its own", async () => {
    const { createTestUsers, sent } = maker();

    await createTestUsers(TESTING, "example", 3);

    const passwords = sent
      .filter(({ command }) => command === "AdminSetUserPasswordCommand")
      .map(({ input }) => (input as Asked).Password);
    expect(new Set(passwords).size).toBe(3);
  });

  it("fails when Cognito signs a user in without a token", async () => {
    const { createTestUsers } = maker(() => ({ AuthenticationResult: {} }));

    await expect(createTestUsers(TESTING, "example", 1)).rejects.toThrow(
      "without a token",
    );
  });
});

describe("createTestingLookup", () => {
  it("finds an environment's testing, and nothing for one that trusts no test users", () => {
    const testing = createTestingLookup(CONFIG);

    expect(testing("development")).toEqual(TESTING);
    expect(testing("staging")).toBeUndefined();
    expect(testing("elsewhere")).toBeUndefined();
  });
});
