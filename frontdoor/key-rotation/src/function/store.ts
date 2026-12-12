// Rotation's state, in a kind's two tables. `@repo/key-tables` holds what each item is, written
// and read.
//
// Every change is one transaction across both tables, and writes the version item only if it is
// still at the version the change was worked out from. DynamoDB allows one action on an item in a
// transaction, so the condition is on that write rather than a check beside it. A writer whose view
// is stale writes nothing.

import { randomUUID } from "node:crypto";

import {
  type DynamoDBClient,
  ScanCommand,
  TransactionCanceledException,
  type TransactWriteItem,
  TransactWriteItemsCommand,
} from "@aws-sdk/client-dynamodb";
import { type KeyTableItem, keyTableKey } from "@repo/key-tables/item";
import { KeysRefused } from "@repo/key-tables/keys-refused";
import {
  privateKeyItem,
  readPrivateKeys,
} from "@repo/key-tables/private-keys-table";
import {
  publicKeyItem,
  readPublicKeys,
  revokedKeyItem,
  versionItem,
  versionUnchanged,
} from "@repo/key-tables/public-keys-table";

import type { RotationPorts } from "./rotation.ts";
import type { HeldKey, KeyState } from "./state.ts";

// As a write takes it, where a read gives it read-only.
type Item = Record<string, KeyTableItem[string]>;

export interface KeyTables {
  readonly privateKeys: string;
  readonly publicKeys: string;
}

class NotAKeyState extends Error {
  constructor(table: string, options?: ErrorOptions) {
    super(`The table ${table} doesn't hold a key state`, options);
  }
}

// Each page of a consistent scan, in order: a page starts where the one before it ended.
async function* pages(
  dynamodb: Pick<DynamoDBClient, "send">,
  table: string,
  start?: Item,
): AsyncGenerator<Item[]> {
  const page = await dynamodb.send(
    new ScanCommand({
      TableName: table,
      ConsistentRead: true,
      ...(start !== undefined && { ExclusiveStartKey: start }),
    }),
  );
  yield page.Items ?? [];
  if (page.LastEvaluatedKey !== undefined) {
    yield* pages(dynamodb, table, page.LastEvaluatedKey);
  }
}

// Every page, where a reader of the keys takes one and refuses a second: rotation's own count of
// what it holds must be whole, whatever the table has come to hold.
async function scan(
  dynamodb: Pick<DynamoDBClient, "send">,
  table: string,
): Promise<Item[]> {
  const items: Item[] = [];
  for await (const page of pages(dynamodb, table)) items.push(...page);
  return items;
}

// What a table holds, as every reader of it reads it. A table that wasn't written as rotation
// writes it stops the run, named.
function held<T>(table: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof KeysRefused) {
      throw new NotAKeyState(table, { cause: error });
    }
    throw error;
  }
}

/**
 * Reads the two tables into one state. Anything it can't read, or a key one table holds and the
 * other doesn't, or holds with other times, stops the run, changing nothing.
 */
export function stateOf(
  tables: KeyTables,
  privateItems: readonly KeyTableItem[],
  publicItems: readonly KeyTableItem[],
): KeyState {
  const privateKeys = new Map(
    held(tables.privateKeys, () => readPrivateKeys(privateItems)).map((key) => [
      key.keyId,
      key,
    ]),
  );
  const { version, keys, revoked } = held(tables.publicKeys, () =>
    readPublicKeys(publicItems),
  );

  const heldKeys: HeldKey[] = keys.map((key) => {
    const privateKey = privateKeys.get(key.keyId);
    if (
      privateKey?.activeFrom !== key.activeFrom ||
      privateKey.activeUntil !== key.activeUntil
    ) {
      throw new NotAKeyState(tables.privateKeys);
    }
    return { ...key, privateKey: privateKey.privateKey };
  });
  // A private key with no public key, such as a revoked key's.
  if (heldKeys.length !== privateKeys.size) {
    throw new NotAKeyState(tables.privateKeys);
  }
  // Without a version, the tables have never changed, so they hold nothing.
  if (version === 0 && (heldKeys.length > 0 || revoked.length > 0)) {
    throw new NotAKeyState(tables.publicKeys);
  }
  return { version, keys: heldKeys, revoked };
}

/** Reads and changes a kind's tables. */
export function tablePorts(
  dynamodb: Pick<DynamoDBClient, "send">,
  tables: KeyTables,
): Pick<RotationPorts, "read" | "commit"> {
  const put = (TableName: string, item: KeyTableItem): TransactWriteItem => ({
    Put: { TableName, Item: { ...item } },
  });
  const remove = (TableName: string, keyId: string): TransactWriteItem => ({
    Delete: { TableName, Key: { ...keyTableKey(keyId) } },
  });

  return {
    // The public keys first, since they hold the version: a change after it is read makes the
    // commit fail, whichever table it was read from.
    async read() {
      const publicItems = await scan(dynamodb, tables.publicKeys);
      const privateItems = await scan(dynamodb, tables.privateKeys);
      return stateOf(tables, privateItems, publicItems);
    },

    async commit(version, changes) {
      const items: TransactWriteItem[] = [
        ...changes.put.flatMap((key) => [
          put(tables.privateKeys, privateKeyItem(key)),
          put(tables.publicKeys, publicKeyItem(key)),
        ]),
        ...changes.remove.flatMap((keyId) => [
          remove(tables.privateKeys, keyId),
          remove(tables.publicKeys, keyId),
        ]),
        // A revoked key's record takes its item's place in the public keys.
        ...changes.revoke.flatMap((revoked) => [
          remove(tables.privateKeys, revoked.keyId),
          put(tables.publicKeys, revokedKeyItem(revoked)),
        ]),
        ...changes.forget.map((keyId) => remove(tables.publicKeys, keyId)),
        {
          Put: {
            TableName: tables.publicKeys,
            Item: { ...versionItem(version + 1) },
            ...versionUnchanged(version),
          },
        },
      ];
      try {
        await dynamodb.send(
          new TransactWriteItemsCommand({
            TransactItems: items,
            // So the SDK's retry of a transaction that went through is answered as the first was,
            // rather than refused for the version it wrote.
            ClientRequestToken: randomUUID(),
          }),
        );
      } catch (error) {
        const reasons =
          error instanceof TransactionCanceledException
            ? (error.CancellationReasons ?? [])
            : [];
        if (reasons.at(-1)?.Code === "ConditionalCheckFailed") {
          throw new Error(
            "The key tables changed since this run read them, so it wrote nothing",
            { cause: error },
          );
        }
        throw error;
      }
    },
  };
}
