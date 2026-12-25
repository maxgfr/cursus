# Cursus

Cursus is a study app that runs entirely in the browser: courses, sources, notes (fiches) and flashcards
scheduled with FSRS. It works offline, keeps its data on the device, and synchronises through storage you
already own. There is no Cursus server and no account.

- App: <https://maxgfr.github.io/cursus/>
- Interface languages: English, German, French.

## Install

Install the app before you start adding content. A Safari tab and the installed app are two separate
copies (replicas) of your library with separate storage: what you write in one only reaches the other
through a sync destination.

- **iPhone and iPad**: open the app in Safari, tap Share, then *Add to Home Screen*. Open Cursus from the
  Home Screen icon from then on.
- **Mac**: in Safari, *File > Add to Dock*; in Chrome or Edge, the install icon in the address bar.

After installing, open *Settings > Import & export* and use *Protect storage* so the browser does not evict the library
when space runs low. Keep at least one destination configured either way.

### Custom subdomain (recommended)

Browser storage belongs to an origin. `maxgfr.github.io` is shared by every site the author publishes on
GitHub Pages, so any of them could read or clear the storage of Cursus served from there. If you rely on
Cursus, deploy your own fork on a domain or subdomain of your own (for example `cursus.example.com` with a
GitHub Pages custom domain) and install the app from that address. Moving to another origin later means
taking everything along in one file, since local storage does not follow: see
[docs/moving-address.md](docs/moving-address.md).

## Destinations

A destination is where the library is synchronised and backed up. You can use several at once; the app
reports a library as protected only when everything is confirmed on at least one of them.

| Destination | Setup |
|---|---|
| S3-compatible storage (Cloudflare R2, AWS S3, Backblaze B2, MinIO) | [docs/setup-s3.md](docs/setup-s3.md) |
| Google Drive | [docs/setup-google-drive.md](docs/setup-google-drive.md) |
| Dropbox | [docs/setup-dropbox.md](docs/setup-dropbox.md) |
| Microsoft OneDrive | [docs/setup-onedrive.md](docs/setup-onedrive.md) |
| GitHub repository (private, with a fine-grained token; objects stored base64-encoded) | [docs/setup-github.md](docs/setup-github.md) |
| iCloud (CloudKit) | [docs/setup-icloud.md](docs/setup-icloud.md) |
| Folder on this device, including an iCloud Drive folder | Chrome or Edge on a Mac or PC; synced while the tab is open |
| Nearby device | pairing copies destinations and keys between two devices directly ([protocol](docs/pairing-protocol.md)) |
| Backup file | export and import under *Data*, works everywhere; on iPhone and iPad *Save backup…* opens the share sheet (*Save to Files*). It can also take what only the device keeps (AI conversations, API keys, connected backups), encrypted with a password |

Each provider uses your own app or bucket credentials, kept only on the device. A destination can be
sealed with a passphrase, either the app password or a separate one (*Settings > Security*): objects are then
encrypted on the device with AES-256-GCM before upload. Without the passphrase on a new device, nothing can be
read or uploaded there; there is no recovery key. The passphrase key is derived with Argon2id (64 MiB, through
[pqbox](https://github.com/maxgfr/pqbox), in a Web Worker) or, for key files written by earlier versions, PBKDF2. Changing the app password adds a key file for the new one, and
the old password keeps opening the older key file. Objects are never rewritten or
deleted on a destination; the format is specified in [docs/sync-format.md](docs/sync-format.md).

Automatic folder sync is not available in Safari or on iPad (no File System Access API), and nothing syncs
while the app is closed.

## AI features (on this device or your own key)

Understanding a source, generating and improving cards, explanations, quizzes, answer grading and the chat
can use a language model, in one of two ways:

- **On this device**: a model (Qwen 3.5 0.8B where the device has room for it, about 0.4 GB) downloads once and
  runs in the browser through WebGPU. It is free, works offline, and nothing leaves the device.
- **Your own key** for a provider that can be called from a browser (for example OpenAI, Anthropic, Google
  or OpenRouter); requests go directly from the device to that provider. The key stays on the device and is
  never synchronised. Usage and estimated cost are recorded per month. Local servers such as Ollama or LM
  Studio work from Chrome on the same Mac, not from an iPad (mixed content is blocked).

Without a model set up, no AI feature shows anywhere (Settings › AI and the welcome's AI step aside): no chat and
no AI buttons. « Show AI features » (Settings › AI, synced) hides them the same way while keeping the model set
up. Nothing is ever generated on its own: adding a note, a PDF, slides or a photo asks no model.

The chat opens beside any screen (its icon, ⌘J / Ctrl+J, or « Ask about this » in the command palette). It
knows what the screen shows (a course, a section, a source, a card, a quiz question), answers from the
course's sources and from the cards and study sheets written there (the card or section on screen first) with
citations, and never gives a card's answer before it is revealed. A photo nothing was read on yet still counts
as a source: sent along to a model that reads images, otherwise named as not read yet, with a link to read it. A
new conversation offers two or three suggestions for the screen (« Explain this card », « Explain this
section », « Summarise this course »…); review keeps its own help below the card. Conversations are kept on the
device, per course, and are not synchronised; a backup file can carry them, encrypted.

Every AI action answers in the chat, started from a button where it is needed (a course or section, its Cards and
Study sheets tabs, a source, slides, a photo, a card in review, Practice) or from the chat's own actions:

- **Generate cards**: drafts to edit, saved one by one or all at once; cards the course already has are flagged
  and left out of « Save all ».
- **Quiz me**: one question at a time, corrected as it is answered, then a score; nothing reaches the review
  schedule.
- **Write a study sheet**: a sheet cited from the sources, saved to the course or section, with an « explain it
  back » check.
- **Answer in your own words** (review): the answer is typed in the chat, the card's question shown above it, and
  graded there; the suggested grade comes back to the card, whose answer stays hidden until then, and the grade
  can be given to the card from the chat.
- **Explain this photo**: the photo is read from a reduced copy and explained, then cards can be drafted from it.
- **Improve** (a card that keeps slipping): a rewrite applied with « Use this version »; before the card's answer
  shows, the proposed answer stays folded.
- **Suggest cards** on a source, **Create cards** on slides or a document: the background queue proposes cards
  into « Suggested cards », and the chat follows its progress. There, grouped by source and by slide, page or
  section, each card is added (to the course or section chosen for its source), edited then added, or rejected
  for good, at once and with a moment to undo; a whole group at once too. On a keyboard: ↑ ↓ to move, A to add,
  E to edit, R to reject.

The cards, quiz and study sheet answers show what they ran with in one line (« 10 cards · Sources: all of
Biology »), unfolding into their options (topic, number, detail, sources, pasted text) with « Run again ». The
former `#/generate`, `#/quiz` and `#/understand` links open the chat on that action, in the course or section
they name. A term selected in a study sheet of the chat can be asked about there.

## Cryptography

Version-2 key files derive their key from the passphrase with Argon2id, through
[pqbox](https://github.com/maxgfr/pqbox). Unlocking adds a version-2 file next to each version-1 file it opens
(PBKDF2-SHA256, 600 000 iterations), and the version-1 file is kept. So for an existing passphrase, guessing it
offline costs what it did before. The full benefit comes once new passphrases are written as version 2, in a later
release.

Nearby-device pairing between two devices of this version also goes through pqbox: inside the WebRTC DTLS
channel, the devices run pqbox's `pqbox-max` KEM (ML-KEM-1024 combined with ECDH P-384), in a Web Worker started
only for the key exchange. Its shared secret, the pairing code and the transcript (both DTLS fingerprints, the
hellos, the KEM messages) give HKDF-SHA-256 keys for HMAC-SHA-256 proofs of the code and for AES-256-GCM records,
which carry the destinations, their secrets and the library sync. A recording of the pairing cannot be decrypted
later by a quantum computer, and a swapped KEM message or a stripped hello stops the pairing instead of weakening
it. A device on an earlier build still pairs, classically (DTLS and the code proof only), and the app says so. The
protocol, its negotiation and its threat model are in [docs/pairing-protocol.md](docs/pairing-protocol.md).
Pairing with a device of this version needs module Web Workers and WebAssembly (Safari 16 on iOS and iPadOS,
Chrome and Edge 97, Firefox 114, or later); an older browser cannot pair with it, and is told to update.

The rest does not go through pqbox. Each item says why:

- **Sealed objects and data keys: AES-256-GCM (WebCrypto).** The format of every sealed object since the first
  version (`docs/sync-format.md`); data keys stay non-extractable `CryptoKey`s that only WebCrypto can use, which
  pqbox's byte keys cannot be. A 256-bit symmetric key is not weakened in a useful way by a quantum computer.
- **Version-1 key files and the app password verifier: PBKDF2-SHA256, 600 000 iterations (WebCrypto).** Read for
  as long as such files exist; new passphrases are still written in version 1 until every build in use reads
  version 2 (`KEY_FILE_WRITE_VERSION`). The verifier never leaves the device.
- **Content addresses: SHA-256** (`@noble/hashes`, WebCrypto); **Git blob ids and Anki checksums: SHA-1**, imposed
  by those formats, never used for security.
- **Nearby-device pairing with a device on an earlier build: WebRTC DTLS** (the browser's), with HMAC-SHA-256
  keyed by the pairing code over both DTLS fingerprints (cursus-pair/1): that build has no post-quantum key
  exchange to answer with.
- **OAuth: PKCE `S256`**; transport: the browser's TLS.

## Anki

Cursus imports `.apkg` and `.colpkg` files and exports courses as `.apkg`. See
[docs/setup-anki.md](docs/setup-anki.md). There is no AnkiWeb sync.

## Development

Requirements: [Bun](https://bun.sh). Docker for `test:s3` and `test:e2e`, `uv` for `test:anki`.

```sh
bun install
bun run dev          # Vite dev server
bun run build        # production build
bun run preview      # serve the build
```

| Command | What it runs |
|---|---|
| `bun run typecheck` | `tsc --noEmit` |
| `bun run lint` | Biome |
| `bun run test` | unit, property, simulation and provider contract tests |
| `bun run test:coverage` | coverage check (at least 90 % of lines in `src/core/{log,sync,crypto,srs}`) |
| `bun run test:deep` | the same tests with `FC_RUNS=5000` property runs |
| `bun run test:s3` | S3 integration tests against an emulator in Docker |
| `bun run test:anki` | Anki round-trip against the official Anki engine |
| `bun run test:e2e` | Playwright on Chromium and WebKit (desktop, iPhone, iPad) |
| `bun run test:live` | contract tests against real services (see below) |
| `bun run catalog` | rebuild the bundled AI model catalog |
| `bun run size` | initial JavaScript budget (200 KB gzip) |
| `bun run check` | typecheck, lint, test, build, size |
| `bun run check:all` | check, coverage, S3, Anki and e2e |

### Releases

Every push to `main` runs the blocking gates (`check`, coverage, S3, Anki); only when they are green does
[semantic-release](https://semantic-release.gitbook.io) read the commits since the last tag
([Conventional Commits](https://www.conventionalcommits.org): `fix:` → patch, `feat:` → minor,
`BREAKING CHANGE:` → major), tag `vX.Y.Z`, publish a GitHub release with its notes, and deploy that
version to GitHub Pages (`.github/workflows/release.yml`). Nothing is committed back: the build takes its
version from the tag, and Settings › Diagnostics shows it with the commit, the build date and the sync data
format, plus a check for updates. The Playwright suite runs alongside in `e2e.yml`, three parallel shards per device
class: a red run is reported and fixed, but it does not hold back a release.

### Testing approach

- `src/core/**` is plain TypeScript without React or the DOM and is tested with `bun test`, including
  property tests (fast-check) and multi-device sync simulations with injected clock, randomness and
  faults. `FC_RUNS` must be a positive integer; deep simulations scale their time allowance with the requested
  number of cases, without changing the regular CI timeouts.
- Every storage provider passes the same contract (`tests/contract/remote.contract.ts`) against an
  in-memory fake of its API; S3 also runs it against an emulator.
- The format is pinned by frozen fixtures in `tests/fixtures/v1`.
- The interface is tested with Playwright, including accessibility, offline use, updates and translations.
  Failed E2E tests retain a Playwright trace in the CI report, including the actions and page snapshots.
  Persistence tests wait for the actual committed draft or replayed local log before reloading, rather than
  assuming the browser writes within a fixed time.
- What automation cannot cover is listed in [docs/manual-device-tests.md](docs/manual-device-tests.md).

### Live tests

`bun run test:live` runs the remote contract against real services, each under a unique random prefix
or folder. A suite runs only when all of its variables are set; otherwise it is skipped with the reason.
Live tests are not part of the gates and leave their test objects in place (nothing is deleted remotely).

| Service | Variables |
|---|---|
| S3 / R2 | `LIVE_S3_ENDPOINT`, `LIVE_S3_REGION`, `LIVE_S3_BUCKET`, `LIVE_S3_ACCESS_KEY`, `LIVE_S3_SECRET_KEY` |
| Google Drive | `LIVE_GDRIVE_CLIENT_ID`, `LIVE_GDRIVE_CLIENT_SECRET`, `LIVE_GDRIVE_REFRESH_TOKEN` |
| Dropbox | `LIVE_DROPBOX_TOKEN` (access token of an app-folder app) |
| CloudKit | `LIVE_CLOUDKIT_CONTAINER`, `LIVE_CLOUDKIT_API_TOKEN`, `LIVE_CLOUDKIT_WEB_AUTH_TOKEN`, optional `LIVE_CLOUDKIT_ENV` (`development` by default) |
| AI provider | `LIVE_AI_PROVIDER` (catalog id, e.g. `openai`), `LIVE_AI_MODEL`, `LIVE_AI_KEY` |

The S3 bucket must already exist. The Drive refresh token must come from an OAuth client with the
`drive.file` scope. Live runs create real objects and, for the AI test, a small billed request.

## License

[MIT](LICENSE)
