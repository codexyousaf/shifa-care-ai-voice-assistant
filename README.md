# ShifaCare AI — Clinic Receptionist (Gemini & Gemini Live API)

ShifaCare AI provides both a text receptionist (`/api/chat`) and a real-time two-way voice receptionist (`/api/voice/session` + WebSocket `/api/voice/live`) powered natively by Google's Gemini API and Gemini Live API (`gemini-4-live`).

## Architecture

- **Server-side Gemini & Live API (`lib/gemini.ts`, `lib/voiceSession.ts`, `lib/geminiLive.ts`)**:
  - `GEMINI_API_KEY` stays strictly on the server.
  - `POST /api/voice/session` authenticates the caller (Supabase `/auth/v1/user` in production, or mock patient identity when `MOCK=true`), mints a single-use Google Gemini Live ephemeral credential via `authTokens.create`, and wraps the session inside an AES-256-GCM `voiceToken` (`lib/voiceToken.ts`).
  - WebSocket `/api/voice/live` validates `voiceToken`, connects to `gemini-4-live`, streams 16 kHz PCM audio from the browser and 24 kHz PCM audio back, enforces `lib/emergency.ts` safety checks on spoken transcripts, and executes all 5 booking tools (`get_my_appointments`, `get_available_slots`, `propose_booking`, `confirm_booking`, `cancel_booking`) through `lib/voiceTools.ts` and `lib/backend.ts`.
- **Browser Audio & UI (`lib/audio.ts`, `src/App.tsx`)**:
  - Captures microphone input at 16 kHz PCM (`MediaDevices.getUserMedia` + Web Audio API), schedules gapless 24 kHz PCM playback, handles barge-in interruptions, and renders live transcripts and states (`DISCONNECTED`, `CONNECTING`, `LISTENING`, `SPEAKING`, `PROCESSING`, `ERROR`).

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and set `GEMINI_API_KEY` (plus `VOICE_TOKEN_SECRET`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `BACKEND_BASE_URL` when connecting the production backend with `MOCK=false`).
3. Run tests:
   ```bash
   npm test
   ```
4. Start the development server:
   ```bash
   npm run dev
   ```
