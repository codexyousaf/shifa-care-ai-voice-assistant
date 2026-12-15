import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import {
  api,
  explainError,
  normalizeAppointments,
  normalizeDoctors,
} from "../lib/backend.ts";
import { handleChat } from "../lib/chat.ts";
import { createApp } from "../server.ts";

describe("Stage 3: backend helpers", () => {
  const originalFetch = globalThis.fetch;

  after(() => {
    globalThis.fetch = originalFetch;
  });

  it("normalizes appointment and doctor field variants", () => {
    const appts = normalizeAppointments({
      appointments: [
        {
          id: "a1",
          doctor: { id: "nadia", name: "Dr. Nadia Rehman" },
          appointment_date: "2026-12-17",
          start_time: "11:00:00",
          status: "BOOKED",
        },
        {
          appointment_id: "a2",
          doctor: "Dr. Kashif Mir",
          date: "2026-12-16",
          time: "16:00",
          status: "CANCELLED",
        },
      ],
    });
    assert.equal(appts.length, 2);
    assert.deepEqual(appts[0], {
      id: "a1",
      doctor: "Dr. Nadia Rehman",
      doctorId: "nadia",
      date: "2026-12-17",
      time: "11:00",
      status: "BOOKED",
    });

    const doctors = normalizeDoctors([
      { id: "kashif", full_name: "Dr. Kashif Mir", speciality: "Dentist" },
    ]);
    assert.equal(doctors[0].name, "Dr. Kashif Mir");
    assert.equal(doctors[0].specialty, "Dentist");
  });

  it("formats explainError with up to 4 alternatives", () => {
    const text = explainError({
      status: "error",
      message: "That slot is already taken.",
      alternatives: [
        { date: "2026-12-18", time: "11:30" },
        { date: "2026-12-18", time: "12:00" },
        { date: "2026-12-21", time: "10:00" },
        { date: "2026-12-21", time: "10:30" },
        { date: "2026-12-21", time: "11:00" },
      ],
    });
    assert.ok(text.includes("That slot is already taken."));
    assert.ok(text.includes("Available instead: Friday, 18 December 2026 at 11:30 AM;"));
    assert.equal(text.includes("11:00 AM"), false); // capped at 4
  });

  it("returns NETWORK error on fetch failure and ok=false when data.status is error", async () => {
    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;

    const netRes = await api("/api/doctors", "bilal");
    assert.equal(netRes.ok, false);
    assert.equal((netRes.data as Record<string, unknown>).code, "NETWORK");

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: "error", message: "Bad request" }), {
        status: 200,
      })) as typeof fetch;

    const errRes = await api("/api/doctors", "bilal");
    assert.equal(errRes.ok, false);
  });
});

describe("Stage 3: handleChat and /api/chat route", () => {
  let server: Server;
  let baseUrl = "";
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  const originalBackend = process.env.BACKEND_BASE_URL;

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
    if (originalBackend === undefined) delete process.env.BACKEND_BASE_URL;
    else process.env.BACKEND_BASE_URL = originalBackend;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("proposes a reschedule without saving and handles CONFIRM_YES safely", async () => {
    process.env.GEMINI_API_KEY = "test-key";
    process.env.BACKEND_BASE_URL = "http://mock-backend.local";

    let confirmCalled = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("generativelanguage.googleapis.com")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const lastMsg = body.contents[body.contents.length - 1].parts[0].text;
        if (lastMsg === "Yes") {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          intent: "CONFIRM_YES",
                          doctor: null,
                          specialty: null,
                          date: null,
                          time: null,
                          reason: null,
                          language: "en",
                        }),
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        intent: "RESCHEDULE",
                        doctor: null,
                        specialty: null,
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
          { status: 200 },
        );
      }

      if (url === "http://mock-backend.local/api/appointments/me") {
        return new Response(
          JSON.stringify({
            appointments: [
              {
                id: "apt-1",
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

      if (url === "http://mock-backend.local/api/appointments/propose") {
        return new Response(
          JSON.stringify({
            status: "confirmation_required",
            proposal_id: "prop-1",
            doctor: "Dr. Nadia Rehman",
            old_appointment: { date: "2026-12-17", time: "11:00" },
            new_appointment: { date: "2026-12-18", time: "11:00" },
          }),
          { status: 200 },
        );
      }

      if (url.includes("/api/appointments/confirm")) {
        confirmCalled = true;
      }

      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const res = await handleChat("Move my appointment to Friday at 11", [], "bilal");
    assert.equal(res.intent.intent, "RESCHEDULE");
    assert.ok(res.confirmation);
    assert.equal(res.confirmation.proposal_id, "prop-1");
    assert.ok(res.reply.includes("Friday, 18 December 2026 at 11:00 AM"));
    assert.ok(
      res.reply.endsWith(
        "Please press Confirm on the card to finish. Nothing changes until you do.",
      ),
    );
    assert.equal(confirmCalled, false);

    const yesRes = await handleChat("Yes", [], "bilal");
    assert.equal(
      yesRes.reply,
      "To complete the change, please press the Confirm button on the card above.",
    );
    assert.equal(confirmCalled, false);
  });

  it("handles BOOK missing time by fetching real availability slots", async () => {
    process.env.GEMINI_API_KEY = "test-key";
    process.env.BACKEND_BASE_URL = "http://mock-backend.local";

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        intent: "BOOK",
                        doctor: null,
                        specialty: "Dentist",
                        date: "2026-12-18",
                        time: null,
                        reason: "toothache",
                        language: "en",
                      }),
                    },
                  ],
                },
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
      if (url === "http://mock-backend.local/api/availability?doctor_id=kashif&date=2026-12-18") {
        return new Response(
          JSON.stringify({ slots: ["15:00", "15:30", "16:30"] }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const res = await handleChat("I need a dentist on Friday for toothache", [], "hira");
    assert.ok(res.reply.includes("Dr. Kashif Mir"));
    assert.ok(res.reply.includes("Friday, 18 December 2026"));
    assert.ok(res.reply.includes("3:00 PM, 3:30 PM, 4:30 PM"));
  });

  it("enforces auth and validation on POST /api/chat", async () => {
    const unauth = await originalFetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "hi" }),
    });
    assert.equal(unauth.status, 401);

    const empty = await originalFetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer bilal",
      },
      body: JSON.stringify({ message: "" }),
    });
    assert.equal(empty.status, 400);

    const emergency = await originalFetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer bilal",
      },
      body: JSON.stringify({ message: "seene mein dard" }),
    });
    assert.equal(emergency.status, 200);
    const body = await emergency.json();
    assert.equal(body.emergency, true);
  });
});
