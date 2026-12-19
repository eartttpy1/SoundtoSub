# Project Rules: Open-Source Live Caption & Translation Extension (JP -> TH)

## Core Architecture & Constraints
- Platform: Chrome Extension Manifest V3 (TypeScript + Vite).
- Model: 100% Client-Side BYOK (Bring Your Own Key). NO backend server required.
- Security: NEVER hardcode API keys, tokens, or personal credentials. Store user API keys strictly in `chrome.storage.local` only.
- Audio Capture: Use `chrome.tabCapture.getMediaStreamId` in `background` and process audio strictly inside `offscreen.html` (never use DOM/Audio APIs in Service Worker). Always route audio back to `audioCtx.destination` so the tab is not muted.
- UI Isolation: All injected subtitle UI in `src/content/` MUST be rendered inside a Shadow DOM and handle `fullscreenchange` events so subtitles remain visible in fullscreen video players (e.g., Bilibili, YouTube).

## Shared Contract & File Ownership
- `src/types/messages.ts` is the single source of truth for all `chrome.runtime` / `chrome.tabs` messages. Do NOT break existing message schemas without updating all consumers.
- Keep modules strictly separated:
  - Core/Background: `manifest.json`, `src/background/`, `src/types/`
  - Audio/AI: `src/offscreen/`, `src/audio/`, `src/services/`
  - UI/Overlay: `src/content/`, `src/popup/`, `src/options/`
  - QA/Docs: `tests/`, `README.md`, `.github/`

## Verification Standard
- Every task must end with `npm run typecheck` and `npm run build` passing with zero errors.