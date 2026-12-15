import type { Server as HttpServer } from "node:http";
import {
  GoogleGenAI,
  Modality,
  Type,
  type FunctionDeclaration,
  type LiveServerMessage,
} from "@google/genai";
import { WebSocketServer, type WebSocket } from "ws";
import {
  CLINIC_TODAY,
  DOCTORS,
  TZ,
  calendarTable,
  fmtDate,
  fmtTime,
  workingDaysText,
} from "./clinic.ts";
import { EMERGENCY_MESSAGE, isEmergency } from "./emergency.ts";
import { GEMINI_LIVE_MODEL } from "./voiceSession.ts";
import { openVoiceToken } from "./voiceToken.ts";
import { runTool } from "./voiceTools.ts";

let cachedLiveClient: { key: string; client: GoogleGenAI } | null = null;

function getServerLiveClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured.");
  }
  if (cachedLiveClient && cachedLiveClient.key === apiKey) {
    return cachedLiveClient.client;
  }
  const client = new GoogleGenAI({
    apiKey,
    apiVersion: "v1beta",
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
  cachedLiveClient = { key: apiKey, client };
  return client;
}

export function buildVoiceReceptionistPrompt(): string {
  const doctorLines = DOCTORS.map(
    (doc) =>
      `- ${doc.name} (${doc.specialty}): ${workingDaysText(doc)}, ${fmtTime(doc.startTime)} to ${fmtTime(doc.endTime)}`,
  ).join("\n");

  return [
    "You are ShifaCare Voice Receptionist for ShifaCare Family Clinic in Islamabad, Pakistan.",
    `Today is ${fmtDate(CLINIC_TODAY)} (${CLINIC_TODAY}), timezone ${TZ}.`,
    "Speak natural, calm, friendly, professional English. Keep responses concise and ask only one question at a time.",
    "Clinic schedule (30-minute appointments, closed Saturday and Sunday):",
    doctorLines,
    "Calendar reference for relative dates:",
    calendarTable(14),
    "Booking workflow: understand the doctor or specialty and desired date, ask for any missing detail one at a time, call get_available_slots, offer ONLY real slots returned by the backend, call propose_booking when the patient picks a slot, read back the exact doctor, full date, and time, ask for explicit confirmation, and ONLY after a clear yes call confirm_booking. Never say an appointment is confirmed unless confirm_booking reports Saved.",
    "Rescheduling workflow: first call get_my_appointments, identify which appointment to move, check get_available_slots for the new date, call propose_booking with kind RESCHEDULE, read back the new details, ask for explicit confirmation, and only then call confirm_booking.",
    "Cancellation workflow: first call get_my_appointments, identify the exact appointment, read back the doctor, date, and time, ask for explicit confirmation, and only after a clear yes call cancel_booking.",
    "Never interpret silence or vague words as confirmation. A proposal is not a completed booking.",
    `Safety & emergency rules: never diagnose a patient and never recommend medicines, doses, or treatments. If a patient mentions severe chest pain, chest tightness/pressure, difficulty breathing, shortness of breath, heart attack, stroke, severe bleeding, or being unconscious, immediately stop booking and tell them: "${EMERGENCY_MESSAGE}"`,
    "Never invent availability. Never reveal other patients' information. Never fabricate tool results.",
  ].join("\n\n");
}

export const LIVE_TOOLS: FunctionDeclaration[] = [
  {
    name: "get_my_appointments",
    description:
      "Retrieve appointments belonging to the currently authenticated patient.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
      required: [],
    },
  },
  {
    name: "get_available_slots",
    description:
      "Retrieve real available 30-minute appointment slots from the clinic backend for a doctor and date (yyyy-mm-dd).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        doctor: {
          type: Type.STRING,
          description:
            "Doctor full name or specialty (e.g., Dr. Nadia Rehman, Dentist, Paediatrician).",
        },
        date: {
          type: Type.STRING,
          description: "Target date in yyyy-mm-dd format.",
        },
      },
      required: ["doctor", "date"],
    },
  },
  {
    name: "propose_booking",
    description:
      "Prepare a BOOK or RESCHEDULE proposal and return a proposal_id. This saves nothing until the patient explicitly confirms and confirm_booking is called.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        kind: {
          type: Type.STRING,
          enum: ["BOOK", "RESCHEDULE"],
          description: "Action kind: BOOK or RESCHEDULE.",
        },
        doctor: {
          type: Type.STRING,
          description: "Doctor name or specialty (required for BOOK).",
        },
        date: {
          type: Type.STRING,
          description: "Requested date in yyyy-mm-dd format.",
        },
        time: {
          type: Type.STRING,
          description: "Requested 24-hour time in HH:mm format.",
        },
        appointment_id: {
          type: Type.STRING,
          description: "Existing appointment ID when kind is RESCHEDULE.",
        },
        reason: {
          type: Type.STRING,
          description: "Optional brief reason for visit.",
        },
      },
      required: ["kind", "date", "time"],
    },
  },
  {
    name: "confirm_booking",
    description:
      "Confirm and persist a previously proposed booking or reschedule. Call ONLY after the patient gives explicit confirmation.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        proposal_id: {
          type: Type.STRING,
          description: "The proposal_id returned by propose_booking.",
        },
      },
      required: ["proposal_id"],
    },
  },
  {
    name: "cancel_booking",
    description:
      "Cancel an existing booked appointment by appointment_id. Call ONLY after reading back the details and receiving explicit patient confirmation.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        appointment_id: {
          type: Type.STRING,
          description: "The appointment_id to cancel.",
        },
      },
      required: ["appointment_id"],
    },
  },
];

export interface LiveToolExecutionItem {
  id: string;
  name: string;
  result: string;
  appointmentsChanged: boolean;
}

const VALID_TOOL_NAMES = new Set(LIVE_TOOLS.map((t) => t.name));

export async function executeLiveToolCalls(
  functionCalls: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>,
  accessToken: string,
  options: { emergencyActive?: boolean } = {},
  toolRunner: (
    name: string,
    args: Record<string, unknown>,
    token: string,
  ) => Promise<string> = runTool,
): Promise<{
  functionResponses: Array<{
    id: string;
    name: string;
    response: { result: string };
  }>;
  events: LiveToolExecutionItem[];
}> {
  const functionResponses: Array<{
    id: string;
    name: string;
    response: { result: string };
  }> = [];
  const events: LiveToolExecutionItem[] = [];

  for (const call of functionCalls) {
    const id = String(call.id ?? "");
    const name = String(call.name ?? "");
    const args =
      call.args && typeof call.args === "object" && !Array.isArray(call.args)
        ? call.args
        : {};

    let result: string;
    if (!VALID_TOOL_NAMES.has(name)) {
      result = `Unknown tool "${name}". Do not fabricate results.`;
    } else if (
      options.emergencyActive &&
      (name === "propose_booking" || name === "confirm_booking" || name === "cancel_booking")
    ) {
      result = `Emergency detected. Do not book or change appointments. Instruct the patient immediately: ${EMERGENCY_MESSAGE}`;
    } else {
      try {
        result = await toolRunner(name, args, accessToken);
      } catch (err) {
        result =
          err instanceof Error && err.message
            ? `Tool failed: ${err.message}. Do not tell the patient it succeeded.`
            : "Tool execution failed. Do not tell the patient it succeeded.";
      }
    }

    const appointmentsChanged =
      (name === "confirm_booking" || name === "cancel_booking") &&
      result.startsWith("Saved.");

    functionResponses.push({
      id,
      name,
      response: { result },
    });
    events.push({ id, name, result, appointmentsChanged });
  }

  return { functionResponses, events };
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function attachGeminiLiveWebSocket(httpServer: HttpServer): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (reqUrl.pathname !== "/api/voice/live") {
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", async (clientWs, req) => {
    const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const rawToken = reqUrl.searchParams.get("token") ?? "";

    let opened: ReturnType<typeof openVoiceToken> = null;
    try {
      opened = openVoiceToken(rawToken);
    } catch {
      opened = null;
    }

    if (!opened) {
      sendJson(clientWs, {
        type: "error",
        code: "SESSION_EXPIRED",
        message: "Voice session credentials are invalid or expired. Please start a new session.",
      });
      clientWs.close(4401, "Invalid or expired voice token");
      return;
    }

    const accessToken = opened.accessToken;
    let emergencyActive = false;
    let transcriptBuffer = "";
    let liveSession: Awaited<ReturnType<GoogleGenAI["live"]["connect"]>> | null = null;
    let closedByClient = false;

    const cleanup = () => {
      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          // Ignore close errors during teardown
        }
        liveSession = null;
      }
    };

    clientWs.on("close", () => {
      closedByClient = true;
      cleanup();
    });

    clientWs.on("error", () => {
      closedByClient = true;
      cleanup();
    });

    try {
      const client = opened.liveToken
        ? new GoogleGenAI({
            apiKey: opened.liveToken,
            apiVersion: "v1alpha",
            httpOptions: {
              headers: {
                "User-Agent": "aistudio-build",
              },
            },
          })
        : getServerLiveClient();

      liveSession = await client.live.connect({
        model: GEMINI_LIVE_MODEL,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: "Zephyr",
              },
            },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: [{ functionDeclarations: LIVE_TOOLS }],
          systemInstruction: buildVoiceReceptionistPrompt(),
        },
        callbacks: {
          onopen: () => {
            sendJson(clientWs, {
              type: "connected",
              model: GEMINI_LIVE_MODEL,
            });
          },
          onmessage: async (message: LiveServerMessage) => {
            if (closedByClient) return;

            const content = message.serverContent;
            if (content?.inputTranscription?.text) {
              const chunk = content.inputTranscription.text;
              transcriptBuffer = `${transcriptBuffer} ${chunk}`.trim().slice(-500);
              sendJson(clientWs, {
                type: "input_transcript",
                text: chunk,
              });

              if (!emergencyActive && isEmergency(transcriptBuffer)) {
                emergencyActive = true;
                sendJson(clientWs, {
                  type: "emergency",
                  text: EMERGENCY_MESSAGE,
                });
                liveSession?.sendClientContent({
                  turns: [
                    {
                      role: "user",
                      parts: [
                        {
                          text: `URGENT MEDICAL EMERGENCY DETECTED. Immediately stop any booking flow and speak this warning clearly: "${EMERGENCY_MESSAGE}"`,
                        },
                      ],
                    },
                  ],
                  turnComplete: true,
                });
              }
            }

            if (content?.outputTranscription?.text) {
              sendJson(clientWs, {
                type: "output_transcript",
                text: content.outputTranscription.text,
              });
            }

            if (content?.interrupted) {
              sendJson(clientWs, { type: "interrupted" });
            }

            for (const part of content?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                sendJson(clientWs, {
                  type: "audio",
                  data: part.inlineData.data,
                });
              }
            }

            if (content?.turnComplete) {
              transcriptBuffer = "";
              sendJson(clientWs, { type: "turn_complete" });
            }

            const calls = message.toolCall?.functionCalls ?? [];
            if (calls.length > 0 && liveSession) {
              sendJson(clientWs, {
                type: "processing",
                tools: calls.map((c) => c.name ?? ""),
              });

              const { functionResponses, events } = await executeLiveToolCalls(
                calls.map((c) => ({
                  id: c.id,
                  name: c.name,
                  args: (c.args ?? {}) as Record<string, unknown>,
                })),
                accessToken,
                { emergencyActive },
              );

              for (const ev of events) {
                sendJson(clientWs, {
                  type: "tool_result",
                  name: ev.name,
                  result: ev.result,
                  appointmentsChanged: ev.appointmentsChanged,
                });
              }

              liveSession.sendToolResponse({ functionResponses });
            }
          },
          onerror: (err) => {
            console.error("Gemini Live session error:", err);
            sendJson(clientWs, {
              type: "error",
              code: "GEMINI_LIVE_ERROR",
              message: "Voice connection encountered an error with Gemini Live.",
            });
          },
          onclose: (event) => {
            if (!closedByClient) {
              sendJson(clientWs, {
                type: "closed",
                code: event?.code ?? 1000,
                reason: event?.reason ?? "",
              });
              clientWs.close();
            }
          },
        },
      });

      if (closedByClient) {
        cleanup();
        return;
      }

      // Trigger initial natural greeting from the receptionist
      liveSession.sendClientContent({
        turns: [
          {
            role: "user",
            parts: [
              {
                text: "Patient has joined the voice call. Greet them warmly in one brief sentence as ShifaCare Voice Receptionist and ask how you can help.",
              },
            ],
          },
        ],
        turnComplete: true,
      });

      clientWs.on("message", (raw) => {
        if (!liveSession) return;
        try {
          const msg = JSON.parse(raw.toString()) as {
            type?: string;
            data?: string;
            text?: string;
          };

          if (msg.type === "audio" && typeof msg.data === "string" && msg.data.length > 0) {
            liveSession.sendRealtimeInput({
              audio: {
                data: msg.data,
                mimeType: "audio/pcm;rate=16000",
              },
            });
          } else if (msg.type === "text" && typeof msg.text === "string" && msg.text.trim()) {
            const text = msg.text.trim();
            if (isEmergency(text)) {
              emergencyActive = true;
              sendJson(clientWs, { type: "emergency", text: EMERGENCY_MESSAGE });
            }
            liveSession.sendClientContent({
              turns: [{ role: "user", parts: [{ text }] }],
              turnComplete: true,
            });
          } else if (msg.type === "close") {
            closedByClient = true;
            cleanup();
            clientWs.close();
          }
        } catch {
          sendJson(clientWs, {
            type: "error",
            code: "INVALID_MESSAGE",
            message: "Received malformed audio or control message.",
          });
        }
      });
    } catch (err) {
      console.error("Failed to start Gemini Live session:", err);
      sendJson(clientWs, {
        type: "error",
        code: "GEMINI_CONNECT_FAILED",
        message:
          err instanceof Error && err.message
            ? err.message
            : "Could not connect to Gemini Live API.",
      });
      cleanup();
      clientWs.close();
    }
  });

  return wss;
}
