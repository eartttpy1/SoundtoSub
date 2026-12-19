# LiveSub JP-TH

Open-source, 100% client-side **BYOK (Bring Your Own Key)** Chrome Extension (Manifest V3) for real-time live subtitles & translation on **YouTube** and **Bilibili (`bilibili.com` / `bilibili.tv`)**. Supports **Japanese (`ja`)**, **Hindi (`hi`)**, **English (`en`)**, **Chinese (`zh`)**, **Korean (`ko`)**, **Thai (`th`)**, and **Auto-detect (`auto`)**.

ส่วนขยาย Chrome แบบโอเพนซอร์ส (Manifest V3) สำหรับสร้างคำบรรยายสดและแปลภาษาแบบเรียลไทม์บน **YouTube** และ **Bilibili (`bilibili.com` / `bilibili.tv`)** รองรับภาษา **ญี่ปุ่น (`ja`)**, **ฮินดี (`hi`)**, **อังกฤษ (`en`)**, **จีน (`zh`)**, **เกาหลี (`ko`)**, **ไทย (`th`)** และ **ตรวจจับอัตโนมัติ (`auto`)** โดยทำงานฝั่งผู้ใช้ 100% ด้วยระบบ **BYOK (ใช้ API Key ของตัวเอง)** ไม่ต้องมีเซิร์ฟเวอร์กลาง



## Features / ฟีเจอร์หลัก

- **100% Client-Side BYOK** — No backend server required. Currently powered by **Google Gemini (`gemini-3.5-flash-lite`)** via SSE streaming (`:streamGenerateContent?alt=sse`) using the `x-goog-api-key` header, with an extensible adapter pattern for OpenAI, Groq, and custom providers.
  - ทำงานฝั่งเบราว์เซอร์ 100% ไม่ต้องมี Backend Server เชื่อมต่อตรงไปยัง **Google Gemini (`gemini-3.5-flash-lite`)** แบบ SSE streaming พร้อมโครงสร้าง Adapter รองรับ OpenAI / Groq / Custom ในอนาคต
- **True Word-by-Word Streaming & Smooth Reveal** — Streams partial tokens over a long-lived `subtitle-stream` Port (`offscreen` -> `background` -> `content` / `popup`), segments Thai/Japanese words safely using `Intl.Segmenter` (never splits Thai floating vowels/tone marks), pins committed words via LCP diffing to prevent flicker, and paces word reveal smoothly (`Smooth Word-by-Word` or `Instant`) with an optional streaming cursor and 4.5s auto-clear.
  - สตรีมคำแปลจริงผ่าน Port `subtitle-stream` ตัดคำไทย/ญี่ปุ่นด้วย `Intl.Segmenter` (สระลอย/วรรณยุกต์ไม่ขาด) ตรึงคำเดิมด้วย LCP diff ไม่กระพริบ เลือกโหมด `Smooth Word-by-Word` หรือ `Instant` พร้อมจุดกะพริบท้ายซับและ auto-clear หลังเงียบ 4.5 วินาที
- **Lookahead Sync Delay Mode (`Off / 2s / 3s / 4s / 5s`)** — Optional broadcast-style delay buffer using Web Audio `DelayNode` (audio) and a hardware-downscaled `ImageBitmap` `FrameRingBuffer` `<canvas>` overlay (video, keeping player controls visible), while AI listens ahead with zero delay and schedules captions to match the spoken lip-sync and utterance `durationMs`.
  - โหมดหน่วงภาพและเสียง (ปิด / 2 / 3 / 4 / 5 วิ) ให้ AI ฟังเสียงล่วงหน้าแล้วค่อยปล่อยภาพ เสียง และซับไทยทีละคำให้ตรงปากพอดี (ยังคงปุ่มควบคุมวิดีโอไว้กดได้ปกติ)
- **Shadow DOM Overlay & True Fullscreen Workaround** — Isolated Shadow DOM overlay with drag-to-reposition, double-click reset, customizable colors/font/opacity/position, Devanagari/Thai/Japanese font fallbacks, and automatic `document.fullscreenElement` reparenting (with Popover API top-layer fallback for `<video>.requestFullscreen()`). Uses `WindowFullscreenManager` backed by `chrome.storage.session` to bypass Chromium's `tabCapture` fullscreen window cap and restore `normal`/`maximized` states (never shrinking user F11 fullscreen).
  - แยก UI ด้วย Shadow DOM รองรับลากย้าย/ดับเบิลคลิกรีเซ็ต และแก้ปัญหา Chrome `tabCapture` ล็อก Fullscreen ด้วย `WindowFullscreenManager` (เก็บสถานะหน้าต่างเดิมใน `chrome.storage.session` ไม่ย่อหน้าต่างถ้าผู้ใช้เปิด F11 เอง)
- **100 ms Streaming AudioWorklet + VAD + Quota Safeguards** — Resamples tab audio to 16 kHz mono Int16 PCM (`1,600 samples` / `3,200 bytes` every 100 ms), filters silence via energy-based VAD + `SilenceKeepAliveGate` (>2s keep-alive), enforces a 5s max utterance cap, disables sub-second interim polling in REST mode to protect Free Tier RPM, and applies automatic `429` `Retry-After` cooldown & inline `503` recovery.
  - แปลงเสียงเป็น 16 kHz Mono Int16 PCM ทุก 100ms กรองช่วงเงียบด้วย VAD + keep-alive มี Cooldown อัตโนมัติเมื่อติด `429` และรองรับ `503` ชั่วคราวโดยไม่เด้ง error ค้าง
- **Multi-Language Dual Subtitles, Rolling Context & Custom Glossary** — Supports `ja`, `hi`, `en`, `zh`, `ko`, `th`, and `auto` source detection, keeps the last 3 finalized sentences for continuity, and injects custom Glossary terms (e.g., anime character names like `五条悟` -> `โกะโจ ซาโตรุ`) into prompts.
  - รองรับหลายภาษาพร้อมซับคู่ (Dual Sub), เก็บบริบท 3 ประโยคล่าสุด และรองรับคลังคำศัพท์เฉพาะ (Glossary)
- **Live Telemetry & SRT Export** — Popup displays live `TTFT` (Time to First Token), total latency (`~...ms`), active `syncProfile` / `SYNC +Ns` badge, persistent error/status state, Dual Sub toggle, and `.srt` export (up to 500 finalized cues stored locally).
  - Popup แสดงค่า `TTFT`, latency รวม, สถานะ/error ล่าสุด (ไม่หายเมื่อปิดแล้วเปิด Popup ใหม่), ปุ่มสลับ Dual Sub และ Export `.srt`

---

## Privacy & Security / ความเป็นส่วนตัวและความปลอดภัย

> [!WARNING]
> **BYOK Security Notice / ข้อควรระวังเรื่อง API Key**
> - This extension is **100% client-side** and has **no backend server**.
> - Your API key is stored **strictly in `chrome.storage.local`** inside your own browser profile — never synced externally (`chrome.storage.sync` is not used) or hardcoded in the codebase.
> - Transient window fullscreen state and active tab/window IDs are stored in `chrome.storage.session` (cleared when the browser closes).
> - Captured tab audio is sent **directly from your browser to the API provider you configured** (e.g., Google Gemini API via `x-goog-api-key` header). Note that **Google AI Studio Free Tier** requests may be used by Google to improve models — use public videos only, not confidential meetings.
> - Never commit or share screenshots containing your API key.

> [!IMPORTANT]
> ส่วนขยายนี้ไม่มีเซิร์ฟเวอร์กลาง API Key ถูกเก็บไว้เฉพาะใน `chrome.storage.local` บนเครื่องของคุณเท่านั้น และข้อมูลเสียงจะถูกส่งตรงไปยังผู้ให้บริการ API ที่คุณเลือก (ควรระวังว่า Gemini Free Tier อาจนำข้อมูลไปปรับปรุงโมเดล จึงเหมาะกับคลิปสาธารณะ ไม่แนะนำสำหรับเสียงประชุมลับหรือข้อมูลส่วนตัว)

---

## Architecture / สถาปัตยกรรมระบบ

```mermaid
flowchart LR
    Tab["Tab Audio & Video (YouTube / bilibili.com / bilibili.tv)"] --> BG["Background SW (tabCapture + WindowFullscreenManager)"]
    BG -->|"INIT_AUDIO + streamId"| Off["Offscreen Doc (AudioWorklet 100ms PCM + VAD)"]
    Off -->|"16kHz PCM"| Provider["Gemini SSE Provider (Rolling Context + Glossary + 429 Cooldown)"]
    Provider -->|"SUBTITLE_STREAM_CHUNK / FINAL (Port: subtitle-stream)"| BG
    BG -->|"Port relay"| Content["Content Script (Shadow DOM + Intl.Segmenter + Reveal Queue)"]
    BG -->|"Port relay"| Popup["Popup UI (TTFT + Latency + SRT Export)"]
    Off -->|"DelayNode (0–5s)"| Speakers["audioCtx.destination (Tab stays unmuted)"]
    Content -->|"Optional canvas ring buffer (0–5s)"| Video["Video Player Overlay (Below controls)"]

    Popup <--> Local["chrome.storage.local (userSettings + subtitleHistory + captureStatus)"]
    Options["Options UI (API Key + Lang + Sync Profile + Delay + Glossary)"] <--> Local
    BG <--> Session["chrome.storage.session (pre-fullscreen window state + activeTabId)"]
```

---

## Getting an API Key / วิธีขอ API Key

1. Open [Google AI Studio — API Keys](https://aistudio.google.com/apikey) and sign in with your Google account.
2. Click **Create API key** (choose **Create API key in new project** for personal use) and copy the key (`AIza...`).
3. Open **LiveSub JP-TH** → **Options**.
4. Select **Gemini**, paste your API key into the masked field, pick your **Source/Target Language**, **Sync Speed Profile**, **Word Reveal Mode**, and optional **Lookahead Sync Delay** (`3s` recommended for lip-sync on REST Free Tier), then click **Save Settings**.

> **Free Tier Quota Note / หมายเหตุโควตาฟรี:** Typical `gemini-3.5-flash-lite` Free Tier limits are ~15 RPM / ~500 RPD per project (check live limits at [Google AI Studio Rate Limits](https://aistudio.google.com/rate-limit)), resetting daily around midnight Pacific Time (~14:00–15:00 น. เวลาไทย). Press **Stop** when not watching to conserve quota.

**ภาษาไทย:**
1. เข้า [Google AI Studio — API Keys](https://aistudio.google.com/apikey) และเข้าสู่ระบบด้วยบัญชี Google
2. กด **Create API key** แล้วคัดลอกคีย์ (`AIza...`)
3. เปิด **LiveSub JP-TH** → **Options** → เลือก **Gemini** แล้ววาง API Key
4. เลือกภาษาต้นทาง/ปลายทาง, **Sync Speed Profile**, **Word Reveal Mode**, และ **Lookahead Sync Delay** (แนะนำ `3s` เพื่อให้ซับตรงปาก) แล้วกด **Save Settings**

---

## Installation (Chrome Load Unpacked) / การติดตั้ง

### Prerequisites / สิ่งที่ต้องมี
- Node.js 22+ and npm
- Google Chrome (or a Chromium-based browser supporting Manifest V3)

### Build & Load / Build และติดตั้งลง Chrome

```bash
npm install
npm run build
```

1. Open Chrome and navigate to `chrome://extensions`.
2. Enable **Developer mode** (top-right corner).
3. Click **Load unpacked** and select the generated `dist/` folder.
4. Open a **YouTube**, **`bilibili.com`**, or **`bilibili.tv`** video tab, refresh (`F5`) if it was already open, click the **LiveSub JP-TH** icon, and press **Start Capture**.
5. Drag the subtitle box to reposition (double-click to reset). Toggle **Dual Subtitles**, view live `TTFT`/latency, or export `.srt` from the popup.

> **Lookahead Delay Tip:** When **Lookahead Sync Delay** is enabled (`2s`–`5s`), wait ~3 seconds for the initial buffer to fill; seeking or pausing resets the buffer. Protected **DRM** videos automatically disable video canvas delay without interrupting playback.

---

## Development & Testing / การพัฒนาและการทดสอบ

```bash
# Watch mode rebuilds dist/ on file changes
npm run dev

# Strict TypeScript type-checking (includes src/ and tests/)
npm run typecheck

# Run Vitest unit tests
npm test

# Production build to dist/ (copies manifest.json + builds standalone content.js & pcm-processor.js)
npm run build
```

### Project Structure / โครงสร้างโปรเจกต์

| Path | Responsibility |
| --- | --- |
| `manifest.json` | MV3 config with minimal permissions (`tabCapture`, `offscreen`, `storage`, `activeTab`) & video site matches (`bilibili.com`, `bilibili.tv`, `youtube.com`) |
| `src/types/messages.ts` | Single source of truth for messages (`SUBTITLE_STREAM_CHUNK`, `VIDEO_FULLSCREEN_CHANGED`, etc.), `UserSettings`, and `SYNC_PROFILE_CONFIG` |
| `src/background/index.ts` | Service worker (`tabCapture`, offscreen lifecycle, `subtitle-stream` Port relay, session-backed target tracking) |
| `src/background/windowFullscreen.ts` | `WindowFullscreenManager` True Fullscreen workaround persisted in `chrome.storage.session` |
| `src/offscreen/index.ts` | Web Audio pipeline (`DelayNode` lookahead, `AudioWorkletNode` 100 ms PCM, VAD, `SilenceKeepAliveGate`) |
| `src/audio/` | `pcm-processor.ts` (16 kHz Mono Int16 PCM worklet), `pcmChunker.ts`, `wav.ts`, `vad.ts`, `constants.ts` |
| `src/services/` | `geminiProvider.ts` (SSE streaming + 429 cooldown), `geminiLiveProvider.ts` (WebSocket adapter), `sseParser.ts`, `speculativeTranslator.ts`, `rollingContext.ts`, `providerFactory.ts` |
| `src/content/overlay.ts` | Shadow DOM overlay, fullscreen reparenting + Popover fallback, drag/reset, 4.5s auto-clear, cursor, flicker-free rendering |
| `src/content/wordSegmenter.ts` | Thai/JP-safe `Intl.Segmenter`, LCP word diff, speech-paced `AdaptiveRevealQueue` |
| `src/content/videoDelayer.ts` | Hardware-downscaled `ImageBitmap` `FrameRingBuffer` & `<canvas>` video delay overlay |
| `src/content/index.ts` | Content script bootstrap, Port auto-reconnect, fullscreen notification, lookahead subtitle scheduling, history persistence |
| `src/popup/` | Popup UI (Start/Stop, `TTFT`/latency pills, Dual Sub toggle, persistent status/error, `.srt` exporter) |
| `src/options/` | Settings page (masked API key, multi-language select, Sync Profile, Word Reveal Mode, Lookahead Delay, style preview, Glossary) |
| `tests/` | Vitest unit tests (`messages`, `srtExporter`, `rollingContext`, `windowFullscreen`, `realtimeSync`, `streaming`, `lookaheadDelay`) |
| `.github/workflows/` | GitHub Actions CI & tag-based `.zip` release workflow |

---

## License / สัญญาอนุญาต

Released under the [MIT License](./LICENSE).
