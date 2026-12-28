# Manual device tests

Checks that automated tests cannot cover, run on real hardware before a release. Devices: an iPhone and
an iPad on current iOS/iPadOS (Safari), a Mac with Safari and Chrome. Use a throwaway library and test
destinations. Record the date, devices and OS versions with each run.

## Installation and storage

- [ ] **Install on iPhone.** Safari > app URL > Share > *Add to Home Screen*; open from the icon.
  Expected: opens full screen without Safari's toolbar; works with flight mode on after the first load.
- [ ] **Safari tab vs installed app.** Create a course in the installed app, then open the same URL in a
  Safari tab. Expected: the tab does not show the course (separate replica) until both sync through the
  same destination; after a sync in both, both show it.
- [ ] **Persistent storage.** In the installed app, *Settings > Import & export > Protect storage*. Expected: the
  status reads that protected storage is on. In a plain Safari tab, if refused, the refusal message
  suggests installing.
- [ ] **Data present after 8 days.** Leave the installed app unopened for 8 days on iPhone and iPad.
  Expected: on reopening, the library is intact without restoring from a destination.

## Writing cards

- [ ] **Typing with the keyboard up.** On iPhone, and on iPad full screen then in Split View, write in the back of a
  card with a long text. Expected: the page does not move at each letter; the caret stays above the keyboard and
  below the formatting bar.
- [ ] **Scrolling with the caret in the text.** Keyboard up, scroll the card up and down. Expected: the page follows
  the finger and is not pulled back to the caret.
- [ ] **Pasting from a course.** Copy from Safari, Word or Pages, Google Docs and a PDF in Split View, and paste in a
  card. Expected: bold, lists and tables kept; no link, colour or asterisk; the lines of the PDF joined.
- [ ] **Copying a card.** Copy text from a card, in the editor and in review, and paste it in Notes. Expected: plain
  text.
- [ ] **Launch screen.** On a test device that never had the app, add it to the home screen and open it. Expected: a
  small icon in the middle of a plain screen, light or dark as the device. An app installed earlier may keep its
  former icon and launch screen: that is harmless. Never ask anyone to remove the app to refresh them, since removing
  it erases a library that has no backup.

## Sign-in and destinations

- [ ] **OAuth in standalone mode.** In the installed app on iPhone, connect Google Drive, then Dropbox, then
  iCloud (CloudKit). Expected: each sign-in returns to the installed app (not to a Safari tab) and the
  destination shows as connected; nothing typed before the redirect is lost.
- [ ] **Google Drive.** Add cards on iPhone, sync; open on the Mac connected to the same Drive.
  Expected: the cards appear; Drive shows a `Cursus` folder with `fmt/`, `ws/`, `seg/` entries; status says
  protected on both devices.
- [ ] **Dropbox.** Same as above. Expected: files under `Apps/<app name>/`; status protected.
- [ ] **CloudKit.** Same as above with the production container. Expected: records of type
  `CursusObject` in the private database; status protected.
- [ ] **Cloudflare R2.** Configure an R2 bucket with the CORS rule from the app; *Test connection*.
  Expected: test passes; after a sync, objects under the chosen prefix; status protected.
- [ ] **Sealed destination.** Seal one destination with a passphrase, then add it on a second device.
  Expected: the second device asks for the passphrase and uploads nothing before it is entered; after
  unlocking, content syncs. In the bucket, objects start with `CRSE` (except `fmt/v1` and `keys/`).

## iCloud Drive folder from Chrome (Mac)

- [ ] **Permission.** Add a *Folder* destination in Chrome pointing to a folder in iCloud Drive; reload
  the tab. Expected: Chrome asks again for permission once; after granting, sync resumes; refusing shows a
  needs-permission state, not an error loop.
- [ ] **Files not downloaded.** With *Optimise Mac Storage* on, let iCloud evict some files, then sync.
  Expected: evicted files are downloaded or reported as pending; nothing is reported as corrupt or lost.
- [ ] **"x 2" copies.** Create a conflicting copy (for example `0000000001-….seg` duplicated by iCloud as
  `… 2.seg`). Expected: the copy is ignored; no error; library unchanged.

## Moving data between devices

- [ ] **Files and AirDrop.** Export a backup file on iPhone, AirDrop it to the Mac and import it there,
  then save one to Files and import it on iPad. Expected: same courses, cards and review history.
- [ ] **QR code camera.** *Pair a device* between iPhone and Mac using the camera to scan the code.
  Expected: the camera opens, the code is read, the destinations (and keys) appear on the receiving
  device.
- [ ] **Wi-Fi Mac to iPad.** Pair the Mac and the iPad on the same Wi-Fi network without internet access to
  a destination. Expected: pairing completes directly between the two devices.
- [ ] **Pairing across versions.** Pair a device on this version with one still on an earlier version, then
  update the older one and pair again. Expected: the first pairing completes and the device on this version says
  it is not quantum-resistant; after the update, the pairing completes without that notice on either device.

## Interruptions and limits

- [ ] **Switch app during an upload.** Import a large PDF on iPhone, start a sync, switch to another app
  for a minute, come back. Expected: local edits are kept; the sync resumes (or *Verify* completes it);
  status ends protected.
- [ ] **Device almost full.** Fill the iPhone until under ~200 MB free, then add cards and an image.
  Expected: either saved, or a blocking banner says the change is not saved on this device; no silent loss
  once space is freed.
- [ ] **Update while typing.** Deploy a new version while typing in a card on iPad. Expected: an update
  notice appears; the text being typed is kept before and after accepting the update.
- [ ] **Update in another window.** With the installed app and a browser tab open, type in one and accept
  an update in the other. Expected: only the window that accepted it reloads; the one being typed in keeps
  its text and caret and offers a reload.

## Content and input

- [ ] **HEIC photo.** Add an iPhone camera photo (HEIC) to a fiche. Expected: displayed on iPhone, iPad
  and Mac after sync.
- [ ] **Large PDF on iPhone.** Import a PDF of 100+ pages (~50 MB) as a source. Expected: text extracted,
  no crash, the file syncs in 4 MiB chunks.
- [ ] **Hardware keyboard.** On iPad with a keyboard, study a session with keyboard shortcuts only and
  edit a card. Expected: every action reachable; focus visible.
- [ ] **Scribble.** On iPad with Apple Pencil, write into a card field and the search box. Expected:
  handwriting is converted to text in place.
- [ ] **Card order by touch.** On iPad, in a section with 15+ cards: tap Reorder and drag a card by its grip
  past the bottom of the screen; leave Reorder, then press and hold a card and drag it. Expected: the row
  follows the finger and the list scrolls near the edges; no link preview, menu or text selection appears; a
  swipe on a row scrolls the list and a quick tap opens the card; the new order shows on the other devices
  after sync, and new cards are studied in that order.

## AI with real keys

- [ ] **Real keys.** For each provider used (for example OpenAI, Anthropic, Google, OpenRouter), enter a
  key and generate cards from a source. Expected: cards generated from the device without any proxy; usage
  and cost recorded; a wrong key shows a clear error. Repeat on iPhone.
- [ ] **Suggested cards on touch.** On iPhone and iPad, *Suggest cards* on a PDF, then open *Suggested cards*.
  Expected: adding a PDF or a photo alone starts nothing; once asked, the job shows its progress at the top and
  can be stopped and resumed; *Add*, *Edit* and *Reject* are easy to hit with a thumb; each shows a toast with
  *Undo*; a card added is in its course once the toast is gone, and still there after switching apps.

## AI on this device (WebGPU)

Automated runs inject the engine (CI browsers have no usable GPU); `LIVE_WEBLLM=1 bun test
tests/live/local-model.test.ts` covers Chrome on a Mac. The rest needs the real devices, on Safari 26 or later.
Record the model picked, its download size and how long a quiz takes.

- [ ] **WebGPU available inside a Worker on iOS Safari.** Not verified yet: WebLLM runs in a Web Worker, and
  the card only checks `navigator.gpu` on the page. On iPhone, *Settings > AI*. Expected: *On this device*
  recommends a model; after the download, a quiz works. If the download completes but every request fails
  with a WebGPU error, WebGPU is missing in workers on that iOS version: note the version and the error.
- [ ] **iPhone: download, offline, memory.** Installed app on iPhone, *Settings > AI > On this device*.
  Expected: a small model is recommended, the memory line says it is an estimate (Safari reports no
  memory) and the download size is shown before anything is fetched. Download on Wi-Fi with the screen on;
  lock the phone half-way, unlock: the download either goes on or offers *Resume download*, never starts
  over. *Use as default model*, turn on flight mode, force-quit and reopen, run a quiz and *Explain*:
  answers come, nothing asks for a key. The tab is not killed for memory during a quiz.
- [ ] **iPad: space refusal and removal.** On an iPad with little free space, try the download. Expected:
  refused with the figures (needed, free, kept for the library), the library untouched. After freeing space,
  download, then *Remove*: the confirmation names the size, and *Settings > Import & export* shows the space back.
- [ ] **Mac: Safari and Chrome.** On a Mac, in Safari and in Chrome. Expected: Chrome's memory line cites
  the RAM the browser reports, Safari's says it is an estimate; both download, run offline after a restart
  of the browser, and the cost line reads *Free, on this device*.
