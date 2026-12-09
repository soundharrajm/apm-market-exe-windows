# API Market — Node.js Request Routing

These are the only files changed to move actual HTTP request-sending from
Chromium's sandboxed renderer fetch() into the Electron app's Node.js
main process. The React UI, Electron packaging, and every feature already
built are otherwise completely unchanged — this only affects *where the
network request executes*, not what the app looks like or how it's used.

## Folder structure (mirrors the real project — copy into place at the same paths)

```
electron/
  main.js       — NEW: send-http-request IPC handler (the actual Node.js request sender)
  preload.js    — exposes sendRequest() to the renderer via contextBridge

src/
  App.jsx                        — sendReq() now calls window.electronAPI.sendRequest()
  components/
    CollectionRunner.jsx         — same, for Collection Runner's per-request sends
    InlineCsvRunner.jsx          — same, for CSV Run's per-row sends
    ResponseViewer.jsx           — unrelated fix: Code tab (fetch/axios/curl/python
                                    snippets) now generates client-side, no network
                                    call at all (was broken in Electron before this)
```

## Why this change

Before: requests sent from the Electron app went through Chromium's `fetch()`
in the renderer — which enforces the Fetch spec's forbidden-header rules
(Origin, Referer can never be set directly by a script). That's why
earlier code needed an `x-override-origin`/`x-override-referer` workaround,
translating those into different header names and promoting them at the
network layer via `onBeforeSendHeaders`.

After: the request runs in `electron/main.js` via Node's own global `fetch`
(Electron 28 bundles Node 18+, which has it via `undici`). Verified directly
against a real local server: Node's fetch sends custom Origin/Referer with
zero restriction, so the whole override-header workaround is gone — those
headers just go through directly now, like any other header.

One thing that did NOT change: credentials embedded in a URL
(`https://user:pass@host`) are still stripped and converted to a Basic
Authorization header. That's a WHATWG fetch-spec rule enforced by `undici`
too, not a browser-specific restriction — moving to Node doesn't remove it.

## Verified

- Headers pass through completely unmodified (tested with custom headers,
  Authorization, Content-Type — all arrived byte-for-byte identical, only
  header *names* got lowercased on the wire, which is normal HTTP behavior
  and not something this change caused).
- Origin/Referer set directly, no override-header translation needed.
- Embedded URL credentials correctly convert to a matching Basic auth header.
