/**
 * Why a read of a keys table was refused: the table was not written as key rotation writes it.
 * Each is fixed, and says nothing of an item, so a log may hold it.
 */
export type KeysRefusal =
  | "item_without_key_id"
  | "item_not_a_key"
  | "item_not_a_version"
  | "revoked_item_with_key"
  | "revoked_item_without_time"
  | "more_than_one_page";

/** A keys table that was refused whole: nothing in it is used. */
export class KeysRefused extends Error {
  constructor(readonly reason: KeysRefusal) {
    super(`The keys table was refused: ${reason}`);
  }
}
