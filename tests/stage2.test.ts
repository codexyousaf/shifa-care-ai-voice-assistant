import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { sanitizeIntent, understand } from "../lib/gemini.ts";
import { createApp } from "../server.ts";

describe("Stage 2: sanitizeIntent", () => {
  it("maps unknown intents and invalid payloads to UNKNOWN", () => {
    assert.deepEqual(sanitizeIntent({ intent: "DROP TABLE" }), {
      intent: "UNKNOWN",
      doctor: null,
      specialty: null,
      date: null,
      time: null,
      reason: null,
      language: null,
    });

    assert.equal(sanitizeIntent("not valid json {{{").intent, "UNKNOWN");
    assert.equal(sanitizeIntent(null).intent, "UNKNOWN");
    assert.equal(sanitizeIntent([]).intent, "UNKNOWN");
  });

  it("normalizes date, time, and blank strings", () => {
    const result = sanitizeIntent({
      intent: "BOOK",
      date: "next friday",
      time: "9:30",
      doctor: " ",
      specialty: "Dentist",
      reason: "",
      language: "en",
    });

    assert.deepEqual(result, {
      intent: "BOOK",
      doctor: null,
      specialty: "Dentist",
      date: null,
      time: "09:30",
      reason: null,
      language: "en",
    });
  });

  it("rejects impossible calendar dates and out-of-range times", () => {
    const result = sanitizeIntent({
      intent: "RESCHEDULE",
      date: "2026-02-30",
      time: "25:99",
      language: "fr",
    });

    assert.equal(result.intent, "RESCHEDULE");
    assert.equal(result.date, null);
    assert.equal(result.time, null);
    assert.equal(result.language, null);
  });
});

describe("Stage 2: understand() REST call and /api/ai/understand route", () => {
  let server: Server;
  let baseUrl = "";
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GEMINI_API_KEY;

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
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("rejects missing Authorization header with 401 and empty message with 400", async () => {
    const unauth = await originalFetch(`${baseUrl}/api/ai/understand`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "hello" }),
    });
    assert.equal(unauth.status, 401);

    const emptyMsg = await originalFetch(`${baseUrl}/api/ai/understand`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer bilal",
      },
      body: JSON.stringify({ message: "   " }),
    });
    assert.equal(emptyMsg.status, 400);
  });

  it("returns EMERGENCY immediately without calling Gemini when emergency detected", async () => {
    let geminiCalled = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) {
        return originalFetch(input, init);
      }
      geminiCalled = true;
      throw new Error("Gemini should not be called on emergency");
    }) as typeof fetch;

    const res = await originalFetch(`${baseUrl}/api/ai/understand`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer bilal",
      },
      body: JSON.stringify({ message: "I have severe chest pain and can't breathe" }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data, { intent: "EMERGENCY" });
    assert.equal(geminiCalled, false);
  });

  it("sends x-goog-api-key header, temperature 0, last 10 history turns, and sanitizes Gemini JSON", async () => {
    process.env.GEMINI_API_KEY = "test-key-123";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) {
        return originalFetch(input, init);
      }
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      intent: "RESCHEDULE",
                      doctor: "Dr. Nadia Rehman",
                      specialty: "General Physician",
                      date: "2026-12-18",
                      time: "11:00",
                      reason: null,
                      language: "en",
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const history = Array.from({ length: 12 }, (_, idx) => ({
      role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      text: `turn-${idx}`,
    }));

    const parsed = await understand("Move my appointment to Friday at 11", history);
    assert.equal(capturedHeaders["x-goog-api-key"], "test-key-123");
    const genCfg = capturedBody.generationConfig as Record<string, unknown>;
    assert.equal(genCfg.temperature, 0);
    assert.equal(genCfg.responseMimeType, "application/json");
    assert.ok(genCfg.responseSchema);
    const contents = capturedBody.contents as Array<{ role: string; parts: Array<{ text: string }> }>;
    assert.equal(contents.length, 11); // last 10 history + 1 current message
    assert.equal(contents[0].parts[0].text, "turn-2");
    assert.equal(parsed.intent, "RESCHEDULE");
    assert.equal(parsed.date, "2026-12-18");
    assert.equal(parsed.time, "11:00");
  });
});
