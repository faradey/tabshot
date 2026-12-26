# tabshot

A screenshot-only bridge between a command line and **one tab of your everyday
browser**. An assistant (or a script) running on the machine can ask for a
picture of an allow-listed tab and act on it by coordinates — click, type,
scroll, refresh — while the page itself never leaves the browser.

What the command line **can** receive:

- a PNG of the tab's viewport (or a zoomed crop of it)
- `ok` / an error
- whether a tab for a domain is open, and how many

What it **cannot** receive, by the shape of the protocol rather than by
policy: page text, the DOM, cookies, form values (`copy` puts one on the
clipboard and returns its length), URLs, the list of other
tabs, or anything from a domain not on the allow list (a `.test` host counts
only while "Accept .test hosts" is on). The extension's
result objects are the whole list above; there is no "evaluate" and no
"get text".

`--text` does not change that. It reads the PNG the CLI has already saved,
on your machine, with an OCR engine there — the same text anyone looking at
the picture would read, nothing the picture does not show.

Why not remote debugging: the DevTools protocol hands over everything —
every cookie, every tab, arbitrary script. This is the opposite end of that
trade: pixels in, coordinates out, and the login sessions that are already in
your browser stay there.

## How it works

```
tabshot shot --domain admin.example.com --out page.png
      │  POST /cmd (127.0.0.1, token)
      ▼
tabshot serve  ──── long-poll ────►  extension (service worker)
      ▲                                    │  finds the tab for the domain
      └──────── PNG / ok ──────────────────┘  captures, clicks, types in it
```

- **`tabshot serve`** listens on `127.0.0.1:47831`, creates a token on first
  run (`~/.config/tabshot/token`, mode 0600) and queues commands.
- **The extension** polls the daemon, refuses any domain not in its allow
  list, and works in a window of its own: the first command for a domain
  opens one, unfocused, on the URL of your tab there, and later commands
  reuse it. Your tab is read for its URL and nothing else — it is never
  moved, so your tab strip stays as you left it and your browsing never
  appears in a frame.
- **Every other subcommand** posts one command and prints the answer.

The allow list lives in the extension's options and is also exactly the set
of host permissions the extension holds: adding a domain prompts Chrome,
removing one gives the permission back. Each domain has a switch: off, it stays
in the list but is refused as if it were not there, from the very next command,
and its permission is given back too. Where entries overlap the most specific
one decides, so `shop.example.com` switched off is refused, with everything
under it, while `example.com` is on. The one extra entry is the whole
`.test` TLD, behind its own switch ("Accept .test hosts", off by default); it
holds `*://*.test/*` only while that switch is on.

## Install

```sh
go install github.com/faradey/tabshot@latest   # or: go build -o tabshot .
tabshot serve &                                 # keep it running (a launchd/systemd unit works)
tabshot token --copy                            # macOS; `tabshot token` prints it elsewhere
```

Rebuilding on macOS while the daemon runs from that binary: `rm tabshot`
first, then `go build -o tabshot .`. Writing over the file in place keeps its
inode, and macOS then kills the restarted daemon at launch with
`OS_REASON_CODESIGNING` — launchd shows `spawn failed` and the port stays
closed (measured 2026-10-10).

Then in Chrome: `chrome://extensions` → Developer mode → **Load unpacked** →
the `extension/` directory. Open the extension's options, paste the token
and Save, then type each domain and press **Add** (Chrome asks for host access
to it). The list acts at once; Save is for the port, the token and the idle time.
Stands on `.test` need not be listed one by one: tick **Accept .test hosts**
(Chrome asks for access to every `*.test` site, once).

Then **share the tab**: open the page you want photographed and click the
tabshot icon in the toolbar once — the badge turns to `on`. That click is
Chrome's own `activeTab` grant, which is what `captureVisibleTab` demands; a
host permission for the page is not enough. It lasts while the tab stays on
that origin and dies with the tab or the browser, so after a restart it is one
click again. Reloading the extension ends every grant too. A second click on
a shared tab stops sharing it (the badge goes off); a click on a tab whose site
is not on the allow list shares nothing, and the badge says `no` for a moment.

The extension records which origin each click was on. When the tab moves to
another site (a back arrow that leaves the page, a login redirect) Chrome ends
the grant, and the badge goes off with it instead of promising a capture that
would fail. With no shared tab, commands answer "tab not shared" and open
nothing.

**The click lends the URL, not the tab.** Commands run in tabshot's own
window, opened on the URL of the tab you clicked; your tab stays where it is.
The sign-in comes along (cookies are the browser's), the page's in-memory
state does not — a form half filled in your tab is empty in tabshot's copy.
Chrome's click grant belongs to the tab it was given in, so a screenshot in
tabshot's window needs either one more click on the icon **there**, or
**"Capture without a click"** (below), which needs none at all. Clicks and
typing work without either.

A link that opens a new tab (`target=_blank`) in tabshot's window: when the
new tab is the **same origin** as the one that opened it, the extension sends
the opener there instead and closes the new one, so the flow stays in one tab
and a click grant on it survives. Across origins (an account page opening the
storefront) the new tab stays in tabshot's window and counts as tabshot's.

```sh
tabshot status                          # extension: connected; allowed: ...
tabshot status --domain admin.example.com
```

For an app embedded in another site's page (an iframe), list **both** domains:
the page's and the app's. Clicks that land inside the iframe are delivered
into it, and that needs host access to the iframe's origin too.

## Commands

```
tabshot shot    --domain D [--out F] [--width N | --full] [--zoom X,Y,W,H]
tabshot click   --domain D X Y
tabshot type    --domain D [--at X,Y] [--replace] "text"
tabshot key     --domain D Enter|Tab|Escape|Backspace|ArrowDown|...
tabshot scroll  --domain D DX DY [--at X,Y]
tabshot refresh --domain D
tabshot resize  --domain D W H
tabshot upload  --domain D --at X,Y FILE...
tabshot copy    --domain D --at X,Y
tabshot open    --url URL [--shot F]
tabshot status  [--domain D]
tabshot reload
tabshot text    [FILE.png]
```

- **`--text`** on `shot`, or on an action with `--shot F`, prints after the
  `saved` line the text read off that picture, one line per line of text:

  ```
  text (macOS Vision; X,Y = middle of the line in viewport CSS px, a point to click; ...):
  854,500	Releases
  884,533	No releases published
  ```

  `X,Y` is the middle of the line, mapped back through the picture's scale
  and zoom origin: a point for `click` as it stands. What it buys is
  precision, not a smaller bill: codes, numbers and long labels come out
  character for character, and a target's point needs no measuring by eye.
  It is not cheaper on a dense page — a GitHub repository page read off its
  800×585 frame came to 2139 characters, about what the frame itself costs a
  model (~620 tokens by the rule above; 2026-12-22). It is OCR, so it
  misreads (`admin. example. com`, a field border as `|`); the picture stays
  the truth.

  **Which engine, and when there is none.** On macOS it is Apple's Vision,
  run through `osascript` — part of the OS, nothing to install. On Windows
  10/11 it is Windows.Media.Ocr, run through Windows PowerShell 5.1
  (`powershell.exe`, also part of the OS; PowerShell 7 cannot load it); it
  reads the languages Windows has installed with their OCR component, which
  `tabshot text` lists — for another one, add it in Settings → Language, or
  `Add-WindowsCapability -Online -Name Language.OCR~~~ru-RU~0.0.1.0` as
  administrator. Then, on any OS, the `tesseract` command if it is on `PATH`
  (`apt install tesseract-ocr`, `dnf install tesseract`, or the Windows
  installer), with every language it has data for. With none, the screenshot is saved as
  usual and the text part is one line, `text: unavailable — <why and how to
  get one>`; the exit code stays 0, because the click before it did happen
  and must not be repeated. Check before relying on it: **`tabshot text`**
  (no file; needs no daemon) answers `text: macOS Vision` or `text:
  unavailable — …` and exits 1 for the latter, and `tabshot status` carries
  the same line. `tabshot text FILE.png` reads any picture, points in its own
  pixels. `TABSHOT_OCR=vision|windows|tesseract|off` picks the engine, or
  none, to see what a caller on a machine without one gets.

  Measured 2026-12-22 on an 800×500 frame: Vision 0.5 s and near clean;
  tesseract 0.8 s, and only after the CLI hands it the frame at twice the size
  — at 800 px it misread every third line. The first Vision call after a boot
  took 69 s once; later ones 0.5 s. Windows OCR, on a Windows 11 ARM64 virtual
  machine: 10–18 s a call, about 5 s of it starting PowerShell and loading
  WinRT; the 800 px frame (doubled by the CLI, as for tesseract) read clean
  but for three short labels it left out ("Recorded sessions", "Add",
  "Remove"), the same page at 1280 px whole. It is the weakest of the three on
  the default width: pass `--width 1280` or `--full` when the small labels
  matter. Reading is bounded at 120 s.

- `reload` makes the extension reload itself from disk, for after a change
  to its code — no visit to `chrome://extensions`. It needs a live extension:
  one stuck mid-command never sees the request. Like any extension reload, it
  ends every click grant and forgets tabshot's windows.

- `open` brings a page up on request, so nobody has to open the tab first.
  The URL's host is the domain, checked against the allow list like any
  other. It goes to tabshot's own tab on that domain, so repeated calls do
  not pile up windows; else into a new window that opens without focus. No
  tab of yours is needed or touched. A page opened this way takes clicks and
  typing (host access is enough for those); a screenshot of it needs a click
  on the icon in that window or **"Capture without a click"** — without
  either, `open` says so instead of failing. A redirect off the allow list (a
  sign-in page elsewhere) is reported without saying where it went. The URL
  goes into the browser; nothing about the page comes back but pixels, as
  everywhere else.
- **tabshot tidies up its own windows.** Each is remembered with when it was
  last used — by a command, or by you bringing it to the front — and closed
  after an hour idle (the options page sets the minutes; 0 keeps them for
  ever). A window you have in front is never closed. A tab of tabshot's that
  you drag into a window of yours becomes yours: commands stop using it, and
  it is not closed. Windows made before an extension reload are forgotten
  with it and are yours to close.

- Coordinates are CSS pixels of the viewport. A screenshot is **downscaled
  to 800 px wide by default** — for a reader that pays per pixel (a model
  does: roughly `width × height / 750` tokens per image) that is a quarter of
  the cost of a 1600 px frame, and on a Shopify-admin-density page every
  label was still legible at that width when this default was chosen; 640 px
  was the edge. The output line says the factor: `viewport X = imageX/0.5`.
  `--width N` picks another width, `--full` keeps the viewport size — use it
  for pictures that will be published. On a HiDPI screen the capture is
  brought down to the CSS grid first, so `--full` of a 1600×900 viewport is a
  1600×900 file.
- `--zoom` saves a region at the screen's native resolution, for reading
  small targets. The output line says how to map its pixels back. The longer
  side is held to 1000 px, never below the CSS grid: an 880×1003 zoom on a 2×
  screen is an 880×1003 file, not 1760×2006 (~2.5× the tokens for whoever
  reads it, 2026-12-04). `--full` lifts the cap.
- `--shot F` on any action takes a screenshot after it, saving a round trip.
- `resize` sets the **viewport** (not the window) to exactly `W×H`.
- `type` inserts text into whatever has focus, or into what `--at` clicks
  first. On a `<select>` it picks the option the text names (label, then
  value, exact before prefix) — keys cannot do that, because a native select's
  type-ahead ignores synthetic events and its popup belongs to the OS.
  `key Enter` submits the focused form; `key Tab` moves focus.
  `--replace` selects the field's whole content first, so the text replaces
  it rather than landing at the caret — synthetic keys cannot select all, and
  emptying a filled field one Backspace at a time from wherever the click left
  the caret is not reliable.
  **A combobox's search field gets no commit.** After an insert `type` sends
  `change` and `blur` (see Limits), and a combobox closes its list and clears
  the search on blur — react-select and Headless UI both do. So a field with
  `role="combobox"`, `aria-autocomplete`, `aria-expanded` or a `list` gets the
  insert alone; type the search, then `key Enter` or click the option. A
  home-made combobox with none of these attributes needs `--no-commit`.
- `upload` hands local files to the file field or drop zone at `--at`, as
  if they had been picked in the file dialog. The dialog itself belongs to the
  OS and cannot be driven, so it is skipped: the files are read by the CLI,
  carried in the command, and assigned to the `<input type=file>` found from
  the point — the element there, the input its `<label>` controls, or the
  single file input inside the nearest of up to eight ancestors (the hidden
  input behind a drop zone; open shadow roots included). Two or more inputs
  at that level is a refusal rather than a guess. With no input near the
  point but a button there, the button is pressed and the files go to the
  field it opens the file dialog for, wherever that field is — some forms
  create it on the press and never put it in the page (measured 2026-12-26 on
  a job application form). With neither, or when the button asks for no file
  within 2 s, the files are dropped on the point as a drag from the desktop
  would be. The answer says which was used — `via input`, `via button` or
  `via drop` — and a drop is only as good as the page's drop handler, so check
  with a shot. A button that asks with `showOpenFilePicker()` is covered too;
  the page gets file handles that can be read but not written to or kept in
  IndexedDB, so an editor that saves back into the opened file cannot. A page
  that asks for a folder (`showDirectoryPicker()`) is not covered.
  Several files need an input with `multiple`; 40 MB per command together.
- `copy` puts the value of the text field at `--at` on the **clipboard** and
  prints only its length. It is for an API key or secret a site shows once, in
  a masked field: the value never goes through the daemon or the CLI, into a
  screenshot or into the recording. A site's own copy button does not do this,
  because it writes only on a real press of the mouse (measured 2026-12-19).
  A field filled by the browser or a password manager, or marked as a current
  password, card or one-time code, is refused. The clipboard is readable by
  every program on the machine, so move the value on and clear it.
- Flags come before positional arguments.

## Session recordings

Every command tabshot carries out is written down in the extension —
action, point, typed text, key, file names, error — with a picture of the tab
after it (JPEG, at most 1280 px wide). The extension's options page links to
**Recorded sessions**: a list, a player that shows the page before each action
with the click marked and the page after it, and **Download .webm**, which
records that playback into a video in the page itself. Sessions are deleted
there, one at a time or all; a **record** switch turns recording off.

- **Sessions split on silence.** A command more than 15 minutes after the
  previous one starts a new session. `tabshot session start [NAME]` starts and
  names one; `tabshot session stop` closes it.
- **One recording per caller.** Several agent sessions drive tabshot at once,
  and a single shared recording interleaved them — a six-command test came back
  with eight steps, two of them another session's clicks on another site
  (2026-10-15). The CLI walks up its parent processes to the one named
  `claude` and sends that as the caller; `TABSHOT_CALLER` overrides.
- **Nothing leaves the browser.** Recordings live in the extension's IndexedDB
  and are read only by its own page; the daemon and the CLI never see them.
  Text typed into a password, card or one-time-code field is kept as its length
  only. A page that left the allow list is recorded without its picture.
- **Storage.** About 30–60 KB a frame. Past 500 MB the oldest finished sessions
  are deleted first.
- **Recording never slows a command.** The step is written after the answer
  has gone back. All captures share one pacer, because Chrome fails a third
  `captureVisibleTab` within a second, and a `--shot` and the step's frame come
  back to back.
- It is a step-by-step film, not video of the tab: `tabCapture` would need a
  click on the icon to start and would record continuously.

## Limits

- Only what the viewport shows is captured. Full-page captures would need the
  debugger API, which is the access this tool exists to avoid.
- The tab's window must not be minimised, and must not be **completely**
  covered by other windows either: Chrome stops painting a fully occluded
  window, and `shot` then answers `Failed to capture tab: image readback
  failed` while clicks and typing still land. Another desktop is fine;
  partly visible is fine. Measured 2026-09-19 on macOS through a checkout.
  Not every covered window stops, though: on 2026-10-09 a window `open`
  had just made, at the bottom of the window stack and exactly under
  another Chrome window of the same size, gave three current frames in a
  row (a navigation and a scroll both visible). Treat that as luck, not a
  property.
- **A shot can be a stale frame.** Same cause, other symptom: three shots
  in a row showed a form with two fields empty while the page had them
  filled and rates loaded — Chrome handed back the last frame it had
  painted. If a picture contradicts the `ok` of the actions before it, make
  the window visible and shoot again before acting on the picture. An
  action's `--shot` that comes back byte-identical to the previous shot of
  the same tab now carries a `note:` saying so; it cannot tell a stale frame
  from an action that really changed nothing, so it warns rather than fails.
  With **"Capture covered windows"** on in the options, that frame — or a
  capture that failed — is taken again through the debugger
  (`Page.captureScreenshot`, attached for the one picture), and the note says
  so. From then on that tab's shots go straight to the debugger, until ten
  minutes pass without one: a covered window fails one capture and answers the
  next with an old frame, and nothing marks that frame as old (measured
  2026-12-16 on an import form: a picked option and an uploaded file looked
  missing). Chrome refuses `debugger` as an optional permission, so the manifest
  holds it; the switch is off by default and nothing uses it until it is on.
- **Another extension's frame in the page blocks the debugger.** A password
  manager shows its suggestions as an iframe of its own, and while it is there
  Chrome refuses to attach to that tab. The shot is then taken the normal way
  with a `note:` that it may be an old frame, and if that fails too the error
  says what is in the way. Leaving the field does not always remove the frame;
  moving on in the form did (2026-12-17, an e-mail field in a cloud console).
- **A tab mid-redirect is on neither host.** A navigation that hops through
  another subdomain (a sign-in bounce) leaves no tab on the domain asked for
  for a second or two. While any tab is still loading, a command waits up to
  3 s for one to appear before answering `no open tab`; `status` never waits.
- **A click can move the page to another allowed host**, and the next
  command has to name it. Partners → Manage listing → Edit lands on
  `apps.shopify.com`; asked for `partners.shopify.com` afterwards, tabshot
  said only `no open tab`, and the editor was taken for a closed window
  (2026-10-09). Now an action that carries the page elsewhere says
  `note: the page moved to <host>`, and `no open tab` names the allowed
  hosts tabshot's own window is on. A page that leaves the allow list is
  reported as having left, not where, and is not photographed.
- Synthetic events: the file dialog, mouse drags between two points, and
  `alert()` dialogs cannot be driven. Two exceptions: a native `<select>` —
  `type` picks its option by name — and file fields, which `upload` fills
  without the dialog; see above.
- Sites that require trusted input for a particular control will ignore the
  click. Most web apps do not.
- **Focus events are announced by hand.** Chrome is usually not the frontmost
  window while tabshot drives it, and a document without system focus moves
  `activeElement` on `focus()` but fires no `focus`/`focusin`. Widgets that
  open on focus then never open — measured 2026-10-15 on react-select:
  mousedown handled, its input the active element, `document.hasFocus()`
  false, no `focusin`, no list. So when a `click` or `key Tab` moves focus in
  a background document, tabshot sends `blur`/`focusout` to the old element
  and `focus`/`focusin` to the new one. And a click whose `mousedown` the page
  cancelled no longer focuses the clicked element itself: cancelling is how a
  widget says it placed focus on its own, and refocusing undid that.
- **Web components: `click`, `type` and `key` go into shadow roots**, open and
  closed (`chrome.dom.openOrClosedShadowRoot`). Until 2026-12-17 they stopped
  at the host element, so on a Shopify admin form the name fields answered
  `no editable element has focus` — and where another field still held the
  focus, the text went there with an `ok`. An iframe *inside* a shadow root is
  still not entered, and `scroll` looks for its scrollable outside the roots.
- **`type` announces a commit, not only an insert.** Measured 2026-09-18 on
  a hosted checkout (React): with `input` alone the text showed in the field
  while the page's validation reported it empty — email, last name, street
  and city, while first name, postal code and phone were accepted. So every
  insert is followed by `change`, `blur` and `focusout` as events, without
  moving focus. A form that reads the field only on a real focus change is
  still outside what synthetic events can do.
- **Sibling iframes are told apart by position.** The card fields of a
  hosted checkout are side-by-side iframes on one host; the parent reports
  the clicked iframe's exact `src` and its index among the document's
  same-host iframes, and the frame is found by the src when unique, else as
  the n-th same-host frame in frame-id order — Chrome numbers frames as it
  creates them, which for iframes written into the page together is DOM
  order. A page that inserts such iframes out of order defeats this, and
  then the old refusal returns.
- Anything on screen is in the picture — that is the point, and the reason
  the allow list is per domain.

## Security model in one paragraph

Trust is per machine: whoever can read `~/.config/tabshot/token` can drive
the allow-listed tabs, which is the same set of people who can run the CLI.
The daemon binds to loopback only. The extension asks for `activeTab`,
`tabs`, `scripting`, `storage`, `alarms`, `webNavigation`, `debugger`,
`offscreen` and `clipboardWrite` (both for `copy` alone) and host
access to exactly the allow list, plus `*.test` only behind the "Accept .test
hosts" switch; no `cookies`, no `webRequest`. That switch gives up the
per-domain limit on purpose: every `.test` site can then be photographed and
acted on, so it stays off unless the owner wants it. `debugger` is
in the manifest only because Chrome refuses it as an optional permission:
nothing attaches it unless **"Capture covered windows"** is on, and then only
for one `Page.captureScreenshot` of an allowed tab (see Limits). By
default no `<all_urls>` either, and a tab can be photographed only after you
clicked the icon on it. **"Capture without a click"** in the options is the
one exception, and it is yours to switch: it asks Chrome for `<all_urls>` —
the only other thing `captureVisibleTab` accepts — so any tab on an allowed
domain can be photographed without a click, and a move between two allowed
domains no longer ends it. Chrome then lists the extension as able to read and
change data on all websites; what it acts on is still the allow list, checked
by the extension's code rather than by Chrome. Unticking gives the access back.
`scripting` means the extension's own code can see the DOM of an allowed tab —
it is that code, not the manifest, that refuses to pass any of it on, and it
is short enough to read: `extension/background.js`.

`upload` is the one flow in the other direction: bytes from this machine into
an allow-listed page, and from there to that site. Only files named on the
command line are read — the page cannot ask for one — and what comes back is
a count. It is still a way to send a local file to a website, so whoever holds
the token can do that too, to the allow list and nowhere else.

## Licence

MIT.
