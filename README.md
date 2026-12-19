# LiveSub JP-TH

Open-source, 100% client-side **BYOK (Bring Your Own Key)** Chrome Extension (Manifest V3) for real-time **Japanese to Thai (JP -> TH)** live subtitles on YouTube and Bilibili (`bilibili.com` / `bilibili.tv`).

ส่วนขยาย Chrome แบบโอเพนซอร์ส (Manifest V3) สำหรับสร้างคำบรรยายสดและแปลภาษา **ญี่ปุ่นเป็นไทย (JP -> TH)** แบบเรียลไทม์บน YouTube และ Bilibili (`bilibili.com` / `bilibili.tv`) โดยทำงานฝั่งผู้ใช้ 100% ด้วยระบบ **BYOK (ใช้ API Key ของตัวเอง)** ไม่ต้องมีเซิร์ฟเวอร์กลาง

---

## Features / ฟีเจอร์หลัก

- **100% Client-Side BYOK** — No backend server required; connect directly to your chosen AI provider (Gemini ready, extensible adapter pattern for OpenAI, Groq, and custom endpoints).
  - ทำงานฝั่งเบราว์เซอร์ 100% ไม่ต้องรัน Backend Server เชื่อมต่อตรงไปยังผู้ให้บริการ AI ที่คุณเลือก
- **Real-Time JP -> TH Dual Subtitles** — Shows Japanese source text on top and Thai translation below, with clear styling differences between interim and final cues.
  - แสดงซับไตเติลสองภาษาแบบเรียลไทม์ (ญี่ปุ่นด้านบน / ไทยด้านล่าง) พร้อมแยกสไตล์ระหว่างข้อความชั่วคราว (Interim) และข้อความสมบูรณ์ (Final)
- **Shadow DOM & Fullscreen Overlay** — Isolated subtitle UI rendered inside a Shadow DOM that stays visible during fullscreen playback on YouTube and Bilibili, with drag-to-reposition and customizable styling.
  - แยก UI ด้วย Shadow DOM ไม่ชนกับ CSS ของเว็บไซต์ รองรับโหมด Fullscreen พร้อมลากปรับตำแหน่งและปรับแต่งสี/ขนาดฟอนต์ได้
- **AudioWorklet + Voice Activity Detection (VAD)** — Resamples tab audio to 16 kHz mono PCM in an Offscreen Document and only sends speech segments to reduce API usage and latency. Keeps tab audio routed to `audioCtx.destination` so video sound is never muted.
  - ประมวลผลเสียงด้วย AudioWorklet (16 kHz Mono PCM) และตรวจจับเสียงพูดด้วย VAD เพื่อส่งเฉพาะช่วงที่มีคนพูด ลดค่าใช้จ่ายและความหน่วง โดยไม่ปิดเสียงแท็บต้นทาง
- **Rolling Context Buffer & Custom Glossary** — Keeps recent sentences for translation context and injects custom terminology (e.g., anime character names like `五条悟` -> `โกะโจ ซาโตรุ`) into the prompt.
  - เก็บบริบทประโยคล่าสุดเพื่อให้แปลต่อเนื่องเป็นธรรมชาติ และรองรับคลังคำศัพท์เฉพาะ (Glossary)
- **SRT Export** — Export finalized subtitle history directly to `.srt` (single or dual subtitle format) from the extension popup.
  - ส่งออกประวัติซับไตเติลที่แปลเสร็จแล้วเป็นไฟล์ `.srt` ได้ทันทีจากหน้า Popup

---

## Privacy & Security / ความเป็นส่วนตัวและความปลอดภัย

> [!WARNING]
> **BYOK Security Notice / ข้อควรระวังเรื่อง API Key**
> - This extension is **100% client-side** and has **no backend server**.
> - Your API key is stored **strictly in `chrome.storage.local`** inside your own browser profile — never synced externally or hardcoded in the codebase.
> - Captured tab audio is sent **directly from your browser to the API provider you configured** (e.g., Google Gemini API). Review your provider's privacy policy and billing limits before use.
> - Never commit or share screenshots containing your API key.

> [!IMPORTANT]
> ส่วนขยายนี้ไม่มีเซิร์ฟเวอร์กลาง API Key ของคุณจะถูกเก็บไว้ใน `chrome.storage.local` ภายในเบราว์เซอร์ของคุณเท่านั้น และข้อมูลเสียงจากแท็บจะถูกส่งตรงจากเบราว์เซอร์ไปยังผู้ให้บริการ API ที่คุณเลือกใช้โดยตรง

---

## Architecture / สถาปัตยกรรมระบบ

```mermaid
flowchart LR
    Tab["Tab Audio (YouTube / Bilibili)"] --> BG["Background Service Worker (tabCapture)"]
    BG -->|"INIT_AUDIO + streamId"| Off["Offscreen Document (AudioWorklet + VAD)"]
    Off -->|"16kHz PCM speech segments"| Adapter["Provider Adapter (Gemini / OpenAI / Groq / Custom)"]
    Adapter -->|"SUBTITLE_INTERIM / SUBTITLE_FINAL"| BG
    BG --> Content["Content Script (Shadow DOM Overlay)"]
    Off -->|"Direct audio output"| Speakers["audioCtx.destination (Tab stays unmuted)"]

    Popup["Popup UI (Controls + SRT Export)"] <--> Storage["chrome.storage.local (userSettings + subtitleHistory)"]
    Options["Options UI (API Key + Style + Glossary)"] <--> Storage
    Storage <--> BG
    Storage <--> Content
```

---

## Getting an API Key / วิธีขอ API Key

1. Open [Google AI Studio](https://aistudio.google.com/apikey) and sign in with your Google account.
2. Click **Create API key** and copy the generated key.
3. Open the **LiveSub JP-TH** extension **Options** page.
4. Select **Gemini** as the provider, paste your API key into the masked input field, configure your glossary or subtitle style if desired, and click **Save**.

**ภาษาไทย:**
1. เข้าไปที่ [Google AI Studio](https://aistudio.google.com/apikey) และเข้าสู่ระบบด้วยบัญชี Google
2. กด **Create API key** แล้วคัดลอกคีย์ที่ได้
3. เปิดหน้า **Options** ของส่วนขยาย LiveSub JP-TH
4. เลือกผู้ให้บริการเป็น **Gemini** วาง API Key ของคุณ (เก็บใน `chrome.storage.local` เท่านั้น) ปรับแต่ง Glossary หรือสไตล์ซับไตเติลตามต้องการ แล้วกด **Save**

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
2. Enable **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked** and select the generated `dist/` folder.
4. Open a YouTube or Bilibili video tab, click the **LiveSub JP-TH** extension icon, and press **Start**.

**ภาษาไทย:**
1. รัน `npm install` และ `npm run build` เพื่อสร้างโฟลเดอร์ `dist/`
2. เปิดหน้า `chrome://extensions` ใน Chrome และเปิด **Developer mode** (มุมขวาบน)
3. กด **Load unpacked** แล้วเลือกโฟลเดอร์ `dist/`
4. เปิดวิดีโอบน YouTube หรือ Bilibili คลิกไอคอน **LiveSub JP-TH** แล้วกด **Start**

---

## Development & Testing / การพัฒนาและการทดสอบ

```bash
# Watch mode rebuilds dist/ on file changes
npm run dev

# Strict TypeScript type-checking
npm run typecheck

# Run Vitest unit tests
npm test

# Production build to dist/
npm run build
```

### Project Structure / โครงสร้างโปรเจกต์

| Path | Responsibility |
| --- | --- |
| `manifest.json` | Chrome Extension Manifest V3 configuration |
| `src/types/messages.ts` | Shared message schemas, settings types, and type guard |
| `src/background/` | Service worker (`tabCapture`, offscreen lifecycle, message routing) |
| `src/offscreen/` | Offscreen document hosting the Web Audio pipeline |
| `src/audio/` | `AudioWorklet` 16 kHz PCM processor and Voice Activity Detection (VAD) |
| `src/services/` | Provider adapter interface, Gemini provider, factory, rolling context buffer |
| `src/content/` | Shadow DOM subtitle overlay with fullscreen & drag support |
| `src/popup/` | Extension popup controls and `.srt` exporter |
| `src/options/` | Settings page (BYOK API key, provider, style preview, glossary) |
| `tests/` | Vitest unit tests |
| `.github/workflows/` | GitHub Actions CI & tag-based release workflow |

---

## License / สัญญาอนุญาต

Released under the [MIT License](./LICENSE).
