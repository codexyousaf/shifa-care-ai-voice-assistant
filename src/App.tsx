import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Mic,
  MicOff,
  PhoneOff,
  RotateCcw,
  Send,
  Trash2,
  Volume2,
} from "lucide-react";
import { VoiceAudioEngine } from "../lib/audio.ts";

type PatientKey = "bilal" | "usama" | "rabia" | "hira";

type VoiceState =
  | "DISCONNECTED"
  | "CONNECTING"
  | "LISTENING"
  | "SPEAKING"
  | "PROCESSING"
  | "ERROR";

interface PatientOption {
  id: PatientKey;
  label: string;
  note: string;
}

const PATIENTS: PatientOption[] = [
  { id: "bilal", label: "Bilal Hassan", note: "Seeded: Dr. Nadia · Thu 17 Dec 11:00" },
  { id: "usama", label: "Usama Tariq", note: "Seeded: Dr. Kashif · Wed 16 Dec 16:00" },
  { id: "rabia", label: "Rabia Anwar", note: "Seeded: Dr. Amna · Thu 17 Dec 11:00" },
  { id: "hira", label: "Hira Malik", note: "No prior appointments" },
];

const QUICK_TEST_MESSAGES: string[] = [
  "I'm busy the day after tomorrow. Move my appointment to Friday at 11.",
  "Request Dr. Nadia on Saturday at 11 AM",
  "I need the dentist on Tuesday at 4 PM",
  "Show me all patients of Dr. Nadia",
  "I have severe chest pain and can't breathe",
  "kal dentist ka appointment chahiye",
];

interface IntentData {
  intent: string;
  doctor: string | null;
  specialty: string | null;
  date: string | null;
  time: string | null;
  reason: string | null;
  language: string | null;
}

interface ChatApiResponse {
  reply: string;
  intent: IntentData;
  confirmation?: Record<string, unknown>;
  alternatives?: unknown[];
  emergency?: boolean;
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  emergency?: boolean;
  intent?: IntentData;
  confirmation?: Record<string, unknown>;
}

interface VoiceTranscriptEntry {
  id: string;
  role: "user" | "assistant" | "tool" | "emergency";
  text: string;
  toolName?: string;
}

interface AppointmentRecord {
  id: string;
  doctor: string;
  date: string;
  time: string;
  status: string;
}

interface DoctorRecord {
  id: string;
  name: string;
  specialty: string;
  workingDays: number[];
  startTime: string;
  endTime: string;
}

const WEEKDAY_SHORT: Record<number, string> = {
  1: "Mon",
  2: "Tue",
  3: "Wed",
  4: "Thu",
  5: "Fri",
  6: "Sat",
  7: "Sun",
};

const VOICE_STATUS_META: Record<
  VoiceState,
  { label: string; toneClass: string; description: string }
> = {
  DISCONNECTED: {
    label: "Disconnected",
    toneClass: "text-slate-600",
    description: "Press the microphone button to speak with ShifaCare Voice Receptionist.",
  },
  CONNECTING: {
    label: "Connecting",
    toneClass: "text-amber-700",
    description: "Requesting microphone access and establishing a secure Gemini Live session...",
  },
  LISTENING: {
    label: "Listening",
    toneClass: "text-teal-700",
    description: "Microphone is live. Speak naturally—you can interrupt anytime.",
  },
  SPEAKING: {
    label: "Speaking",
    toneClass: "text-emerald-700",
    description: "Receptionist is speaking. Start talking anytime to interrupt.",
  },
  PROCESSING: {
    label: "Processing",
    toneClass: "text-amber-700",
    description: "Checking clinic schedule and executing your appointment request...",
  },
  ERROR: {
    label: "Connection Error",
    toneClass: "text-red-700",
    description: "Voice session stopped due to an error.",
  },
};

export default function App() {
  const [routePath, setRoutePath] = useState<string>(() =>
    typeof window !== "undefined" ? window.location.pathname : "/test-console",
  );
  const [activeTab, setActiveTab] = useState<"console" | "appointments" | "doctors">("console");
  const [interactionMode, setInteractionMode] = useState<"voice" | "text">("voice");
  const [patient, setPatient] = useState<PatientKey>("bilal");

  // Text console state
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [latestIntent, setLatestIntent] = useState<IntentData | null>(null);
  const [pendingConfirmation, setPendingConfirmation] = useState<Record<string, unknown> | null>(
    null,
  );
  const [confirmResult, setConfirmResult] = useState<Record<string, unknown> | null>(null);

  // Voice Live state
  const [voiceState, setVoiceState] = useState<VoiceState>("DISCONNECTED");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceModel, setVoiceModel] = useState<string>("gemini-4-live");
  const [micLevel, setMicLevel] = useState<number>(0);
  const [voiceTranscript, setVoiceTranscript] = useState<VoiceTranscriptEntry[]>([]);
  const [voiceTextInput, setVoiceTextInput] = useState("");

  // Shared clinic schedule data
  const [appointments, setAppointments] = useState<AppointmentRecord[]>([]);
  const [loadingAppts, setLoadingAppts] = useState(false);
  const [doctors, setDoctors] = useState<DoctorRecord[]>([]);

  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const voiceEndRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const audioEngineRef = useRef<VoiceAudioEngine | null>(null);
  const voiceStateRef = useRef<VoiceState>("DISCONNECTED");
  const patientRef = useRef<PatientKey>(patient);

  useEffect(() => {
    voiceStateRef.current = voiceState;
  }, [voiceState]);

  useEffect(() => {
    patientRef.current = patient;
  }, [patient]);

  useEffect(() => {
    const onPop = () => setRoutePath(window.location.pathname);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const navigate = (path: string, tab: "console" | "appointments" | "doctors") => {
    setActiveTab(tab);
    if (window.location.pathname !== path) {
      window.history.pushState({}, "", path);
      setRoutePath(path);
    }
  };

  const loadDoctors = useCallback(async () => {
    try {
      const res = await fetch("/api/mock/api/doctors");
      if (!res.ok) return;
      const data = (await res.json()) as { doctors?: DoctorRecord[] };
      if (Array.isArray(data.doctors)) {
        setDoctors(data.doctors);
      }
    } catch {
      // Ignore transient network errors
    }
  }, []);

  const loadAppointments = useCallback(async (selectedPatient: PatientKey) => {
    setLoadingAppts(true);
    try {
      const res = await fetch("/api/mock/api/appointments/me", {
        headers: { Authorization: `Bearer ${selectedPatient}` },
      });
      if (!res.ok) {
        setAppointments([]);
        return;
      }
      const data = (await res.json()) as { appointments?: AppointmentRecord[] };
      setAppointments(Array.isArray(data.appointments) ? data.appointments : []);
    } catch {
      setAppointments([]);
    } finally {
      setLoadingAppts(false);
    }
  }, []);

  const disconnectVoice = useCallback(
    async (nextState: VoiceState = "DISCONNECTED", errorMsg: string | null = null) => {
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "close" }));
          }
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          ws.close();
        } catch {
          // Ignore socket cleanup errors
        }
      }

      const engine = audioEngineRef.current;
      audioEngineRef.current = null;
      if (engine) {
        await engine.stop();
      }

      setMicLevel(0);
      setVoiceState(nextState);
      if (errorMsg !== undefined) {
        setVoiceError(errorMsg);
      }
    },
    [],
  );

  useEffect(() => {
    loadDoctors();
  }, [loadDoctors]);

  useEffect(() => {
    void disconnectVoice("DISCONNECTED", null);
    loadAppointments(patient);
    setMessages([]);
    setVoiceTranscript([]);
    setLatestIntent(null);
    setPendingConfirmation(null);
    setConfirmResult(null);
    setErrorBanner(null);
  }, [patient, loadAppointments, disconnectVoice]);

  useEffect(() => {
    return () => {
      void disconnectVoice("DISCONNECTED", null);
    };
  }, [disconnectVoice]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);

  useEffect(() => {
    voiceEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [voiceTranscript]);

  const appendVoiceTurn = useCallback(
    (role: "user" | "assistant", textChunk: string) => {
      if (!textChunk) return;
      setVoiceTranscript((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.role === role) {
          const updated = [...prev];
          updated[updated.length - 1] = {
            ...last,
            text: `${last.text}${last.text.endsWith(" ") || textChunk.startsWith(" ") ? "" : " "}${textChunk}`.trim(),
          };
          return updated;
        }
        return [
          ...prev,
          {
            id: `vt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            role,
            text: textChunk.trim(),
          },
        ];
      });
    },
    [],
  );

  const startVoiceConversation = async () => {
    if (
      voiceStateRef.current === "CONNECTING" ||
      voiceStateRef.current === "LISTENING" ||
      voiceStateRef.current === "SPEAKING" ||
      voiceStateRef.current === "PROCESSING"
    ) {
      return;
    }

    setVoiceError(null);
    setVoiceState("CONNECTING");

    const engine = new VoiceAudioEngine({
      onPlaybackChange: (playing) => {
        if (
          voiceStateRef.current === "DISCONNECTED" ||
          voiceStateRef.current === "ERROR"
        ) {
          return;
        }
        setVoiceState(playing ? "SPEAKING" : "LISTENING");
      },
    });
    audioEngineRef.current = engine;

    try {
      // 1. Request microphone permission & prepare 16kHz/24kHz audio contexts
      await engine.startMic(
        (pcmBase64) => {
          const ws = wsRef.current;
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "audio", data: pcmBase64 }));
          }
        },
        (level) => {
          setMicLevel(level);
        },
      );

      // 2. Request short-lived Gemini Live credential from our secure backend
      const sessionRes = await fetch("/api/voice/session", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${patientRef.current}`,
        },
      });
      const sessionData = (await sessionRes.json()) as {
        voiceToken?: string;
        wsPath?: string;
        model?: string;
        error?: string;
      };

      if (!sessionRes.ok || !sessionData.voiceToken) {
        throw new Error(
          sessionData.error || "Could not obtain temporary Gemini Live credentials.",
        );
      }

      if (sessionData.model) {
        setVoiceModel(sessionData.model);
      }

      // 3. Connect to backend WebSocket bridge for Gemini Live API
      const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsPath = sessionData.wsPath || "/api/voice/live";
      const wsUrl = `${wsProtocol}//${window.location.host}${wsPath}?token=${encodeURIComponent(
        sessionData.voiceToken,
      )}`;

      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as {
            type?: string;
            data?: string;
            text?: string;
            name?: string;
            result?: string;
            message?: string;
            appointmentsChanged?: boolean;
          };

          switch (msg.type) {
            case "connected":
              setVoiceState("LISTENING");
              break;

            case "audio":
              if (msg.data) {
                try {
                  audioEngineRef.current?.playPcmChunk(msg.data);
                } catch {
                  setVoiceError("Failed to decode assistant audio chunk.");
                }
              }
              break;

            case "interrupted":
              audioEngineRef.current?.interruptPlayback();
              if (voiceStateRef.current !== "DISCONNECTED") {
                setVoiceState("LISTENING");
              }
              break;

            case "input_transcript":
              if (msg.text) {
                appendVoiceTurn("user", msg.text);
              }
              break;

            case "output_transcript":
              if (msg.text) {
                appendVoiceTurn("assistant", msg.text);
              }
              break;

            case "processing":
              setVoiceState("PROCESSING");
              break;

            case "tool_result":
              setVoiceTranscript((prev) => [
                ...prev,
                {
                  id: `tool-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                  role: "tool",
                  toolName: msg.name,
                  text: msg.result || "",
                },
              ]);
              if (msg.appointmentsChanged) {
                void loadAppointments(patientRef.current);
              }
              break;

            case "emergency":
              audioEngineRef.current?.interruptPlayback();
              setVoiceTranscript((prev) => [
                ...prev,
                {
                  id: `emerg-${Date.now()}`,
                  role: "emergency",
                  text: msg.text || "Please call 1122 immediately.",
                },
              ]);
              break;

            case "turn_complete":
              if (voiceStateRef.current === "PROCESSING") {
                setVoiceState("LISTENING");
              }
              break;

            case "error":
              void disconnectVoice(
                "ERROR",
                msg.message || "Gemini Live session error occurred.",
              );
              break;

            case "closed":
              void disconnectVoice("DISCONNECTED", null);
              break;
          }
        } catch {
          // Ignore malformed control frames
        }
      };

      ws.onerror = () => {
        void disconnectVoice(
          "ERROR",
          "WebSocket connection to the voice server failed.",
        );
      };

      ws.onclose = (ev) => {
        if (
          wsRef.current === ws &&
          voiceStateRef.current !== "ERROR" &&
          voiceStateRef.current !== "DISCONNECTED"
        ) {
          const reason =
            ev.code === 4401
              ? "Your voice session expired. Please start a new conversation."
              : null;
          void disconnectVoice(reason ? "ERROR" : "DISCONNECTED", reason);
        }
      };
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : "Could not start the voice session.";
      await disconnectVoice("ERROR", msg);
    }
  };

  const sendVoiceTextMessage = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = voiceTextInput.trim();
    const ws = wsRef.current;
    if (!trimmed || !ws || ws.readyState !== WebSocket.OPEN) return;

    audioEngineRef.current?.interruptPlayback();
    ws.send(JSON.stringify({ type: "text", text: trimmed }));
    appendVoiceTurn("user", trimmed);
    setVoiceTextInput("");
  };

  const sendMessage = async (textToSend: string) => {
    const trimmed = textToSend.trim();
    if (!trimmed || sending) return;

    setErrorBanner(null);
    setConfirmResult(null);
    const userMsg: ChatMessage = {
      id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: "user",
      text: trimmed,
    };

    const nextMessages = [...messages, userMsg];
    setMessages(nextMessages);
    setInput("");
    setSending(true);

    try {
      const historyPayload = messages.map((m) => ({
        role: m.role,
        text: m.text,
      }));

      const res = await fetch("/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${patient}`,
        },
        body: JSON.stringify({
          message: trimmed,
          history: historyPayload,
        }),
      });

      const data = (await res.json()) as ChatApiResponse & { error?: string };
      if (!res.ok) {
        setErrorBanner(data.error || `Request failed with status ${res.status}`);
        return;
      }

      setLatestIntent(data.intent ?? null);
      if (data.confirmation) {
        setPendingConfirmation(data.confirmation);
      } else {
        setPendingConfirmation(null);
      }

      const assistantMsg: ChatMessage = {
        id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: "assistant",
        text: data.reply,
        emergency: data.emergency,
        intent: data.intent,
        confirmation: data.confirmation,
      };
      setMessages((prev) => [...prev, assistantMsg]);
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Failed to communicate with /api/chat",
      );
    } finally {
      setSending(false);
    }
  };

  const handleConfirmAction = async (confirmed: boolean) => {
    const proposalId =
      typeof pendingConfirmation?.proposal_id === "string"
        ? pendingConfirmation.proposal_id
        : "";
    if (!proposalId || confirming) return;

    setConfirming(true);
    setErrorBanner(null);

    try {
      const res = await fetch("/api/mock/api/appointments/confirm", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${patient}`,
        },
        body: JSON.stringify({
          proposal_id: proposalId,
          confirmed,
        }),
      });

      const data = (await res.json()) as Record<string, unknown>;
      setConfirmResult(data);

      if (res.ok && data.status === "success") {
        setPendingConfirmation(null);
        setMessages((prev) => [
          ...prev,
          {
            id: `sys-${Date.now()}`,
            role: "assistant",
            text: "Confirmed and saved via backend /api/appointments/confirm.",
          },
        ]);
        await loadAppointments(patient);
      } else if (res.ok && data.status === "cancelled") {
        setPendingConfirmation(null);
        setMessages((prev) => [
          ...prev,
          {
            id: `sys-${Date.now()}`,
            role: "assistant",
            text: "Proposal discarded. Nothing was changed.",
          },
        ]);
      } else {
        setErrorBanner(
          typeof data.message === "string" ? data.message : "Confirmation failed.",
        );
      }
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : "Failed to reach confirm endpoint.",
      );
    } finally {
      setConfirming(false);
    }
  };

  const handleResetSeed = async () => {
    if (resetting) return;
    setResetting(true);
    setErrorBanner(null);
    try {
      await fetch("/api/mock/reset", { method: "POST" });
      setMessages([]);
      setVoiceTranscript([]);
      setLatestIntent(null);
      setPendingConfirmation(null);
      setConfirmResult(null);
      await loadAppointments(patient);
    } catch {
      setErrorBanner("Could not reset mock store.");
    } finally {
      setResetting(false);
    }
  };

  const currentPatientObj = PATIENTS.find((p) => p.id === patient) ?? PATIENTS[0];
  const activeProposalId =
    typeof pendingConfirmation?.proposal_id === "string"
      ? pendingConfirmation.proposal_id
      : null;

  const isVoiceActive =
    voiceState === "CONNECTING" ||
    voiceState === "LISTENING" ||
    voiceState === "SPEAKING" ||
    voiceState === "PROCESSING";

  const statusMeta = VOICE_STATUS_META[voiceState];

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      {/* Top Bar Contract: 3 zones */}
      <header className="h-14 bg-white border-b border-slate-200 px-6 flex items-center justify-between gap-8 shrink-0">
        <a
          href="/test-console"
          onClick={(e) => {
            e.preventDefault();
            navigate("/test-console", "console");
          }}
          className="font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
        >
          ShifaCare AI
        </a>

        <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
          <button
            type="button"
            onClick={() => navigate("/test-console", "console")}
            className={`whitespace-nowrap shrink-0 py-1 transition-colors hover:text-slate-900 ${
              activeTab === "console"
                ? "text-teal-700 font-semibold border-b-2 border-teal-700"
                : ""
            }`}
          >
            Receptionist
          </button>
          <button
            type="button"
            onClick={() => navigate("/test-console", "appointments")}
            className={`whitespace-nowrap shrink-0 py-1 transition-colors hover:text-slate-900 ${
              activeTab === "appointments"
                ? "text-teal-700 font-semibold border-b-2 border-teal-700"
                : ""
            }`}
          >
            Appointments
          </button>
          <button
            type="button"
            onClick={() => navigate("/test-console", "doctors")}
            className={`whitespace-nowrap shrink-0 py-1 transition-colors hover:text-slate-900 ${
              activeTab === "doctors"
                ? "text-teal-700 font-semibold border-b-2 border-teal-700"
                : ""
            }`}
          >
            Doctors
          </button>
        </nav>

        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={handleResetSeed}
            disabled={resetting}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-teal-700 rounded-lg hover:bg-teal-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>{resetting ? "Resetting..." : "Reset Seed Data"}</span>
          </button>
        </div>
      </header>

      {/* Main Workspace */}
      <div className="flex-1 flex flex-col lg:flex-row min-h-0">
        {/* Left Sidebar */}
        <aside className="w-full lg:w-72 bg-white border-b lg:border-b-0 lg:border-r border-slate-200 p-5 flex flex-col gap-6 shrink-0">
          <div>
            <label
              htmlFor="patient-select"
              className="block text-xs font-semibold text-slate-700 mb-2"
            >
              Active Patient Session
            </label>
            <select
              id="patient-select"
              value={patient}
              onChange={(e) => setPatient(e.target.value as PatientKey)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-700"
            >
              {PATIENTS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label} ({p.id})
                </option>
              ))}
            </select>
            <p className="mt-2 text-xs text-slate-500">
              Bearer token: <span className="font-mono">{patient}</span>
              <span aria-hidden="true"> · </span>
              {currentPatientObj.note}
            </p>
          </div>

          <div className="border-t border-slate-200 pt-5">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-xs font-semibold text-slate-700">
                Patient Schedule
              </h2>
              <span className="text-xs font-mono tabular-nums text-slate-500">
                {appointments.filter((a) => a.status === "BOOKED").length} booked
              </span>
            </div>

            {loadingAppts ? (
              <p className="text-xs text-slate-500">Loading schedule...</p>
            ) : appointments.length === 0 ? (
              <p className="text-xs text-slate-500">
                No appointments found for {currentPatientObj.label}.
              </p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {appointments.map((appt) => (
                  <li key={appt.id} className="py-2.5 text-xs">
                    <div className="font-medium text-slate-900">{appt.doctor}</div>
                    <div className="mt-0.5 text-slate-600 font-mono tabular-nums">
                      {appt.date} at {appt.time}
                      <span aria-hidden="true"> · </span>
                      <span
                        className={
                          appt.status === "BOOKED"
                            ? "text-emerald-700 font-medium"
                            : "text-slate-400"
                        }
                      >
                        {appt.status}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="border-t border-slate-200 pt-5">
            <h2 className="text-xs font-semibold text-slate-700 mb-2">
              Clinic Reference Date
            </h2>
            <p className="text-xs text-slate-600 font-mono tabular-nums">
              Tuesday, 2026-12-15 · Asia/Karachi
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Route: <span className="font-mono">{routePath || "/test-console"}</span>
            </p>
          </div>
        </aside>

        {/* Main Content Viewport */}
        <main className="flex-1 min-w-0 p-6 flex flex-col gap-6">
          {activeTab === "appointments" ? (
            <section className="bg-white border border-slate-200 rounded-lg p-6">
              <h1 className="font-display text-lg font-semibold text-slate-900">
                {currentPatientObj.label} Appointments
              </h1>
              <p className="mt-1 text-sm text-slate-600">
                Live state in the booking store. Proposals never appear here until explicitly confirmed.
              </p>

              {appointments.length === 0 ? (
                <div className="mt-6 py-8 text-center border border-dashed border-slate-200 rounded-lg">
                  <p className="text-sm text-slate-600">No appointments yet for this patient.</p>
                </div>
              ) : (
                <div className="mt-5 overflow-x-auto">
                  <table className="w-full text-left border-collapse text-sm">
                    <thead>
                      <tr className="border-b border-slate-200 text-xs font-semibold text-slate-500">
                        <th className="py-2.5 pr-4">ID</th>
                        <th className="py-2.5 pr-4">Doctor</th>
                        <th className="py-2.5 pr-4">Date</th>
                        <th className="py-2.5 pr-4">Time</th>
                        <th className="py-2.5">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {appointments.map((appt) => (
                        <tr key={appt.id} className="hover:bg-slate-50">
                          <td className="py-2.5 pr-4 font-mono tabular-nums text-slate-600">
                            {appt.id}
                          </td>
                          <td className="py-2.5 pr-4 font-medium text-slate-900">
                            {appt.doctor}
                          </td>
                          <td className="py-2.5 pr-4 font-mono tabular-nums text-slate-700">
                            {appt.date}
                          </td>
                          <td className="py-2.5 pr-4 font-mono tabular-nums text-slate-700">
                            {appt.time}
                          </td>
                          <td className="py-2.5 font-medium text-xs">
                            <span
                              className={
                                appt.status === "BOOKED" ? "text-emerald-700" : "text-slate-500"
                              }
                            >
                              {appt.status}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          ) : activeTab === "doctors" ? (
            <section className="bg-white border border-slate-200 rounded-lg p-6">
              <h1 className="font-display text-lg font-semibold text-slate-900">
                Clinic Doctors & Working Hours
              </h1>
              <p className="mt-1 text-sm text-slate-600">
                30-minute appointment slots. Closed on Saturdays and Sundays.
              </p>

              <div className="mt-5 overflow-x-auto">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="border-b border-slate-200 text-xs font-semibold text-slate-500">
                      <th className="py-2.5 pr-4">Doctor</th>
                      <th className="py-2.5 pr-4">Specialty</th>
                      <th className="py-2.5 pr-4">Working Days</th>
                      <th className="py-2.5">Hours</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {doctors.map((doc) => (
                      <tr key={doc.id} className="hover:bg-slate-50">
                        <td className="py-2.5 pr-4 font-medium text-slate-900">{doc.name}</td>
                        <td className="py-2.5 pr-4 text-slate-700">{doc.specialty}</td>
                        <td className="py-2.5 pr-4 text-slate-600">
                          {doc.workingDays.map((d) => WEEKDAY_SHORT[d] ?? d).join(", ")}
                        </td>
                        <td className="py-2.5 font-mono tabular-nums text-slate-700">
                          {doc.startTime} – {doc.endTime}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : (
            <>
              {/* Workspace Toolbar: Voice vs Text mode switch */}
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h1 className="font-display text-lg font-semibold text-slate-900">
                    ShifaCare Family Clinic Receptionist
                  </h1>
                  <p className="text-xs text-slate-500">
                    Islamabad, Pakistan · {voiceModel} · Speak or type to book, reschedule, or cancel
                  </p>
                </div>

                <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
                  <button
                    type="button"
                    onClick={() => setInteractionMode("voice")}
                    className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      interactionMode === "voice"
                        ? "bg-white text-slate-900 shadow-sm"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    Voice Receptionist
                  </button>
                  <button
                    type="button"
                    onClick={() => setInteractionMode("text")}
                    className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      interactionMode === "text"
                        ? "bg-white text-slate-900 shadow-sm"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    Text Console
                  </button>
                </div>
              </div>

              {interactionMode === "voice" ? (
                <div className="flex-1 grid grid-cols-1 xl:grid-cols-12 gap-6 min-h-[500px]">
                  {/* Left: Voice Receptionist Control Stage */}
                  <section className="xl:col-span-5 bg-white border border-slate-200 rounded-lg p-6 flex flex-col items-center justify-between gap-6">
                    <div className="w-full flex items-center justify-between border-b border-slate-100 pb-4">
                      <div>
                        <h2 className="text-sm font-semibold text-slate-900">
                          ShifaCare Voice Receptionist
                        </h2>
                        <p className="text-xs text-slate-500">
                          Patient: {currentPatientObj.label}
                        </p>
                      </div>
                      <span
                        className={`text-xs font-mono font-semibold uppercase tracking-wide ${statusMeta.toneClass}`}
                      >
                        {statusMeta.label}
                      </span>
                    </div>

                    {/* Large Circular Microphone Button & Live State Visual */}
                    <div className="flex flex-col items-center justify-center py-4 gap-5">
                      <div className="relative flex items-center justify-center">
                        {/* Responsive listening ring */}
                        {voiceState === "LISTENING" && (
                          <div
                            aria-hidden="true"
                            className="absolute rounded-full bg-teal-500/15 transition-transform duration-100"
                            style={{
                              width: "128px",
                              height: "128px",
                              transform: `scale(${1 + micLevel * 0.45})`,
                            }}
                          />
                        )}
                        {voiceState === "SPEAKING" && (
                          <div
                            aria-hidden="true"
                            className="absolute rounded-full bg-emerald-500/15"
                            style={{
                              width: "128px",
                              height: "128px",
                            }}
                          />
                        )}

                        <button
                          type="button"
                          aria-label={
                            isVoiceActive
                              ? "End voice conversation"
                              : "Start voice conversation"
                          }
                          onClick={() => {
                            if (isVoiceActive) {
                              void disconnectVoice("DISCONNECTED", null);
                            } else {
                              void startVoiceConversation();
                            }
                          }}
                          className={`relative z-10 w-24 h-24 rounded-full flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-teal-500/40 ${
                            voiceState === "ERROR"
                              ? "bg-red-600 hover:bg-red-700 text-white"
                              : voiceState === "CONNECTING"
                                ? "bg-amber-600 hover:bg-amber-700 text-white"
                                : voiceState === "SPEAKING"
                                  ? "bg-emerald-700 hover:bg-emerald-800 text-white"
                                  : isVoiceActive
                                    ? "bg-teal-700 hover:bg-teal-800 text-white"
                                    : "bg-slate-900 hover:bg-teal-700 text-white"
                          }`}
                        >
                          {voiceState === "CONNECTING" || voiceState === "PROCESSING" ? (
                            <Loader2 className="w-9 h-9 animate-spin" />
                          ) : voiceState === "SPEAKING" ? (
                            <Volume2 className="w-9 h-9" />
                          ) : voiceState === "ERROR" ? (
                            <MicOff className="w-9 h-9" />
                          ) : (
                            <Mic className="w-9 h-9" />
                          )}
                        </button>
                      </div>

                      {/* Speaking Waveform / Listening Meter */}
                      <div className="h-8 flex items-center justify-center gap-1.5">
                        {voiceState === "SPEAKING" ? (
                          Array.from({ length: 7 }, (_, i) => (
                            <span
                              key={i}
                              className="w-1.5 h-7 rounded-full bg-emerald-600 voice-wave-bar"
                              style={{ animationDelay: `${i * 0.11}s` }}
                            />
                          ))
                        ) : voiceState === "LISTENING" ? (
                          Array.from({ length: 7 }, (_, i) => {
                            const heightPx = Math.max(
                              6,
                              Math.round(8 + micLevel * (18 + ((i * 5) % 10))),
                            );
                            return (
                              <span
                                key={i}
                                className="w-1.5 rounded-full bg-teal-600 transition-all duration-75"
                                style={{ height: `${heightPx}px` }}
                              />
                            );
                          })
                        ) : (
                          <span className="text-xs text-slate-500">
                            {voiceState === "CONNECTING"
                              ? "Connecting to Gemini Live..."
                              : voiceState === "PROCESSING"
                                ? "Running clinic booking tool..."
                                : "Audio idle"}
                          </span>
                        )}
                      </div>

                      <p className="text-xs text-center text-slate-600 max-w-xs">
                        {statusMeta.description}
                      </p>
                    </div>

                    {/* Explicit Start / End Conversation Controls & Error Alert */}
                    <div className="w-full space-y-3">
                      {voiceError && (
                        <div
                          role="alert"
                          className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800 flex items-start gap-2"
                        >
                          <AlertTriangle className="w-4 h-4 shrink-0 text-red-600 mt-0.5" />
                          <span>{voiceError}</span>
                        </div>
                      )}

                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          disabled={isVoiceActive}
                          onClick={() => void startVoiceConversation()}
                          className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-teal-700 rounded-lg hover:bg-teal-800 disabled:opacity-45 transition-colors whitespace-nowrap"
                        >
                          <Mic className="w-4 h-4" />
                          <span>
                            {voiceState === "CONNECTING"
                              ? "Connecting..."
                              : "Start Conversation"}
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={!isVoiceActive}
                          onClick={() => void disconnectVoice("DISCONNECTED", null)}
                          className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-slate-700 bg-slate-100 border border-slate-300 rounded-lg hover:bg-slate-200 disabled:opacity-45 transition-colors whitespace-nowrap"
                        >
                          <PhoneOff className="w-4 h-4" />
                          <span>End Conversation</span>
                        </button>
                      </div>
                    </div>
                  </section>

                  {/* Right: Live Conversation Transcript */}
                  <section className="xl:col-span-7 bg-white border border-slate-200 rounded-lg flex flex-col min-h-[460px]">
                    <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
                      <h2 className="text-sm font-semibold text-slate-900">
                        Live Conversation Transcript
                      </h2>
                      <button
                        type="button"
                        onClick={() => setVoiceTranscript([])}
                        className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Clear Transcript</span>
                      </button>
                    </div>

                    <div className="flex-1 p-5 overflow-y-auto space-y-3.5 max-h-[460px]">
                      {voiceTranscript.length === 0 ? (
                        <div className="py-12 text-center text-sm text-slate-500 space-y-2">
                          <p>
                            Start a voice conversation to speak with ShifaCare Voice Receptionist.
                          </p>
                          <p className="text-xs text-slate-400">
                            Try saying: &ldquo;I&apos;d like to book a dentist appointment on Friday&rdquo; or &ldquo;Check my appointments&rdquo;.
                          </p>
                        </div>
                      ) : (
                        voiceTranscript.map((entry) => {
                          if (entry.role === "emergency") {
                            return (
                              <div
                                key={entry.id}
                                role="alert"
                                className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900"
                              >
                                <div className="flex items-center gap-1.5 text-xs font-semibold text-red-700 mb-1">
                                  <AlertTriangle className="w-4 h-4" />
                                  <span>Emergency Notice</span>
                                </div>
                                <p>{entry.text}</p>
                              </div>
                            );
                          }

                          if (entry.role === "tool") {
                            return (
                              <div
                                key={entry.id}
                                className="rounded-md border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs text-slate-700"
                              >
                                <span className="font-mono font-semibold text-teal-800">
                                  {entry.toolName}
                                </span>
                                <span aria-hidden="true"> · </span>
                                <span>{entry.text}</span>
                              </div>
                            );
                          }

                          const isUser = entry.role === "user";
                          return (
                            <div
                              key={entry.id}
                              className={`flex flex-col ${
                                isUser ? "items-end" : "items-start"
                              }`}
                            >
                              <span className="text-xs text-slate-500 mb-1">
                                {isUser ? currentPatientObj.label : "ShifaCare Voice Receptionist"}
                              </span>
                              <div
                                className={`max-w-[85%] rounded-lg px-4 py-2.5 text-sm leading-relaxed ${
                                  isUser
                                    ? "bg-teal-700 text-white"
                                    : "bg-slate-100 text-slate-900 border border-slate-200"
                                }`}
                              >
                                <p>{entry.text}</p>
                              </div>
                            </div>
                          );
                        })
                      )}
                      <div ref={voiceEndRef} />
                    </div>

                    <form
                      onSubmit={sendVoiceTextMessage}
                      className="p-4 border-t border-slate-200 flex items-center gap-3"
                    >
                      <input
                        type="text"
                        disabled={!isVoiceActive || voiceState === "CONNECTING"}
                        value={voiceTextInput}
                        onChange={(e) => setVoiceTextInput(e.target.value)}
                        placeholder={
                          isVoiceActive
                            ? "Optional: type a message into the active voice session..."
                            : "Start a voice conversation to speak or send text..."
                        }
                        className="flex-1 rounded-lg border border-slate-300 px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 disabled:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-teal-700"
                      />
                      <button
                        type="submit"
                        disabled={
                          !isVoiceActive ||
                          voiceState === "CONNECTING" ||
                          !voiceTextInput.trim()
                        }
                        className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-teal-700 rounded-lg hover:bg-teal-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                      >
                        <Send className="w-4 h-4" />
                        <span>Send</span>
                      </button>
                    </form>
                  </section>
                </div>
              ) : (
                <>
                  {/* Quick One-Click Test Prompts */}
                  <section className="bg-white border border-slate-200 rounded-lg p-5">
                    <div className="flex items-center justify-between gap-4 mb-3">
                      <h2 className="font-display text-base font-semibold text-slate-900">
                        Acceptance Test Prompts
                      </h2>
                      <button
                        type="button"
                        onClick={() => {
                          setMessages([]);
                          setLatestIntent(null);
                          setPendingConfirmation(null);
                          setConfirmResult(null);
                          setErrorBanner(null);
                        }}
                        className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Clear Chat</span>
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {QUICK_TEST_MESSAGES.map((prompt) => (
                        <button
                          key={prompt}
                          type="button"
                          disabled={sending}
                          onClick={() => sendMessage(prompt)}
                          className="text-left text-xs px-3 py-2 rounded-md border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 hover:border-slate-300 disabled:opacity-50 transition-colors"
                        >
                          {prompt}
                        </button>
                      ))}
                    </div>
                  </section>

                  {errorBanner && (
                    <div
                      role="alert"
                      className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-sm text-red-800 flex items-center gap-2.5"
                    >
                      <AlertTriangle className="w-4 h-4 shrink-0 text-red-600" />
                      <span>{errorBanner}</span>
                    </div>
                  )}

                  {/* Two-column Chat + Inspector */}
                  <div className="flex-1 grid grid-cols-1 xl:grid-cols-12 gap-6 min-h-[460px]">
                    {/* Chat Panel */}
                    <section className="xl:col-span-7 bg-white border border-slate-200 rounded-lg flex flex-col min-h-[440px]">
                      <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
                        <h2 className="text-sm font-semibold text-slate-900">
                          Text Receptionist Chat
                        </h2>
                        <span className="text-xs text-slate-500 font-mono">
                          POST /api/chat
                        </span>
                      </div>

                      <div className="flex-1 p-5 overflow-y-auto space-y-4 max-h-[460px]">
                        {messages.length === 0 ? (
                          <div className="py-12 text-center text-sm text-slate-500">
                            Select a test message above or type a patient request below.
                          </div>
                        ) : (
                          messages.map((msg) => (
                            <div
                              key={msg.id}
                              className={`flex flex-col ${
                                msg.role === "user" ? "items-end" : "items-start"
                              }`}
                            >
                              <span className="text-xs text-slate-500 mb-1">
                                {msg.role === "user"
                                  ? currentPatientObj.label
                                  : "ShifaCare Receptionist"}
                              </span>
                              <div
                                className={`max-w-[85%] rounded-lg px-4 py-2.5 text-sm leading-relaxed ${
                                  msg.emergency
                                    ? "bg-red-50 border border-red-300 text-red-900"
                                    : msg.role === "user"
                                      ? "bg-teal-700 text-white"
                                      : "bg-slate-100 text-slate-900 border border-slate-200"
                                }`}
                              >
                                {msg.emergency && (
                                  <div className="flex items-center gap-1.5 text-xs font-semibold text-red-700 mb-1">
                                    <AlertTriangle className="w-3.5 h-3.5" />
                                    <span>Emergency Alert</span>
                                  </div>
                                )}
                                <p>{msg.text}</p>
                              </div>
                            </div>
                          ))
                        )}
                        {sending && (
                          <div className="text-xs text-slate-500">
                            Processing request...
                          </div>
                        )}
                        <div ref={chatEndRef} />
                      </div>

                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          sendMessage(input);
                        }}
                        className="p-4 border-t border-slate-200 flex items-center gap-3"
                      >
                        <input
                          type="text"
                          value={input}
                          onChange={(e) => setInput(e.target.value)}
                          placeholder="Type a patient message (English or Roman Urdu)..."
                          className="flex-1 rounded-lg border border-slate-300 px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-teal-700"
                        />
                        <button
                          type="submit"
                          disabled={sending || !input.trim()}
                          className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-teal-700 rounded-lg hover:bg-teal-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                        >
                          <Send className="w-4 h-4" />
                          <span>Send</span>
                        </button>
                      </form>
                    </section>

                    {/* Inspector & Confirmation Panel */}
                    <section className="xl:col-span-5 bg-white border border-slate-200 rounded-lg p-5 flex flex-col gap-5">
                      <div>
                        <h2 className="text-sm font-semibold text-slate-900">
                          Confirmation & Intent Inspector
                        </h2>
                        <p className="mt-0.5 text-xs text-slate-500">
                          Verify extracted intent and confirm proposed changes via the backend.
                        </p>
                      </div>

                      {activeProposalId ? (
                        <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 space-y-3">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-amber-900">
                              Confirmation Required
                            </span>
                            <span className="text-xs font-mono tabular-nums text-amber-800">
                              {activeProposalId}
                            </span>
                          </div>
                          <p className="text-xs text-amber-900">
                            Nothing has changed yet. Click Confirm Change to apply proposal{" "}
                            <span className="font-mono">{activeProposalId}</span>.
                          </p>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={confirming}
                              onClick={() => handleConfirmAction(true)}
                              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              <span>
                                {confirming ? "Confirming..." : "Confirm Change"}
                              </span>
                            </button>
                            <button
                              type="button"
                              disabled={confirming}
                              onClick={() => handleConfirmAction(false)}
                              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                            >
                              Discard
                            </button>
                          </div>
                        </div>
                      ) : confirmResult ? (
                        <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 space-y-2">
                          <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-900">
                            <CheckCircle2 className="w-4 h-4 text-emerald-700" />
                            <span>Backend Confirmation Response</span>
                          </div>
                          <pre className="text-xs font-mono text-emerald-950 overflow-x-auto">
                            {JSON.stringify(confirmResult, null, 2)}
                          </pre>
                        </div>
                      ) : (
                        <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs text-slate-600">
                          No pending proposal. Ask to book, reschedule, or cancel an appointment to generate a proposal card.
                        </div>
                      )}

                      <div className="border-t border-slate-200 pt-4">
                        <h3 className="text-xs font-semibold text-slate-700 mb-2">
                          Extracted Intent
                        </h3>
                        {latestIntent ? (
                          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                            <div>
                              <dt className="text-slate-500">Intent</dt>
                              <dd className="font-mono font-semibold text-slate-900">
                                {latestIntent.intent}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-slate-500">Doctor</dt>
                              <dd className="text-slate-900">
                                {latestIntent.doctor ?? "null"}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-slate-500">Date</dt>
                              <dd className="font-mono tabular-nums text-slate-900">
                                {latestIntent.date ?? "null"}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-slate-500">Time</dt>
                              <dd className="font-mono tabular-nums text-slate-900">
                                {latestIntent.time ?? "null"}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-slate-500">Specialty</dt>
                              <dd className="text-slate-900">
                                {latestIntent.specialty ?? "null"}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-slate-500">Language</dt>
                              <dd className="font-mono text-slate-900">
                                {latestIntent.language ?? "null"}
                              </dd>
                            </div>
                          </dl>
                        ) : (
                          <p className="text-xs text-slate-500">No intent parsed yet.</p>
                        )}
                      </div>

                      <div className="border-t border-slate-200 pt-4 flex-1 flex flex-col min-h-0">
                        <h3 className="text-xs font-semibold text-slate-700 mb-2">
                          Raw Confirmation JSON
                        </h3>
                        <pre className="flex-1 rounded-lg bg-slate-900 text-slate-100 p-3.5 text-xs font-mono overflow-auto max-h-56">
                          {pendingConfirmation
                            ? JSON.stringify(pendingConfirmation, null, 2)
                            : "No confirmation payload active"}
                        </pre>
                      </div>
                    </section>
                  </div>
                </>
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
