# Sync format, version 1

This is the on-storage format Cursus writes to every destination (S3-compatible bucket, Google Drive,
Dropbox, OneDrive, CloudKit, a local or iCloud Drive folder, a backup archive). It is described from the code in
`src/core/log/codec.ts`, `src/core/log/blobs.ts`, `src/core/sync/**` and `src/core/crypto/**`.

**Stability rule.** Version 1 never changes. Any change to a byte layout, key name, header field or
envelope below requires a new format version (a new `fmt/vN` marker, a new version byte) and new frozen
fixtures next to `tests/fixtures/v1`. The v1 fixtures (`segment.bin`, `checkpoint.bin`) are never
rewritten; if the codec stops decoding them, the codec is wrong.

**Envelope version 2.** Segments and checkpoints are now written with version byte `0x02` (see
[Envelope versions](#envelope-versions)); everything else in this document, keys, markers (`fmt/v1`), headers,
files, sealing and key envelopes included, is unchanged. Version-1 objects are still read, never rewritten.
Its frozen fixtures are in `tests/fixtures/v2`.

Nearby-device pairing (`src/core/sync/p2p`) stores nothing and is not part of this format; its protocol is
described in [docs/pairing-protocol.md](pairing-protocol.md).

**Key envelope version 2.** Key files (`keys/*.json`) may also be of version 2, which derives the passphrase key with
Argon2id instead of PBKDF2 (see [Key envelope](#key-envelope-keyssha256json)). Data keys, sealed objects and every
other key are unchanged; version-1 key files are still read and are never rewritten. A sealed destination written
by the version-1 key file build is frozen in `tests/fixtures/sealed-v1`.

## Invariant

No remote object is ever rewritten or deleted. The state of a library is the commutative, idempotent
merge of every object present. There are two exceptions:

- `mirror/**`, the human-readable export, which is derived and rewritable;
- removing an old plaintext root after it was sealed, only on an explicit user action and only once a
  complete, verified sealed copy exists.

## Keys

Keys are relative to the destination root (bucket prefix, Drive root folder, Dropbox or OneDrive app subfolder,
CloudKit record field `key`, folder of a GitHub repository). Parsing is strict: a name that does not match one of
these patterns exactly (for example `x 2.seg` left by a sync client, uppercase hex, extra directories) is ignored.

On a GitHub repository each object is stored as the standard base64 text (RFC 4648, with padding) of its bytes, at
its key under the folder: the Git API that writes many files in one commit only takes text. Readers decode it
before anything else; the bytes, and every rule below, are the same as on any other destination.

| Key | Pattern | Content |
|---|---|---|
| `fmt/v1` | literal | the 9 bytes `cursus/1\n` (UTF-8, newline included) |
| `ws/<workspaceId>` | `workspaceId` = `[A-Za-z0-9_-]{1,64}` | workspace marker, empty body |
| `keys/<sha256>.json` | 64 lowercase hex | key envelope (sealed destinations only), name = sha256 of the body |
| `seg/<deviceId>/<seq10>-<h16>.seg` | `deviceId` = `[A-Za-z0-9_-]{1,64}`, `seq10` = 10 digits, `h16` = 16 lowercase hex | segment envelope |
| `ckpt/<deviceId>/<h16>.ckpt` | as above | checkpoint envelope |
| `blob/<h2>/<h64>` | `h64` = 64 lowercase hex, `h2` = its first 2 characters | file chunk, `h64` = sha256 of the chunk |
| `bman/<h64>` | 64 lowercase hex | file manifest, `h64` = sha256 of the manifest bytes (the blob id) |
| `inbox/*.cursus` | folder destinations only | archives dropped by another device, absorbed by content hash, never deleted |
| `mirror/**` | free-form | readable Markdown export; rewritten in place, stale files left and reported, never read back as sync data |

Every key except `mirror/**` is immutable and content-addressed (`ws/` and `fmt/v1` have fixed
content). Providers that allow several files with the same name (Google Drive) may list duplicates;
readers try each copy until one verifies.

## Segment and checkpoint envelope

```
offset 0   4 bytes  magic "CRSY" (0x43 0x52 0x53 0x59)
offset 4   1 byte   envelope version: 0x02 written, 0x01 and 0x02 read
offset 5   ...      zlib stream (RFC 1950) of:
                      u32 big-endian  headerLen
                      headerLen bytes header JSON (UTF-8)
                      rest            Yjs update, encoding V2
```

- `h16` in the key is the first 16 hex characters of sha256 over the **whole stored plaintext file**
  (magic included).
- Writers compress with zlib level 6 (`fflate.zlibSync`); readers accept any valid zlib stream.
- Header JSON is written with this exact field order, no whitespace:
  `{"v":1,"kind":"seg"|"ckpt","deviceId":…,"seq":…,"createdAt":…,"blobRefs":[…],"covers":[…]}`.
  `covers` is present only on checkpoints.
  - `deviceId`: the writing device, equal to the one in the key.
  - `seq`: per-device sequence number, `0 <= seq < 10^10`, equal to the key's `seq10`. Checkpoint keys
    carry no sequence number; writers set `seq` to `0` there and readers do not check it.
  - `createdAt`: epoch milliseconds, informative only.
  - `blobRefs`: sorted, de-duplicated blob ids (manifest `h64`) referenced by the update. They are found by
    decoding the update (`Y.decodeUpdateV2`) and collecting every `cursus-blob:<h64>` occurrence in string,
    any, embed, format and JSON contents.
  - `covers` (checkpoints): sorted list of the segment keys whose updates the checkpoint contains.
- Decoding checks, in order: the key parses; sha256 matches `h16` (error `hash`); the magic (error
  `magic`); the version byte (error `version`); the zlib stream and header shape (error `version`); the
  header agrees with the key on `kind`, `deviceId` and, for segments, `seq` (error `hash`).
- Stored bytes are never re-encoded: a verified object is kept and uploaded byte for byte.

A hash mismatch is treated as transient (another duplicate or another destination may hold a good copy);
an object that is undecodable or too new is kept with state `needs-upgrade` and re-applied after an update
of the app.

### Envelope versions

The layout above is the same in both versions, header included (`"v":1`). The version byte says what the
update may hold:

| Version | Written by | The update may hold |
|---|---|---|
| `0x01` | earlier builds | the roots of the first format, reviews as one object per event in the array `reviews` |
| `0x02` | this build | also roots an earlier build would silently ignore although it relies on the data in them: `reviewLog` (every review and void written since: one compact string per event, an earlier build would schedule without them), `sessions`, `plans`, `drafts` |

A build that reads only version 1 rejects a version-2 object at the version byte (error `version`) and keeps
it as `needs-upgrade`, which the sync status reports, rather than applying a library that lacks its latest
reviews. Since sealed objects, backups (`.cursus` archives) and checkpoints carry these envelopes byte for byte,
the same holds for them. Course packages (`.cursus-course`) carry no Yjs update and are not affected.

### Checkpoints

A checkpoint is built in a fresh `Y.Doc` from persisted segments only (never from the live document), in
arrival order, stopping before the first segment that is not applied (`needs-upgrade`, or `held`: see
[Held deletions](#held-deletions-local-state)). Its update is the full state
(`Y.encodeStateAsUpdateV2`) and `covers` lists exactly the segments applied. A new device downloads
checkpoints first, then only the segments not covered by them. A device builds one once 256 applied segments
are covered by none of its checkpoints; it counts them from the stored headers and reconsiders only when its
log has changed.

## Files (blobs)

A file is split into chunks of 4 MiB (4 194 304 bytes; the last one shorter; an empty file has no
chunk). Each chunk is stored at `blob/<h2>/<h64>` with `h64` = sha256 of the chunk. The manifest is the
UTF-8 JSON, in this exact field order:

```json
{"v":1,"mime":"image/png","size":123456,"chunks":["<h64>","<h64>"]}
```

Its sha256 is the blob id, stored at `bman/<id>`. Documents refer to a file with the string
`cursus-blob:<id>`. Readers reject a manifest that is not `v: 1` with a string `mime`, a number `size` and
an array of 64-hex `chunks`.

## Sealed (encrypted) destinations

A destination is sealed when it holds at least one `keys/*.json`. On a sealed destination every object is
sealed except `fmt/v1` and `keys/*.json`, which stay in clear. The `ws/` marker is sealed too (an empty,
clear `ws/` marker proves a plaintext root).

### Sealed object

```
"CRSE" (0x43 0x52 0x53 0x45)
u8        keyId length n (1..255)
n bytes   keyId (UTF-8)
12 bytes  AES-GCM IV (random)
rest      AES-256-GCM ciphertext of the plaintext object, 16-byte tag appended
```

- AAD: the UTF-8 string `cursus/1|` followed by the object's relative key, for example
  `cursus/1|seg/dev/0000000003-0123456789abcdef.seg`. An object moved to another key does not authenticate.
- Content addresses (`h16`, `h64`) are always computed over the **plaintext**; a reader opens, then verifies.
- New uploads use the smallest unlocked `keyId`, so devices converge on one key.

### Key envelope (`keys/<sha256>.json`)

The data key (DEK, 32 random bytes, AES-256-GCM) is wrapped by a key-encryption key (KEK) derived from
the passphrase. The file body is `JSON.stringify` of one of the versions below; the field `v` is the version.
Readers switch on it and do not open a file of any other version: they keep it out of the known key files, report
it ("a newer version of Cursus wrote key files here") and never rewrite or delete it.

**Version 1** (PBKDF2):

```json
{
  "v": 1,
  "keyId": "<16 lowercase hex, 8 random bytes>",
  "kdf": { "alg": "PBKDF2-SHA256", "iterations": 600000, "salt": "<base64, 16 bytes>" },
  "wrap": { "alg": "AES-GCM", "iv": "<base64, 12 bytes>", "data": "<base64, wrapped raw DEK + tag>" }
}
```

- KEK: PBKDF2 with HMAC-SHA-256 over the NFC-normalised passphrase, `iterations` from the file (600 000 when
  written by the app; tests use 1 000), output AES-256-GCM, usable only for wrap/unwrap.
- Wrap: AES-GCM `wrapKey('raw')` with AAD `cursus/1|key|<keyId>`.

**Version 2** (Argon2id, through [pqbox](https://github.com/maxgfr/pqbox)):

```json
{
  "v": 2,
  "keyId": "<16 lowercase hex>",
  "kdf": { "alg": "Argon2id", "salt": "<base64, 16 bytes>" },
  "wrap": { "alg": "AES-GCM", "iv": "<base64, 12 bytes>", "data": "<base64, 48 bytes: wrapped raw DEK + tag>" }
}
```

- KEK: Argon2id (version 0x13, no secret, no associated data) over the UTF-8 bytes of the NFC-normalised
  passphrase and the salt, with **m = 65 536 KiB (64 MiB), t = 3, p = 1, a 32-byte output**. These costs are
  constants of version 2: they are not in the file, and a reader never takes costs from a file. Changing any of
  them is a new version. Output imported as AES-256-GCM, usable only for wrap/unwrap.
- Wrap: AES-GCM `wrapKey('raw')` with AAD `ctx("cursus/v2/kek", keyId)`, where
  `ctx(label, f…) = UTF-8(label) | 0x00 | for each field: u32 big-endian length | field` (pqbox's context encoding)
  and `keyId` is the UTF-8 of the key id.
- The DEK wrapped is the same as in the version-1 file of that key id: whichever file opens it, every sealed
  object opens.

Common rules:

- The file name is `keys/` + sha256 (hex) of the exact body bytes + `.json`; a file whose name does not
  match its body is ignored.
- Key files form a union: changing the passphrase adds a new file for the same `keyId`; old files stay.
- A reader tries version-2 files first. When a passphrase opens a key through a version-1 file only, the reader
  adds a version-2 file for the same key and passphrase next to it (one new immutable file, uploaded like any key
  file); the version-1 file stays, so a build that reads version 1 only keeps opening the destination.
- New keys and new passphrases are still written as version-1 files (`KEY_FILE_WRITE_VERSION` in
  `src/core/crypto/keyring.ts`), so that a device still on such a build can open them; a later release writes
  version 2 instead.
- Base64 is standard (RFC 4648, with padding).

### Sealing an existing destination

Sealing writes to a **new** prefix (a new destination identity): first the key file, confirmed by a
listing, then `fmt/v1`, then a sealed copy of every object (chunks, manifests, then segments and
checkpoints, each only after what it needs), then every copy is read back and verified. The old
plaintext root is left untouched until the user removes it explicitly.

## Upload order and confirmation

Per destination, a sync round lists, downloads what is missing, uploads what is missing, then confirms.

- Upload order: on a sealed destination, key envelopes first (confirmed), then `fmt/v1` (confirmed);
  then `ws/<workspaceId>`; then chunks; then a manifest only once all its chunks are confirmed there; then a
  segment or checkpoint only once every manifest it references, and their chunks, are confirmed there.
  Missing files are fetched from another destination first. Without an unlocked key nothing is uploaded
  to a sealed destination.
- A key is **confirmed** on a destination only once it has been seen in a listing or read back. After a
  PUT it is `awaiting`; if still unconfirmed after 10 minutes it is sent again (PUT is idempotent per key).
- A full listing (the first one on a destination, then every 30 minutes as recorded on the device, across
  launches and tabs, and on "Verify") is the truth: a key confirmed earlier but absent from a full listing is
  listed once more in its own folder, and becomes unconfirmed again only if it is still absent. Incremental
  listings use the provider's mechanism (S3 and CloudKit: `start-after` per device; Drive: `createdTime` after
  the last listing minus 15 minutes; Dropbox: the same window, through its cursors); OneDrive, whose listings
  always read every folder, and GitHub, whose tree is read in one call, list everything each round. `keys/` and
  `ws/` are always listed.
- On GitHub, PUTs are grouped: objects put during a round are written together, as one commit, before the next
  listing or read (and after a short delay otherwise); a commit rejected because another device moved the branch is
  rebuilt on top of it. Nothing is ever deleted or force-pushed.
- Rounds start at launch, when the app comes back online, on a manual "Sync now", and — merged when they come
  within 2 seconds — after local edits are sealed, when the app becomes visible, and every 60 seconds while it
  is visible (that last one is skipped when a round succeeded less than 60 seconds before).
- A library is shown as protected only when every local key is confirmed on at least one destination. A
  red banner appears when some local key has been confirmed nowhere for 24 hours.

## Identity and guards

- A destination's identity is a hash of (type, endpoint, bucket or folder, prefix). Changing any of them
  creates a new destination.
- A `ws/` marker that differs from a non-empty local library asks for confirmation before merging (a CRDT
  merge cannot be undone).
- An unknown object under the device's own `deviceId` means the device was cloned: it takes a new
  `deviceId`.

## Held deletions (local state)

Nothing in this section changes what is stored on a destination: it describes how a reader treats what it
downloads. Objects missing from a destination never delete anything locally; they are only uploaded again.

A downloaded segment or checkpoint that this build can apply is first tried on a scratch copy of the local
library (`src/core/sync/holdGuard.ts`). Deletions add up over a sliding window of 24 hours, measured on the
reading device's clock when each object arrives (`createdAt` is not trusted), in two totals: per writing
`deviceId`, and across all remote devices together. A deletion is a course, section, source, study sheet or
card going from live to trashed (`deletedAt`), purged (`purgedAt`) or removed, or a text of at least 200
characters losing at least 80 % of them. A total crosses at 20, or at half of the live entities when the
library holds at least 5. The object that makes a device's own total cross, and every later object of that
device, is stored locally with state `held` instead of `applied`. When the aggregate total crosses, the
object that made it cross is held, and so is every later object of every device that deleted something
within the window; a device that deleted nothing keeps applying. A device syncing for the first time (empty
library) holds nothing.

A `held` object is kept byte for byte and its key counts as present, so listings and confirmations stay
unchanged. It is neither applied, loaded, replayed into history, covered by a checkpoint nor uploaded to any
destination, and it is not counted as unprotected. The user then either applies it (it becomes `applied`, in
arrival order) or keeps the library: it is applied, and a forward restoration of everything it deleted is
written as an ordinary local edit, which syncs out like any other. Either choice restarts every window, the
aggregate one included.
Local row states are therefore `applied`, `needs-upgrade` and `held`; only the first is ever replayed.
