# Sealed destination fixtures (key envelope version 1)

A sealed destination as the last build that wrote only version-1 key files left it (git `768446c`), written by
`build.ts` through the app's own paths. Tests in `src/core/crypto/sealedV1.test.ts` open them; nothing ever
rewrites them. If a test fails against these files, the reader broke backward compatibility: fix the code, not
the fixtures.

`remote/` is the destination root, one file per object, named by its key (bytes exactly as stored).

| Key | Content |
|---|---|
| `keys/60dff5d7….json` | key envelope v1, PBKDF2-SHA256 600 000 iterations, passphrase `fixture passphrase one`, keyId `51da211cda1d91c6` |
| `keys/2c3c06e2….json` | key envelope v1 for the same keyId, passphrase `fixture passphrase two` (added by a passphrase change) |
| `fmt/v1` | the format marker, in the clear |
| `ws/01HF7YAT0000DGBC4AY13GPJX2` | workspace marker, sealed |
| `seg/01HF7YAT004P81AP5VHPZBMAPW/0000000000-….seg` | sealed segment: the course `Fixture pharmacology` and a PDF source pointing at the file below |
| `seg/01HF7YAT004P81AP5VHPZBMAPW/0000000001-….seg` | sealed segment: a basic card in that course |
| `bman/559e12b3…` | sealed file manifest (`application/pdf`, 28 bytes) |
| `blob/83/83b49c5b…` | sealed chunk: the UTF-8 text `fixture file: a scanned page` |

Every sealed object is `"CRSE"` | keyId | IV | AES-256-GCM with AAD `cursus/1|<key>` (see `docs/sync-format.md`).

`../v1-keyring/` is the keyring of the same build, frozen: tests run it as the device that was not updated.
