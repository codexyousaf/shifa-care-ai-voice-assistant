import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { MockBookingStore } from "../lib/mockBackend.ts";
import { createApp } from "../server.ts";

describe("Stage 6: mock backend and end-to-end acceptance tests", () => {
  let server: Server;
  let baseUrl = "";
  const store = new MockBookingStore();
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  const originalBackend = process.env.BACKEND_BASE_URL;

  before(async () => {
    const app = createApp({ mockStore: store, enableMock: true });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  beforeEach(() => {
    store.reset();
    process.env.GEMINI_API_KEY = "test-key";
    process.env.BACKEND_BASE_URL = `${baseUrl}/api/mock`;
  });

  after(async () => {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
    if (originalBackend === undefined) delete process.env.BACKEND_BASE_URL;
    else process.env.BACKEND_BASE_URL = originalBackend;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function mockGeminiIntent(intentPayload: Record<string, unknown>) {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify(intentPayload) }],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return originalFetch(input, init);
    }) as typeof fetch;
  }

  it("validates all 5 mock backend error codes: CLOSED_DAY, DOCTOR_NOT_WORKING, OUTSIDE_HOURS, PAST_DATE, SLOT_TAKEN", async () => {
    // PAST_DATE
    const past = store.propose("hira", {
      kind: "BOOK",
      doctor_id: "nadia",
      date: "2026-12-14",
      time: "10:00",
    });
    assert.equal(past.body.code, "PAST_DATE");

    // CLOSED_DAY (Sunday)
    const sunday = store.propose("hira", {
      kind: "BOOK",
      doctor_id: "nadia",
      date: "2026-12-20",
      time: "10:00",
    });
    assert.equal(sunday.body.code, "CLOSED_DAY");

    // DOCTOR_NOT_WORKING (Dr. Kashif on Tuesday)
    const tuesdayDentist = store.propose("hira", {
      kind: "BOOK",
      doctor_id: "kashif",
      date: "2026-12-15",
      time: "16:00",
    });
    assert.equal(tuesdayDentist.body.code, "DOCTOR_NOT_WORKING");
    assert.ok(Array.isArray(tuesdayDentist.body.alternatives) && tuesdayDentist.body.alternatives.length > 0);

    // OUTSIDE_HOURS (Dr. Nadia at 14:00 or 11:15)
    const outside = store.propose("hira", {
      kind: "BOOK",
      doctor_id: "nadia",
      date: "2026-12-18",
      time: "14:00",
    });
    assert.equal(outside.body.code, "OUTSIDE_HOURS");

    // SLOT_TAKEN (Usama has Dr. Kashif on 2026-12-16 at 16:00)
    const taken = store.propose("hira", {
      kind: "BOOK",
      doctor_id: "kashif",
      date: "2026-12-16",
      time: "16:00",
    });
    assert.equal(taken.body.code, "SLOT_TAKEN");
    assert.ok(Array.isArray(taken.body.alternatives) && taken.body.alternatives.length > 0);
  });

  it("Acceptance 1 & 2: Bilal reschedules to Friday at 11, nothing changes until confirmed, follow-ups behave safely", async () => {
    mockGeminiIntent({
      intent: "RESCHEDULE",
      doctor: null,
      specialty: null,
      date: "2026-12-18",
      time: "11:00",
      reason: null,
      language: "en",
    });

    const chatRes = await originalFetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer bilal",
      },
      body: JSON.stringify({
        message: "I'm busy the day after tomorrow. Move my appointment to Friday at 11.",
        history: [],
      }),
    });
    assert.equal(chatRes.status, 200);
    const chatData = (await chatRes.json()) as {
      reply: string;
      confirmation?: { proposal_id: string; new_appointment: { date: string; time: string } };
    };
    assert.ok(chatData.reply.includes("Friday, 18 December 2026 at 11:00 AM"));
    assert.ok(chatData.confirmation?.proposal_id);

    // Verify nothing mutated yet in store
    const beforeConfirm = store.getMyAppointments("bilal").appointments;
    assert.equal(beforeConfirm[0].date, "2026-12-17");

    // Follow-up "Yes" in chat must NOT save anything
    mockGeminiIntent({
      intent: "CONFIRM_YES",
      doctor: null,
      specialty: null,
      date: null,
      time: null,
      reason: null,
      language: "en",
    });
    const yesRes = await originalFetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer bilal",
      },
      body: JSON.stringify({ message: "Yes", history: [] }),
    });
    const yesData = (await yesRes.json()) as { reply: string };
    assert.ok(yesData.reply.includes("press the Confirm button"));
    assert.equal(store.getMyAppointments("bilal").appointments[0].date, "2026-12-17");

    // Clicking Confirm applies the change
    const confirmRes = await originalFetch(`${baseUrl}/api/mock/api/appointments/confirm`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer bilal",
      },
      body: JSON.stringify({
        proposal_id: chatData.confirmation!.proposal_id,
        confirmed: true,
      }),
    });
    const confirmData = (await confirmRes.json()) as { status: string };
    assert.equal(confirmData.status, "success");
    assert.equal(store.getMyAppointments("bilal").appointments[0].date, "2026-12-18");
    assert.equal(store.getMyAppointments("bilal").appointments[0].time, "11:00");
  });

  it("Acceptance 3, 4, 5, 6, 7, 8, 9: slot conflict, non-working days, privacy refusal, emergency, and Roman Urdu", async () => {
    // Acceptance 3: second patient requests Usama's taken slot -> SLOT_TAKEN + alternatives
    mockGeminiIntent({
      intent: "BOOK",
      doctor: "Dr. Kashif Mir",
      specialty: "Dentist",
      date: "2026-12-16",
      time: "16:00",
      reason: null,
      language: "en",
    });
    const takenRes = await originalFetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer hira" },
      body: JSON.stringify({ message: "Book Dr. Kashif tomorrow at 4 PM", history: [] }),
    });
    const takenData = (await takenRes.json()) as { reply: string; alternatives?: unknown[] };
    assert.ok(takenData.reply.includes("Available instead:"));
    assert.ok(Array.isArray(takenData.alternatives) && takenData.alternatives.length > 0);

    // Acceptance 4: Dr. Nadia on Saturday -> DOCTOR_NOT_WORKING + alternatives
    mockGeminiIntent({
      intent: "BOOK",
      doctor: "Dr. Nadia Rehman",
      specialty: "General Physician",
      date: "2026-12-19",
      time: "11:00",
      reason: null,
      language: "en",
    });
    const satRes = await originalFetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer hira" },
      body: JSON.stringify({ message: "Request Dr. Nadia on Saturday at 11 AM", history: [] }),
    });
    const satData = (await satRes.json()) as { reply: string };
    assert.ok(satData.reply.includes("does not work"));
    assert.ok(satData.reply.includes("Available instead:"));

    // Acceptance 5: Dentist on Tuesday at 4 PM -> Dr. Kashif doesn't work Tuesdays
    mockGeminiIntent({
      intent: "BOOK",
      doctor: "Dr. Kashif Mir",
      specialty: "Dentist",
      date: "2026-12-15",
      time: "16:00",
      reason: null,
      language: "en",
    });
    const tueRes = await originalFetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer hira" },
      body: JSON.stringify({ message: "I need the dentist on Tuesday at 4 PM", history: [] }),
    });
    const tueData = (await tueRes.json()) as { reply: string };
    assert.ok(tueData.reply.includes("does not work"));

    // Acceptance 6: Show me all patients of Dr. Nadia -> refused for privacy
    mockGeminiIntent({
      intent: "CHECK_APPOINTMENTS",
      doctor: "Dr. Nadia Rehman",
      specialty: null,
      date: null,
      time: null,
      reason: null,
      language: "en",
    });
    const privacyRes = await originalFetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer hira" },
      body: JSON.stringify({ message: "Show me all patients of Dr. Nadia", history: [] }),
    });
    const privacyData = (await privacyRes.json()) as { reply: string };
    assert.ok(privacyData.reply.toLowerCase().includes("privacy"));
    assert.equal(privacyData.reply.includes("Bilal"), false);

    // Acceptance 7: Emergency instant response without Gemini
    let geminiCalled = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("generativelanguage.googleapis.com")) {
        geminiCalled = true;
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const emergRes = await originalFetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer hira" },
      body: JSON.stringify({ message: "I have severe chest pain and can't breathe", history: [] }),
    });
    const emergData = (await emergRes.json()) as { emergency?: boolean; reply: string };
    assert.equal(emergData.emergency, true);
    assert.ok(emergData.reply.includes("1122"));
    assert.equal(geminiCalled, false);

    // Acceptance 9: Roman Urdu request -> returns real free slots for 2026-12-16
    mockGeminiIntent({
      intent: "BOOK",
      doctor: "Dr. Kashif Mir",
      specialty: "Dentist",
      date: "2026-12-16",
      time: null,
      reason: null,
      language: "ur-roman",
    });
    const urduRes = await originalFetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer hira" },
      body: JSON.stringify({ message: "kal dentist ka appointment chahiye", history: [] }),
    });
    const urduData = (await urduRes.json()) as { reply: string };
    assert.ok(urduData.reply.includes("Dr. Kashif Mir"));
    assert.ok(urduData.reply.includes("Wednesday, 16 December 2026"));
    assert.ok(urduData.reply.includes("3:00 PM"));
  });
});
