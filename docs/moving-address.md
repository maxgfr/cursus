# Moving Cursus to another address

A browser keeps a site's data per address (its *origin*: scheme, host and port). A library opened at
`https://a.example/cursus/` does not exist at `https://b.example/`, even on the same device. Nothing in the app can
read across: what is not carried over stays behind. This page says what follows, how, and in which order to move.

## For a student: one file

On the old address: *Settings > Import & export*, turn on *Also take what only this device keeps*, choose a
password, *Export backup*. On the new address: *Import a backup file*, then type the password. Importing only adds:
nothing at the new address is replaced, and a file can be imported again.

| What | How it follows |
|---|---|
| Courses, cards, notes, study sheets, photos, files, reviews, history, synced settings | in every backup file, or through a sync destination |
| Conversations with the AI, what it read on photos, card drafts and suggested questions, the quiz under way, the language of this device | in the encrypted part of the file |
| AI provider and API keys | in the encrypted part of the file |
| Connected backups with their keys and sign-ins (S3, Google Drive, Dropbox, OneDrive, GitHub, CloudKit) | in the encrypted part of the file |
| Passphrase of an encrypted backup | typed again: its key cannot leave the browser |
| Folder and iCloud Drive destinations | picked again: the browser grants a folder per address |
| AI work still under way | finished before exporting: carried over, both sides would do it and pay for it |
| App password, on-device AI model, layout choices, install on the home screen | set, downloaded and installed again |

The file's password cannot be recovered. Without it the library is still imported; the encrypted part is not.

## For whoever hosts the app: the order

1. Release a version with this export, and leave installed apps the time to update.
2. Register the new address where providers check it: redirect URIs of the Google, Dropbox and Microsoft apps,
   allowed origins of the CloudKit container, CORS rule of each S3 bucket.
3. Publish the app at the new address **and keep serving the old one**, with a message that asks to export there and
   import here. Two addresses can be used at once: they sync like two devices.
4. Redirect the old address only once it is no longer used. A device that had opened the app keeps opening it at the
   old address from its offline copy, with its data and this export (`e2e/move-address.spec.ts` checks it), but no
   longer receives updates. GitHub Pages redirects the old address as soon as a custom domain is set: publish the
   new address from another repository to keep both.

Asking the browser to clear the site's data, or uninstalling the app, before the import deletes the only copy.

## The encrypted part

`device/v1.json` in the `.cursus` archive. It is not a sync key (see [sync-format.md](sync-format.md)): a build that
does not know it imports the library and ignores the rest, and it is never uploaded to a destination.

```json
{
  "v": 1,
  "kdf": { "alg": "Argon2id", "salt": "16 bytes, base64" },
  "wrap": { "alg": "AES-GCM", "iv": "12 bytes", "data": "the wrapped key" },
  "body": { "alg": "AES-GCM", "iv": "12 bytes", "data": "the encrypted state" }
}
```

A random AES-256-GCM key encrypts the state (JSON, UTF-8). That key is wrapped with a key derived from the
NFC-normalised password by Argon2id, with the costs of key envelope version 2 (64 MiB, 3 passes, 1 lane). The
additional data are `cursus/v1/device-key` and `cursus/v1/device-body`, each followed by a zero byte. Importing takes
only the names listed in `src/core/storage/deviceState.ts`: a file cannot set the device's identity, its place in the
sync log or its app password.
