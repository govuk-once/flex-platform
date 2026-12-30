---
title: Sealing keys
description: How an external system seals a value so it passes through the app unread, and how the edge unseals it for the one domain it was sealed for. The keys, their rotation, and the JWKS endpoint that publishes the public key.
---

An external system seals a value by encrypting it to a public key the platform publishes. The app
sends the sealed value with a request, and can't read it. The edge decrypts it, and sends the value
to the one domain it was sealed for. The platform makes the keys, rotates them, and publishes the
public key at [`/.well-known/jwks.json`](#the-jwks-endpoint), on the Frontdoor's own name.

- [Sealing a value](#sealing-a-value) is what a system that seals follows.
- [Unsealing](#unsealing) is what the edge does with a sealed value, and what a domain receives.

## Sealing a value

A sealed value is a JWE ([RFC 7516](https://www.rfc-editor.org/rfc/rfc7516)) in its compact
serialisation. The edge takes it in one form and refuses every other, so a system that seals a
value follows each step exactly:

1. **Fetch the keys.** `GET https://<the Frontdoor's name>/.well-known/jwks.json`, with a
   `User-Agent` header. See [the JWKS endpoint](#the-jwks-endpoint). A copy may be kept for an
   hour, as the answer's `Cache-Control` says, and no longer.
2. **Choose the key.** The set normally holds one key. If it holds more, use the last, which is
   the newest.
3. **Write the protected header.** It holds exactly four members:

   | Member | Value |
   |---|---|
   | `alg` | `"RSA-OAEP-256"` |
   | `enc` | `"A256GCM"` |
   | `kid` | The chosen key's `kid`, as the set gives it |
   | `domain` | The name of the domain the value is for: the `<domain>` of `/app/<domain>/...` |

   ```json
   {"alg":"RSA-OAEP-256","enc":"A256GCM","kid":"20261106T120000Z","domain":"udp"}
   ```

   `typ` and `cty` may be there too, and the edge ignores them. Any other member refuses the
   value, including `zip` and `crit`. A compact JWE has no header but the protected one.
4. **Encrypt the value.**
   - Make a 256-bit content key and a 96-bit IV at random, for this value alone.
   - Encrypt the content key to the chosen public key with RSA-OAEP, with SHA-256 as both its
     hash and its MGF1 hash.
   - Encrypt the value with AES-256 in GCM, with a 128-bit tag. The additional authenticated data
     is the protected header's base64url text, as RFC 7516 sets out.

   The value is any bytes, at least one of them, and isn't compressed.
5. **Serialise it.** Five parts joined by dots, each base64url with no padding:
   `<protected header>.<encrypted key>.<IV>.<ciphertext>.<tag>`.
6. **Keep it to 4,096 characters.** With an RSA 4096 key, that leaves a value of 2,450 bytes for a
   domain named in three characters, and 2,421 for a name of 32, the longest.
7. **Have the app send it once.** The app sends the sealed value as the `x-flex-sealed` header,
   once, on a request to `/app/<domain>/...` for the domain it was sealed for.

A JWE library does steps 4 and 5, given the header, the key and the two algorithms.

### What sealing doesn't prove

Sealing keeps a value from whoever carries it. It proves nothing else:

- **Not who sealed it.** The key is public, so anyone can seal any value for any domain.
- **Not when.** A sealed value holds no time. It unseals for as long as its key is kept, and can
  be sent any number of times.
- **Not whose it is.** Nothing ties a sealed value to a user. Any caller with a valid token can
  send it.

So a domain validates the value it receives, as it does any input.

## Unsealing

The edge unseals a sealed value and sends it to the domain it was sealed for. No domain is
configured to receive one, and none is treated differently: a value unseals for whichever domain
its header names, on a request for that domain.

1. The [CloudFront Function](/flex-platform/frontdoor/cloudfront-function/#the-checks) keeps
   `x-flex-sealed`, the one `x-flex-` header a caller may send, and checks its form.
2. [Lambda@Edge](/flex-platform/frontdoor/lambda-edge/#unsealing) checks the value, decrypts it,
   and sends it on as `x-flex-unsealed`.

A request with no `x-flex-sealed` header is handled as it always was. The edge reads no sealing key
for it.

### What a domain receives

`x-flex-unsealed` holds the value's bytes as base64url, with no padding.

- A request has the header only if it carried a sealed value and the edge unsealed it.
- Only the edge sets it. Both functions remove a caller's own `x-flex-unsealed`, and the
  [request's signature](/flex-platform/frontdoor/lambda-edge/#signing) covers the header.
- A domain never receives `x-flex-sealed`. Lambda@Edge removes it from every request it forwards.
- [The value is unproven input](#what-sealing-doesnt-prove), which the domain validates.
- The domain SDK reads it on a route that
  [declares a sealed value](/flex-platform/domains/configuration/#sealed-values), and refuses it on
  any other.

### When a value is refused

Lambda@Edge looks at a sealed value once it has verified the token and found the request's route.
It first checks what needs no key: the value's form, its protected header, and that it was sealed
for the request's domain. Only then does it [read the keys](#the-keys-at-the-edge) and decrypt.

Every refusal is the same answer, a 400 with the body
`{"message":"Bad request","type":"client_error"}`. It says nothing of why. The reason is in the
function's log alone:

| `reason` | The sealed value | Refused by |
|---|---|---|
| `repeated` | Was sent more than once | Both functions |
| `too_long` | Is over 4,096 characters | Both functions |
| `malformed` | Isn't five parts with dots between, each base64url as an encoder writes it, with no padding. No part may be empty, so an empty value is refused here, since its ciphertext is empty | Both functions |
| `header` | Has a protected header that isn't a JSON object | Lambda@Edge |
| `header_member` | Has a protected header member other than the four, `typ` and `cty` | Lambda@Edge |
| `algorithm` | Has an `alg` other than `RSA-OAEP-256`, or an `enc` other than `A256GCM` | Lambda@Edge |
| `key_id` | Has a `kid` that isn't a string in a key ID's form | Lambda@Edge |
| `domain` | Has a `domain` other than the domain the request is for | Lambda@Edge |
| `unknown_key` | Names a key the private keys table doesn't hold: one never made, removed or revoked | Lambda@Edge |
| `key_not_started` | Names a key made ahead of its start | Lambda@Edge |
| `undecryptable` | Doesn't decrypt. See [decrypting](#decrypting) | Lambda@Edge |

### Decrypting

Lambda@Edge decrypts with Node's `crypto` alone. The two algorithms are fixed in the code, and
nothing the header says chooses how a value is decrypted. Each length is checked before the part
is used:

| Part | Must be |
|---|---|
| The encrypted key | The length of the RSA key, 512 bytes |
| The IV | 12 bytes |
| The tag | 16 bytes. The cipher is told that length, so it never accepts a shorter tag |
| The content key RSA gives | 32 bytes |

The additional authenticated data is the protected header's text exactly as it was sent. So a
header changed since the value was sealed fails at the tag, even one rewritten as the same JSON.

A wrong length, RSA's refusal of the encrypted key and a tag that doesn't match are all the one
refusal, `undecryptable`. When RSA refuses the encrypted key, decryption goes on with a content key
made at random and fails at the tag, as RFC 7516 recommends.

### The keys at the edge

Lambda@Edge reads the sealing private keys from eu-west-2 for each sealed value, wherever the copy
runs, and keeps no copy of the table:

| What | When |
|---|---|
| Read the [private keys table](#keys) | Once for every sealed value that passes the checks needing no key. The read is consistent, and the whole table in one page |
| Read for a request with no sealed value | Never |
| Decrypt a private key with KMS | Once for each key, for each copy of the function: when this request's read returned the key the value names, the key has started, and the copy doesn't hold it yet |
| Each DynamoDB or KMS call | Has 1.5 seconds, and one try |
| A read or a decrypt fails | That request gets a 500. The next sealed value reads again |

The read decides which keys unseal. A copy keeps each private key it has decrypted, by key ID, but
uses one only when this request's read returned that key. A read that doesn't return a key the
copy holds drops it.

The read fails if the table holds anything other than keys, or needs more than one page. It is the
[signing keys' read](/flex-platform/frontdoor/caller-token/#signing), with the same code. Only
when each reads differs: the edge signs every request, so it keeps its signing keys between reads,
and a sealed value is rare, so it reads for each.

Lambda@Edge unseals while it signs the caller token, not after. So a copy's first sealed request
waits for the slower of the two, not for both.

### Keys that have stopped, and revoked keys

- **A key that has stopped still unseals,** for as long as the table holds it. Rotation removes it
  seven days after it was replaced. So a value sealed just before a switch, or to a copy of the
  key set fetched before it, unseals for those seven days.
- **A revoked key unseals nothing,** from the first sealed value after the revocation. See
  [after revoking a key](#after-revoking-a-key) for how long a sealer may go on sealing to it.

### Logs

Neither function logs a sealed value, an unsealed one, or any text from a protected header:

| Event | Function | Holds |
|---|---|---|
| `viewer_request_sealed_rejected` | CloudFront Function | `reason` |
| `origin_request_sealed_rejected` | Lambda@Edge | `reason`. `sealingKeyId` too, once the value names a key the read returned |
| `origin_request_forwarded` | Lambda@Edge | `unsealed`, whether the request carries an unsealed value. `sealingKeyId`, the key that unsealed it |

[WAF](/flex-platform/frontdoor/overview/#waf) redacts both headers in its logs.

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
| `frontdoor-<environment>-sealing-private-keys` | DynamoDB, frontdoor account, eu-west-2 | An item for each key rotation holds, with the private key as KMS encrypted it. The edge [reads it](#the-keys-at-the-edge) |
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
edge holds a key ahead of its start, it means the caller token's keys. The edge
[reads the sealing keys](#the-keys-at-the-edge) for each sealed value, and holds none ahead.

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
the last three 15-minute periods, and `frontdoor-<environment>-sealing-key-rotation-missed` when
there is no run in three. The function's log group,
`/flex/frontdoor/<environment>/sealing-key-rotation`, says why a run failed. Its events are the
ones [the key rotation page lists](/flex-platform/frontdoor/key-rotation/#when-a-run-fails), with
what to do for each.

### After revoking a key

To revoke a sealing key, invoke `frontdoor-<environment>-sealing-key-rotation` with
`{ "revoke": "<kid>" }`. The key leaves both tables, so nothing sealed to it can be opened again.
The edge refuses it from the first sealed value after the run. If it was the key in use, the run
that follows makes another, which starts at once.

The JWKS function leaves the key out from its next read. The change to the table also has
CloudFront [drop its copies](#when-the-keys-change) of the key set, so CloudFront asks the function
again. But a copy that holds the key can still be used:

| Who holds a copy | For how long | What ends it sooner |
|---|---|---|
| Whoever fetched the set before the revocation | Up to an hour | Nothing the platform does |
| CloudFront, if the [invalidation fails](#when-an-invalidation-fails) | Up to an hour, and whoever fetches it then, an hour more | An invalidation created by hand |

So a sealer may go on sealing to a revoked key for up to an hour after the revocation, from a
copy of the key set it fetched before. If the invalidation fails as well, that is up to two hours.
The edge refuses each of those values with the [400](#when-a-value-is-refused), until the sealer
fetches the keys again.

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
public key, in DER, and the times it is used between. A revoked key's record and `#version` hold
no key, so the function takes none from them, but it holds each to its form.

The whole read fails if the table holds:

- anything else;
- a key of any other type;
- a revoked key's record that holds a key, or holds no time;
- a `#version` that holds no count.

The function reads each item with the code
[rotation writes it with](/flex-platform/frontdoor/key-rotation/#writing-the-tables). So it
publishes nothing from a table that wasn't written as rotation writes it.

The function's role, `frontdoor-<environment>-jwks`, may scan that one table and write to its own
log group, `/flex/frontdoor/<environment>/jwks`. It may do nothing else.

### When it has no key to give

The function answers with a 503 if a read fails, or if the table holds no key in use. The body is
`{"message":"Service unavailable","type":"server_error"}`, with `Cache-Control: no-store`.

The function never answers with an empty set. A caller could keep an empty set for an hour, and
take it to mean there is nothing to seal to.

### Its log

The function logs one line for each request, in the platform's
[telemetry layout](/flex-platform/reference/telemetry/), with a `traceId` for the request,
`lambdaRequestId`, `functionVersion`, and CloudFront's `frontdoorRequestId` at its top, and
`durationMs` in its details:

| Event | Level | Means |
|---|---|---|
| `jwks_served` | Info | The function answered with the key set |
| `jwks_read_failed` | Error | The read failed. `reason` says why |
| `jwks_no_current_key` | Error | The table was read, and holds no key that has started and hasn't stopped |

The `reason` of `jwks_read_failed` is one of:

- AWS's name for the error, such as `AccessDeniedException`;
- if the function itself refused what the table held, one of `item_without_key_id`,
  `item_not_a_key`, `item_not_a_version`, `revoked_item_with_key`, `revoked_item_without_time` and
  `more_than_one_page`;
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

The function logs one line each time it runs, in the platform's
[telemetry layout](/flex-platform/reference/telemetry/), with a `traceId` for the run,
`lambdaRequestId` and `functionVersion` at its top, and `durationMs` and `keyIds`, the keys whose
change invoked it, in its details:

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
