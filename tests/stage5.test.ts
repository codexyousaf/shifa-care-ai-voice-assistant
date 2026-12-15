import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import {
  downsampleBuffer,
  float32ToPcm16Base64,
  mapMicrophoneError,
  pcm16Base64ToFloat32,
} from "../lib/audio.ts";
import {
  LIVE_TOOLS,
  attachGeminiLiveWebSocket,
  buildVoiceReceptionistPrompt,
  executeLiveToolCalls,
} from "../lib/geminiLive.ts";

describe("Stage 5: audio processing and microphone error mapping", () => {
  it("encodes and decodes 16-bit PCM base64 accurately and downsamples to 16kHz", () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const b64 = float32ToPcm16Base64(samples);
    const decoded = pcm16Base64ToFloat32(b64);

    assert.equal(decoded.length, samples.length);
    assert.ok(Math.abs(decoded[1] - 0.5) < 0.001);
    assert.ok(Math.abs(decoded[2] + 0.5) < 0.001);

    const input48k = new Float32Array(480);
    input48k.fill(0.25);
    const output16k = downsampleBuffer(input48k, 48000, 16000);
    assert.equal(output16k.length, 160);
    assert.ok(Math.abs(output16k[0] - 0.25) < 0.0001);
  });

  it("maps microphone permission and hardware errors into patient-friendly messages", () => {
    const denied = Object.assign(new Error("Denied"), { name: "NotAllowedError" });
    const notFound = Object.assign(new Error("None"), { name: "NotFoundError" });
    const busy = Object.assign(new Error("Busy"), { name: "NotReadableError" });

    assert.ok(mapMicrophoneError(denied).toLowerCase().includes("permission was denied"));
    assert.ok(mapMicrophoneError(notFound).toLowerCase().includes("no microphone was detected"));
    assert.ok(mapMicrophoneError(busy).toLowerCase().includes("busy"));
  });
});

describe("Stage 5: Gemini Live prompt, function calling, emergency block, and WebSocket auth", () => {
  let httpServer: http.Server;
  let wsPort = 0;
  const originalSecret = process.env.VOICE_TOKEN_SECRET;

  before(async () => {
    process.env.VOICE_TOKEN_SECRET = crypto.randomBytes(32).toString("hex");
    httpServer = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    attachGeminiLiveWebSocket(httpServer);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => {
        wsPort = (httpServer.address() as AddressInfo).port;
        resolve();
      });
    });
  });

  after(async () => {
    if (originalSecret === undefined) delete process.env.VOICE_TOKEN_SECRET;
    else process.env.VOICE_TOKEN_SECRET = originalSecret;
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("builds voice prompt from single-source clinic config and exposes all 5 tools", () => {
    const prompt = buildVoiceReceptionistPrompt();
    assert.ok(prompt.includes("ShifaCare Voice Receptionist"));
    assert.ok(prompt.includes("Dr. Nadia Rehman"));
    assert.ok(prompt.includes("Dr. Kashif Mir"));
    assert.ok(prompt.includes("Dr. Amna Farooq"));
    assert.ok(prompt.includes("1122"));

    assert.deepEqual(
      LIVE_TOOLS.map((t) => t.name),
      [
        "get_my_appointments",
        "get_available_slots",
        "propose_booking",
        "confirm_booking",
        "cancel_booking",
      ],
    );
  });

  it("executes valid tools using verified patient token, blocks booking on emergency, and rejects unknown tools", async () => {
    let seenToken = "";
    const { functionResponses, events } = await executeLiveToolCalls(
      [
        {
          id: "call-1",
          name: "confirm_booking",
          args: { proposal_id: "prop-1", patient_id: "spoofed-other-patient" },
        },
        {
          id: "call-2",
          name: "hack_database",
          args: {},
        },
      ],
      "bilal",
      { emergencyActive: false },
      async (name, _args, token) => {
        seenToken = token;
        assert.equal(name, "confirm_booking");
        return "Saved. Appointment confirmed.";
      },
    );

    assert.equal(seenToken, "bilal");
    assert.equal(functionResponses.length, 2);
    assert.equal(functionResponses[0].id, "call-1");
    assert.equal(functionResponses[0].response.result, "Saved. Appointment confirmed.");
    assert.equal(events[0].appointmentsChanged, true);
    assert.ok(functionResponses[1].response.result.includes("Unknown tool"));

    // Emergency safeguard blocks booking tools
    let runnerCalled = false;
    const emergencyBlocked = await executeLiveToolCalls(
      [{ id: "call-3", name: "propose_booking", args: { kind: "BOOK", date: "2026-12-18", time: "11:00" } }],
      "bilal",
      { emergencyActive: true },
      async () => {
        runnerCalled = true;
        return "should not run";
      },
    );
    assert.equal(runnerCalled, false);
    assert.ok(emergencyBlocked.functionResponses[0].response.result.includes("1122"));
  });

  it("rejects WebSocket /api/voice/live connection when voiceToken is invalid or expired", async () => {
    const messages: Array<Record<string, unknown>> = [];
    const closeCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/api/voice/live?token=invalid-token`);
      ws.on("message", (raw) => {
        messages.push(JSON.parse(raw.toString()));
      });
      ws.on("close", (code) => {
        resolve(code);
      });
    });

    assert.equal(closeCode, 4401);
    assert.equal(messages[0]?.type, "error");
    assert.equal(messages[0]?.code, "SESSION_EXPIRED");
  });
});
