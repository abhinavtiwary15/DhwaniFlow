# DhwaniFlow — Local-First Open-Source Skydive Agent & Voice Dictation

DhwaniFlow is an independent, **100% local-first, open-source** desktop voice-to-action computer-use agent and voice dictation app for Windows. Inspired by OpenAI Skydive and open-source alternatives (`ZeroDrag`, `divemakeup`, `opensky`, `openSkydive`, `OpenUltron`), it runs **without any cloud API keys, accounts, or proprietary speech services**.

## Key Capabilities

- **Zero API Keys (`whisper.cpp` Local STT):**
  - Captures audio via `MediaRecorder` → 16 kHz mono 16-bit PCM WAV and transcribes locally using `whisper-cli.exe` (`whisper.cpp`) and GGML models (`tiny`, `base-q5_1`, `small-q5_1`, `medium-q5_0`) stored in `%APPDATA%/DhwaniFlow/models`.
  - Audio stays in memory and temporary WAV files are deleted immediately after each chunk.
- **Skydive Local Computer-Use Agent (Ollama / LM Studio):**
  - Auto-discovers local **Ollama** (`http://127.0.0.1:11434`) and **LM Studio** (`http://127.0.0.1:1234`) Vision-Language Models (`qwen2.5vl`, `ui-tars`, `llama3.2-vision`, `gemma3`).
  - **Hybrid Screen Perception:** Combines a downscaled screen capture with a numbered **Windows UI Automation (UIA)** element tree (`[#1] Button "Save"`) so local VLMs target controls deterministically.
  - **Local Fast-Path Tier (`<50 ms`):** Deterministic commands (open apps, snap/minimize/maximize windows, volume, media, browser tabs, copy/paste/scroll) execute locally without a VLM round-trip.
- **Safety-First Guardrails:**
  - **Read-Only Tutor Mode (Default):** Highlights suggested actions without executing mouse/keyboard input until switched to **Active Desktop Control** in Settings.
  - **Privacy Redaction:** Automatically masks `IsPassword` fields and halts capture on lock screens, UAC prompts, and password managers.
  - **Instant Kill-Switch:** Aborts immediately on `Escape` or physical mouse movement.
- **Voice Dictation & Productivity:**
  - Global push-to-talk / tap-to-toggle dictation (`Control+Space` default) with native paste (`windows-fast-paste.exe`), custom dictionary keyterm biasing, snippets, and local SQLite history.

## Getting Started

1. **Prerequisites:** Node.js `>=24`, `npm ci`, and (for Skydive Agent mode) [Ollama](https://ollama.com) or LM Studio with a local vision model such as `ollama pull qwen2.5vl:7b`.
2. **Run in development:**

```powershell
npm run dev
```

*(Or in two terminals: `npm run dev:renderer`, then `$env:NODE_ENV = "development"; node scripts/run-electron.js --dev`)*

3. **First launch:** Grant microphone permission, download a local Whisper model in onboarding (or **Settings → Speech**), and confirm your shortcut.

## Verification

| Command | Purpose |
|---|---|
| `npm run test:ci` | Runs `typecheck`, `lint`, `benchmark:test`, retained unit/integration suites (STT, UIA observer, safety policy, agent loop), IPC surface check, build-config check, and release hygiene check. |
| `npm run test:e2e-dictation` | Launches the real Electron app via CDP against a local fake `whisper-cli` and fake Ollama VLM server to verify dictation, command mode, Skydive agent execution, and restart persistence. |
| `npm run build:renderer` | Builds the production Vite bundle into `src/dist`. |

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
