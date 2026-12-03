---
title: Sealing keys
description: The keys an external system encrypts a value to, so the value passes through the app unread, and how key rotation makes and removes them.
---

An external system seals a value by encrypting it to a public key of the platform's. The value
then passes through the app unread. The platform makes those keys and rotates them.

Publishing the public key is planned. So is unsealing, which decrypts a sealed value. Nothing reads
these keys yet, and no role may decrypt with them.

## Keys

A sealing key is an RSA 4096 key pair, made by KMS's `GenerateDataKeyPairWithoutPlaintext`. KMS
returns the public key, and the private key encrypted under a KMS key of the sealing keys' own. No
plaintext private key leaves KMS.

The keys are made and kept as [the caller token's](/flex-platform/frontdoor/caller-token/#keys)
are. They are in eu-west-2. Each has a key ID that names the time the key was made. They are kept
in two tables, whose items have the same shape as the caller token's.

| What | Where | Holds |
|---|---|---|
| `alias/frontdoor-<environment>-sealing` | KMS, frontdoor account, eu-west-2 | The key that wraps the private keys. Retained, with rotation of its own key material on |
| `frontdoor-<environment>-sealing-private-keys` | DynamoDB, frontdoor account, eu-west-2 | An item for each key rotation holds, with the private key as KMS encrypted it. Nothing reads it but key rotation |
| `frontdoor-<environment>-sealing-public-keys` | DynamoDB, frontdoor account, eu-west-2 | An item for each key rotation holds, with the public key as KMS returned it, in DER. In a revoked key's place, for a day, its record. And the item `#version` |

Each private key is encrypted with the encryption context `{ purpose: "flex-sealing", kid }`. The
purpose is the sealing keys' own. So a role given decryption for the caller token's purpose
decrypts none of these keys, and a role given decryption for this purpose decrypts none of the
caller token's.

The KMS key's policy is
[the signing key's](/flex-platform/frontdoor/caller-token/#the-signing-keys-policy), with two
differences:

- the one role that encrypts is key rotation's role,
  `frontdoor-<environment>-sealing-key-rotation`;
- it names no role that decrypts. So it denies `kms:Decrypt` to everyone, whatever a principal's
  own policy allows.

Each table's policy is [a key table's](/flex-platform/frontdoor/caller-token/#the-tables). Neither
table has a reader. Only key rotation's role reads or writes them.

## Rotation

The code that rotates the caller token's keys rotates the sealing keys too.
[Key rotation](/flex-platform/frontdoor/key-rotation/) describes it: the schedule,
[a switch](/flex-platform/frontdoor/key-rotation/#a-switch) from one key to the next,
[the check](/flex-platform/frontdoor/key-rotation/#checking-the-keys) of each key,
[the one transaction](/flex-platform/frontdoor/key-rotation/#writing-the-tables), and
[revoking a key](/flex-platform/frontdoor/key-rotation/#revoking-a-key). Where that page says the
edge holds a key, nothing holds a sealing key yet.

The sealing keys have a function, a schedule, roles, an alarm and a log group of their own, each
named for them. They also have their own timings:

| | The caller token's keys | The sealing keys |
|---|---|---|
| Key pair | Ed25519 | RSA 4096 |
| Encryption context's purpose | `flex-caller-token` | `flex-sealing` |
| A run | Every 15 minutes, with no retry | Every 15 minutes, with no retry |
| The next key starts | Seven days after the current key started | 90 days after the current key started |
| The least notice of a key | An hour ahead | An hour ahead |
| A replaced key leaves both tables | Five minutes after it is replaced | Seven days after it is replaced |
| A revoked key's ID is kept | A day | A day |
| Function, schedule and role | `frontdoor-<environment>-caller-token-key-rotation` | `frontdoor-<environment>-sealing-key-rotation` |
| The schedule's role | `frontdoor-<environment>-caller-token-key-rotation-schedule` | `frontdoor-<environment>-sealing-key-rotation-schedule` |

Rotation keeps a replaced key for seven days because a value sealed to it is opened later. The
value may have been sealed just before the switch.

A run checks every key that hasn't stopped. It doesn't check a key that has stopped, though it
still holds it.

On an environment's first run, the first key starts at once. The second run, 15 minutes later,
schedules the next key, to start 90 days after the first. The schedule starts the first run within
15 minutes of the sealing keys' stack deploying. Until then there is no key.

### When a run fails

The alarm `frontdoor-<environment>-sealing-key-rotation-failed` goes off when runs fail in two of
the last three 15-minute periods. The function's log group,
`/flex/frontdoor/<environment>/sealing-key-rotation`, says why. Its events are the ones
[the key rotation page lists](/flex-platform/frontdoor/key-rotation/#when-a-run-fails), with what
to do for each.

### After revoking a key

To revoke a sealing key, invoke `frontdoor-<environment>-sealing-key-rotation` with
`{ "revoke": "<kid>" }`. The key leaves both tables, so nothing sealed to it can be opened again.
If it was the key in use, the run that follows makes another, which starts at once.

## Stacks

One stack, `frontdoor-<environment>-sealing-keys`, in the frontdoor account in eu-west-2, holds:

- the KMS key and its alias;
- key rotation's tables, function, roles, log group, schedule and alarm.

The stack is protected from deletion, and the key and the tables are retained. No stack depends on
it.
