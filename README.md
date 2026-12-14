# DhwaniFlow

DhwaniFlow is a Windows-first Electron desktop application for recording Hindi-English (Hinglish) speech, transcribing it through Gnani Prisma v3.0, and pasting the result into the currently focused application. Built on [OpenWhispr](https://github.com/OpenWhispr/openwhispr) (MIT). See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Current release status

Release verification is in progress. A successful renderer build does not establish that a Windows installer, global shortcuts, or native paste work on a clean machine. Do not distribute an installer until all Windows checks in [the manual test guide](docs/manual-test.md) have passed.

## Getting started

- **Platform:** Windows 10/11 x64.
- **First launch:** Grant microphone permission, save a Gnani API key, and confirm your dictation shortcut.
- **Default shortcut:** `Control+Space` with push-to-talk enabled (hold to speak, release to transcribe). Tap-to-toggle mode is available in **Settings → Hotkeys**. Always verify the active shortcut shown in Settings, as OS or app conflicts can reject a binding.
- **API key & test button:** Saving a key requires OS-backed secure storage (Windows Credential Manager / Electron `safeStorage`); saving fails if secure storage is unavailable. The **Test** button validates key format locally and does not contact Gnani—authentication is verified on actual transcription.

> **Note:** DhwaniFlow is a native desktop application, not a standalone web app. Do not open the Vite dev URL (`http://127.0.0.1:5183`) in a regular browser—the UI requires `window.electronAPI` injected by Electron's `preload.js`.

## Recording, transcription, and privacy

- **Audio pipeline:** The renderer captures audio via `MediaRecorder` and encodes it to **16 kHz, mono, 16-bit PCM WAV**. The main process validates the WAV container and sends requests to `https://api.vachana.ai/stt/v3`.
- **Reliability & limits:**
  - Requests are serialized through a single-flight FIFO queue with bounded pending work.
  - HTTP `429` responses receive one retry using `Retry-After` when valid (capped at 10 seconds), or a jittered delay otherwise.
  - HTTP redirects are rejected. Request timeouts include reading the response body.
  - Recordings longer than **28 seconds** are split into chunks (preferring silence near the boundary; hard cuts include overlap). Total recording duration is capped at approximately **2 minutes**.
  - Cancelling an active recording or upload suppresses any late transcript delivery. There is no live streaming transcript.
- **Privacy & local data:**
  - Audio is held in memory only for capture and transcription and is not intentionally written to disk; references are released after processing or cancellation (JavaScript GC and OS crash dumps prevent a guarantee of immediate secure erasure).
  - Dictionary entries, snippets, settings, and optional transcription history are stored locally in SQLite. Disabling history prevents new transcripts from being saved; retention expiry runs at startup, periodically, and after saves.
  - **Delete All App Data** requires confirmation and clears local database tables, browser storage, settings, and saved credentials.

## Features and scope

- **Custom dictionary:** Saved terms are sent as keyterms alongside a bounded developer vocabulary. Keyterms are recognition hints, not an accuracy guarantee.
- **Snippets:** Expand configured trigger phrases in returned dictation text.
- **Configurable preferences:** Microphone selection, push-to-talk vs. toggle mode, clipboard behavior, local history retention, floating pill auto-hide, and post-capture latency badge.
- **Native paste:** Uses `windows-fast-paste.exe` when available with platform fallbacks. Elevated (Administrator) target windows may block synthetic paste. Clipboard restoration is awaited and failures are reported.
- **Voice commands (opt-in Windows preview):** Disabled by default. When enabled, a deterministic fixed grammar selects bounded window/media/edit actions with a confirmation delay and `Escape` cancellation; negated commands are rejected. Native focus and OS permissions still apply.
- **Out of scope:** Notes, file uploads, accounts, billing, meetings, AI agents, and alternative speech providers are not part of DhwaniFlow.

## Latency and benchmark evidence

Historical single-speaker benchmarks measured roughly **4–5.5 seconds** median per clip for the Gnani API call alone (excluding capture time) and do not establish interactive end-to-end latency. The in-app latency badge measures processing elapsed time after capture stops; local fake-server E2E runs do not reflect production network or API latency.

See [benchmark methodology](docs/benchmark-methodology.md) and the reports under `benchmark/results`. Raw results include SHA-256 manifests, though historical provider configuration, original recording provenance, and unpublished audio cannot be reconstructed completely from those files.

## Development setup

**Prerequisites:** Node.js `>=24` and `npm ci` (using the versions pinned in `package-lock.json`).

### Running in development

**Option 1 — Single command:**

```powershell
npm run dev
```

**Option 2 — Two terminals:**

```powershell
# Terminal 1: start the Vite renderer
npm run dev:renderer

# Terminal 2: start Electron once Vite is listening on 127.0.0.1:5183
$env:NODE_ENV = "development"; node scripts/run-electron.js --dev
```

For isolated speech tests only, `GNANI_API_URL` accepts a loopback endpoint when running unpackaged in `development` or `test`. Packaged builds ignore this override and pin `https://api.vachana.ai/stt/v3`. Never use a real API key against a test server.

## Verification and packaging

### Automated checks

| Command | Purpose |
|---|---|
| `npm run test:ci` | Runs `typecheck`, `lint`, `benchmark:test`, 158 retained unit/integration suites, IPC surface check, build-config check, and release hygiene check. |
| `npm run test:e2e-dictation` | Launches the real Electron app against a local fake Gnani server via CDP and verifies onboarding, hotkeys, dictation cycles, command mode, error cases, and restart persistence. |
| `npm run build:renderer` | Builds the Vite production renderer bundle into `src/dist`. |

### Windows packaging

- **Local unsigned build:** `npm run dist:win` first builds both Windows native helpers (`windows-key-listener.exe` and `windows-fast-paste.exe`) using a Visual Studio Developer terminal or x64 MinGW/LLVM C compiler—or uses `DHWANIFLOW_NATIVE_ARTIFACT_DIR` containing the binaries and a verified `windows-helpers.json` manifest. It fails if valid helpers cannot be produced and never downloads third-party binaries.
- **Signed release build:** `npm run dist:win:release` requires `WINDOWS_SIGNING_CERTIFICATE` and `WINDOWS_SIGNING_PASSWORD`, verifies trusted executable signatures, and runs `npm run test:release:win` against the packaged app before publishing.

## Additional documentation

- [Architecture](docs/architecture.md)
- [Manual Test Guide](docs/manual-test.md)
- [Known Gaps](docs/known-gaps.md)
- [Benchmark Methodology](docs/benchmark-methodology.md)

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
