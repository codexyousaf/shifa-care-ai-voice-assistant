import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { issueVoiceToken, openVoiceToken } from "../lib/voiceToken.ts";
import { createEphemeralLiveToken, createVoiceSession } from "../lib/voiceSession.ts";
import { runTool } from "../lib/voiceTools.ts";
import { createApp } from "../server.ts";

const TEST_SECRET = crypto.randomBytes(32).toString("hex");

describe("Stage 4: voiceToken AES-256-GCM", () => {
  const originalSecret = process.env.VOICE_TOKEN_SECRET;

  after(() => {
    if (originalSecret === undefined) delete process.env.VOICE_TOKEN_SECRET;
    else process.env.VOICE_TOKEN_SECRET = originalSecret;
  });

  it("throws a clear error if VOICE_TOKEN_SECRET is not 64 hex chars", () => {
    process.env.VOICE_TOKEN_SECRET = "too-short";
    assert.throws(() => issueVoiceToken("tok", "u1"), /64-character hex/i);
  });

  it("round-trips valid tokens with optional liveToken and rejects tampered or expired tokens", () => {
    process.env.VOICE_TOKEN_SECRET = TEST_SECRET;
    const token = issueVoiceToken("supabase-jwt-abc", "user-42", 900);
    assert.deepEqual(openVoiceToken(token), {
      accessToken: "supabase-jwt-abc",
      userId: "user-42",
    });

    const withLive = issueVoiceToken("bilal", "mock:bilal", 900, "auth_tokens/eph-123");
    assert.deepEqual(openVoiceToken(withLive), {
      accessToken: "bilal",
      userId: "mock:bilal",
      liveToken: "auth_tokens/eph-123",
    });

    const buf = Buffer.from(token, "base64url");
    buf[buf.length - 1] ^= 0xff;
    assert.equal(openVoiceToken(buf.toString("base64url")), null);

    assert.equal(openVoiceToken("not-a-valid-token"), null);

    const expired = issueVoiceToken("supabase-jwt-abc", "user-42", -1);
    assert.equal(openVoiceToken(expired), null);
  });
});

describe("Stage 4: Gemini Live session credentials and backend voiceTools", () => {
  let server: Server;
  let baseUrl = "";
  const originalFetch = globalThis.fetch;
  const originalSecret = process.env.VOICE_TOKEN_SECRET;
  const originalGeminiKey = process.env.GEMINI_API_KEY;
  const originalBackend = process.env.BACKEND_BASE_URL;
  const originalSupaUrl = process.env.SUPABASE_URL;
  const originalSupaKey = process.env.SUPABASE_ANON_KEY;
  const originalMock = process.env.MOCK;

  before(async () => {
    const app = createApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    globalThis.fetch = originalFetch;
    if (originalSecret === undefined) delete process.env.VOICE_TOKEN_SECRET;
    else process.env.VOICE_TOKEN_SECRET = originalSecret;
    if (originalGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalGeminiKey;
    if (originalBackend === undefined) delete process.env.BACKEND_BASE_URL;
    else process.env.BACKEND_BASE_URL = originalBackend;
    if (originalSupaUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalSupaUrl;
    if (originalSupaKey === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = originalSupaKey;
    if (originalMock === undefined) delete process.env.MOCK;
    else process.env.MOCK = originalMock;

    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("creates single-use Gemini Live ephemeral credentials without exposing GEMINI_API_KEY", async () => {
    process.env.VOICE_TOKEN_SECRET = TEST_SECRET;
    process.env.GEMINI_API_KEY = "super-secret-gemini-key";
    process.env.MOCK = "true";
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;

    let capturedUses = 0;
    const eph = await createEphemeralLiveToken(900, {
      createToken: async (opts) => {
        capturedUses = opts.uses;
        return { name: "auth_tokens/mock-ephemeral-xyz" };
      },
    });
    assert.equal(capturedUses, 1);
    assert.equal(eph.tokenName, "auth_tokens/mock-ephemeral-xyz");

    const sessionRes = await createVoiceSession("bilal", {
      createToken: async () => ({ name: "auth_tokens/mock-ephemeral-xyz" }),
    });
    assert.equal(sessionRes.ok, true);
    if (sessionRes.ok) {
      assert.equal(sessionRes.data.wsPath, "/api/voice/live");
      assert.equal(sessionRes.data.model, "gemini-4-live");
      assert.equal(JSON.stringify(sessionRes.data).includes("super-secret-gemini-key"), false);
      const opened = openVoiceToken(sessionRes.data.voiceToken);
      assert.deepEqual(opened, {
        accessToken: "bilal",
        userId: "mock:bilal",
        liveToken: "auth_tokens/mock-ephemeral-xyz",
      });
    }
  });

  it("verifies Supabase user in POST /api/voice/session when Supabase is configured", async () => {
    process.env.VOICE_TOKEN_SECRET = TEST_SECRET;
    process.env.SUPABASE_URL = "https://demo.supabase.co";
    process.env.SUPABASE_ANON_KEY = "anon-key-xyz";
    delete process.env.GEMINI_API_KEY;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) {
        return originalFetch(input, init);
      }
      if (url === "https://demo.supabase.co/auth/v1/user") {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (headers.Authorization === "Bearer valid-supa-jwt" && headers.apikey === "anon-key-xyz") {
          return new Response(JSON.stringify({ id: "user-bilal-1" }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const missingAuth = await originalFetch(`${baseUrl}/api/voice/session`, {
      method: "POST",
    });
    assert.equal(missingAuth.status, 401);

    const bad = await originalFetch(`${baseUrl}/api/voice/session`, {
      method: "POST",
      headers: { Authorization: "Bearer bad-jwt" },
    });
    assert.equal(bad.status, 401);

    // Valid user but missing GEMINI_API_KEY fails cleanly with 500
    const noGeminiKey = await originalFetch(`${baseUrl}/api/voice/session`, {
      method: "POST",
      headers: { Authorization: "Bearer valid-supa-jwt" },
    });
    assert.equal(noGeminiKey.status, 500);
    const errBody = (await noGeminiKey.json()) as { error: string };
    assert.ok(errBody.error.includes("GEMINI_API_KEY"));
  });

  it("executes get_my_appointments, propose_booking, confirm_booking, and cancel_booking in runTool", async () => {
    process.env.BACKEND_BASE_URL = "http://mock-backend.local";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "http://mock-backend.local/api/appointments/me") {
        return new Response(
          JSON.stringify({
            appointments: [
              {
                id: "apt-7",
                doctor: "Dr. Nadia Rehman",
                date: "2026-12-17",
                time: "11:00",
                status: "BOOKED",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "http://mock-backend.local/api/doctors") {
        return new Response(
          JSON.stringify({
            doctors: [{ id: "kashif", name: "Dr. Kashif Mir", specialty: "Dentist" }],
          }),
          { status: 200 },
        );
      }
      if (url === "http://mock-backend.local/api/appointments/propose") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (body.kind === "CANCEL") {
          return new Response(
            JSON.stringify({ status: "confirmation_required", proposal_id: "prop-cancel-1" }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            status: "confirmation_required",
            proposal_id: "prop-book-1",
            doctor: "Dr. Kashif Mir",
            new_appointment: { date: "2026-12-18", time: "16:00" },
          }),
          { status: 200 },
        );
      }
      if (url === "http://mock-backend.local/api/appointments/confirm") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (body.proposal_id === "prop-fail") {
          return new Response(
            JSON.stringify({ status: "error", message: "Proposal expired." }),
            { status: 409 },
          );
        }
        return new Response(
          JSON.stringify({
            status: "success",
            appointment: {
              id: "apt-99",
              doctor: "Dr. Kashif Mir",
              date: "2026-12-18",
              time: "16:00",
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const myAppts = await runTool("get_my_appointments", {}, "bilal");
    assert.ok(myAppts.includes("id apt-7: Dr. Nadia Rehman"));

    const proposeOut = await runTool(
      "propose_booking",
      { kind: "BOOK", doctor: "dentist", date: "2026-12-18", time: "16:00", reason: "pain" },
      "hira",
    );
    assert.ok(proposeOut.includes("Proposal ready, proposal_id prop-book-1"));
    assert.ok(proposeOut.includes("Nothing is booked yet."));

    const confirmOk = await runTool("confirm_booking", { proposal_id: "prop-book-1" }, "hira");
    assert.ok(confirmOk.startsWith("Saved."));

    const confirmFail = await runTool("confirm_booking", { proposal_id: "prop-fail" }, "hira");
    assert.ok(confirmFail.includes("Do not tell the patient it succeeded."));

    const cancelOk = await runTool("cancel_booking", { appointment_id: "apt-7" }, "bilal");
    assert.ok(cancelOk.startsWith("Saved."));
  });
});
