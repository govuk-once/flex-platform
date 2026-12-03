---
title: Sealing keys
description: The keys an external system encrypts a value to, so the value passes through the app unread. How key rotation makes and removes them, the JWKS endpoint that publishes the public key, and how CloudFront's copy is dropped when the keys change.
---

An external system seals a value by encrypting it to a public key the platform publishes. The
value then passes through the app unread. The platform makes those keys, rotates them, and
publishes the public key at [`/.well-known/jwks.json`](#the-jwks-endpoint), on the Frontdoor's own
name.

Unsealing, which decrypts a sealed value at the edge, is planned. The edge's role is the one role
that may read the private keys and decrypt them.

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
| `frontdoor-<environment>-sealing-private-keys` | DynamoDB, frontdoor account, eu-west-2 | An item for each key rotation holds, with the private key as KMS encrypted it. The edge's role alone may read it |
| `frontdoor-<environment>-sealing-public-keys` | DynamoDB, frontdoor account, eu-west-2 | An item for each key rotation holds, with the public key as KMS returned it, in DER. In a revoked key's place, for a day, its record. And the item `#version`. The [JWKS function](#the-function) reads it |

Each private key is encrypted with the encryption context `{ purpose: "flex-sealing", kid }`. The
purpose is the sealing keys' own. So a grant to decrypt for the caller token's purpose decrypts
none of these keys, and a grant for this purpose decrypts none of the caller token's. The edge's
role has one grant for each, under each kind's own KMS key.

The KMS key's policy is
[the signing key's](/flex-platform/frontdoor/caller-token/#the-signing-keys-policy):

- the one role that decrypts is the edge's role, `frontdoor-<environment>-edge`;
- the one role that encrypts is key rotation's role,
  `frontdoor-<environment>-sealing-key-rotation`.

Each table's policy is [a key table's](/flex-platform/frontdoor/caller-token/#the-tables), and
names its one reader exactly:

- The private keys' reader is the edge's role, `frontdoor-<environment>-edge`.
- The public keys' reader is the JWKS function's role, `frontdoor-<environment>-jwks`.

The public keys table has a stream. It carries the key ID of each item that changes, and nothing
else of the item. It invokes the [JWKS invalidation function](#when-the-keys-change).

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
value may have been sealed just before the switch. Or it may have been sealed after the switch, to
a copy of the key set that [a cache still held](#behind-cloudfront).

A run checks every key that hasn't stopped. It doesn't check a key that has stopped, though it
still holds it.

On an environment's first run, the first key starts at once. The second run, 15 minutes later,
schedules the next key, to start 90 days after the first. The schedule starts the first run within
15 minutes of the sealing keys' stack deploying. Until then there is no key, and the endpoint
answers with a [503](#when-it-has-no-key-to-give).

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

The JWKS function leaves the key out from its next read. The change to the table also has
CloudFront [drop its copies](#when-the-keys-change) of the key set, so CloudFront asks the function
again. But a copy that holds the key can still be used:

| Who holds a copy | For how long | What ends it sooner |
|---|---|---|
| Whoever fetched the set before the revocation | Up to an hour | Nothing the platform does |
| CloudFront, if the [invalidation fails](#when-an-invalidation-fails) | Up to an hour, and whoever fetches it then, an hour more | An invalidation created by hand |

So a value can be sealed to a revoked key for up to an hour after the revocation.

## The JWKS endpoint

`GET https://<the Frontdoor's name>/.well-known/jwks.json` answers with the sealing keys in use,
as a JWK set:

```json
{
  "keys": [
    {
      "kty": "RSA",
      "n": "…",
      "e": "AQAB",
      "kid": "20261106T120000Z",
      "use": "enc",
      "alg": "RSA-OAEP-256"
    }
  ]
}
```

The set holds each key that has started and hasn't stopped, in order of key ID. That is normally
one key.

- A key made ahead of its start isn't published until it starts.
- A key that has stopped isn't published, though rotation holds it for seven days more.
- `kid` is rotation's key ID. Whoever seals a value passes it on with the value.

A good answer is `application/json`, with `Cache-Control: public, max-age=3600`. The endpoint needs
no token, because the keys are public.

### The function

The JWKS function, `frontdoor-<environment>-jwks`, is a Lambda function in eu-west-2, beside the
table it reads. Its code is in `frontdoor/jwks`. It answers every request the same way, and reads
nothing of the request.

| What | How much |
|---|---|
| Reads of the public keys table | One for each request, consistent, in one page |
| Tries for a read | Two, of at most three seconds each |
| Requests served at once | Ten. Lambda answers one more with a 429 |

Each read scans the whole table in one page. Rotation never keeps enough keys to need a second
page, so a table that does is treated as wrong and the read fails. Each key's item gives an RSA
public key, in DER, and the times it is used between. The function passes over a revoked key's
record and `#version`, which hold no key.

The whole read fails if the table holds:

- anything else;
- a key of any other type;
- a revoked key's record that holds a key.

So the function publishes nothing from a table that wasn't written as rotation writes it.

The function's role, `frontdoor-<environment>-jwks`, may scan that one table and write to its own
log group, `/flex/frontdoor/<environment>/jwks`. It may do nothing else.

### When it has no key to give

The function answers with a 503 if a read fails, or if the table holds no key in use. The body is
`{"message":"Service unavailable","type":"server_error"}`, with `Cache-Control: no-store`.

The function never answers with an empty set. A caller could keep an empty set for an hour, and
take it to mean there is nothing to seal to.

The function logs each 503 as an error, and logs nothing for a good answer:

| Event | Means |
|---|---|
| `jwks_read_failed` | The read failed. `reason` says why |
| `jwks_no_current_key` | The table was read, and holds no key that has started and hasn't stopped |

The `reason` of `jwks_read_failed` is one of:

- AWS's name for the error, such as `AccessDeniedException`;
- if the function itself refused what the table held, one of `item_without_key_id`,
  `item_not_a_key`, `revoked_item_with_key` and `more_than_one_page`;
- `unnamed_error`, for an error with no name of that kind.

If the error isn't the function's own refusal, the line also holds the error's source locations.
No line holds a key, an item or an error's message.

### Behind CloudFront

The function is [a function behind CloudFront](/flex-platform/infrastructure/building-blocks/#a-function-behind-cloudfront).
Only CloudFront may call its URL. The distribution reads the URL's host from
`/flex/cross-region/frontdoor/jwks-origin-host`, which the sealing keys' stack writes in us-east-1.

[The distribution](/flex-platform/frontdoor/overview/#the-distribution) has a behaviour for this
one path, `/.well-known/jwks.json`. Nothing else matches it:

- **`GET` and `HEAD`, over HTTPS only.** CloudFront answers any other method with its own 403.
- **Neither of the edge's functions runs.** The keys need no token, so CloudFront asks neither the
  CloudFront Function nor Lambda@Edge. The request gets no `x-correlation-id`.
- **CloudFront caches the answer for an hour, by the path alone.** No header, cookie or query
  string is in the cache key, and none reaches the function. So every caller is served the one
  copy, whatever they send. The function's `max-age` says how long to keep it, and the cache policy
  keeps nothing longer than an hour. A [change to the keys](#when-the-keys-change) removes the copy
  sooner.
- **The security headers are set, as on [every response](/flex-platform/frontdoor/overview/#response-headers),**
  except `Cache-Control`, which is the function's own. `x-amzn-trace-id` is removed.

[WAF](/flex-platform/frontdoor/overview/#waf) evaluates the request as it does any other:

- The per-token limit doesn't count a request with no `Authorization` header.
- The per-address limit counts it.
- AWS's common rules block a request with no `User-Agent` header. So whatever fetches the key set
  must send one.

CloudFront treats an error differently from a good answer:

| What | When |
|---|---|
| CloudFront keeps a 503 from the function | For 10 seconds, its default for an error, whatever the function's `Cache-Control` says |
| Who is served that 503 | Every caller at that edge location, until CloudFront asks again |
| The function fails when CloudFront holds an expired copy of the key set | CloudFront serves that copy, and asks again 10 seconds later |

An [invalidation](#when-the-keys-change) removes the copy.

### When the keys change

CloudFront keeps the key set for an hour. So when the public keys table changes, the JWKS
invalidation function, `frontdoor-<environment>-jwks-invalidation`, has CloudFront drop its
copies. Its code is in `frontdoor/jwks-invalidation`.

- **The table's stream invokes the function for every change.** That is a key made, replaced,
  removed or revoked. The function reads nothing of the change.
- **The function creates one invalidation,** of `/.well-known/jwks.json` alone, on the
  environment's distribution.
- **CloudFront then asks the JWKS function again,** on the next request for the key set.

Only some changes alter the key set. A key made ahead of its start isn't published yet, and a key
removed had already stopped. The function invalidates for those too. CloudFront asks again and gets
the same set, and no rule says which changes matter.

The distribution is in `frontdoor-<environment>`, which deploys after the sealing keys' stack. So
that stack gives the function what it needs:

| What | How |
|---|---|
| Which distribution | `frontdoor-<environment>` writes the distribution's ID to `/flex/cross-region/frontdoor/distribution-id` in eu-west-2. The function reads it each time it runs |
| Leave to invalidate | `frontdoor-<environment>` attaches a policy to the function's role, which allows `cloudfront:CreateInvalidation` on that one distribution. It writes the ID only once the policy is attached |

Until `frontdoor-<environment>` first deploys, the parameter isn't there. The function then does
nothing, and doesn't fail: no distribution holds a copy.

The function's role, `frontdoor-<environment>-jwks-invalidation`, may:

- read the stream;
- read that one parameter;
- create invalidations on the distribution. IAM holds an invalidation to a distribution, not to a
  path, so the function names the path;
- write to its own log group, `/flex/frontdoor/<environment>/jwks-invalidation`.

The function logs one line each time it runs:

| Event | Level | Means |
|---|---|---|
| `jwks_invalidated` | Info | CloudFront took the invalidation. `invalidation` is its ID |
| `jwks_invalidation_skipped` | Info | There is no distribution yet. `reason` is `no_distribution` |
| `jwks_invalidation_failed` | Error | Reading the parameter or creating the invalidation failed. `reason` is AWS's name for the error, such as `AccessDenied`, or `unnamed_error` |

A `jwks_invalidation_failed` line also holds the error's source locations. No line holds an
error's message.

### When an invalidation fails

Lambda gives the function the same change again until it succeeds, for up to an hour. By then
every copy CloudFront held when the keys changed has expired. Later changes wait behind a failing
one, and one success invalidates for them all.

The alarm `frontdoor-<environment>-jwks-invalidation-failed` goes off when the function fails in
two of the last three five-minute periods. The function's log group says why.

To drop the copies by hand, create an invalidation of `/.well-known/jwks.json` on the
environment's distribution.

## Stacks

One stack, `frontdoor-<environment>-sealing-keys`, in the frontdoor account in eu-west-2, holds:

- the KMS key and its alias;
- key rotation's tables, function, roles, log group, schedule and alarm;
- the JWKS function, its URL, role and log group;
- the writer of the URL's host to us-east-1;
- the JWKS invalidation function, its role, log group and alarm, and the mapping from the public
  keys table's stream to it.

The stack is protected from deletion, and the key and the tables are retained.

`frontdoor-<environment>` reads that host, so it depends on this stack and deploys after it. It
holds the policy that lets the JWKS invalidation function invalidate, and the writer of the
distribution's ID to eu-west-2.
