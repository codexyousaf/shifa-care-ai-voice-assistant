import "dotenv/config";
import crypto from "node:crypto";
import http from "node:http";
import express from "express";
import fs from "fs";
import path from "path";
import { createServer as createViteServer } from "vite";
import { CLINIC_TODAY, TZ } from "./lib/clinic.ts";
import { handleChat } from "./lib/chat.ts";
import { isEmergency } from "./lib/emergency.ts";
import { understand, type ChatTurn } from "./lib/gemini.ts";
import { attachGeminiLiveWebSocket } from "./lib/geminiLive.ts";
import { createMockRouter, MockBookingStore } from "./lib/mockBackend.ts";
import { createVoiceSession } from "./lib/voiceSession.ts";

export interface CreateAppOptions {
  mockStore?: MockBookingStore;
  enableMock?: boolean;
}

function extractBearerToken(header: string | undefined): string {
  if (!header) return "";
  const trimmed = header.trim();
  const match = /^Bearer\s+(.+)$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

export function createApp(options: CreateAppOptions = {}) {
  const app = express();
  app.use(express.json());

  const enableMock =
    options.enableMock ??
    (process.env.MOCK === "true" ||
      (process.env.NODE_ENV !== "production" && process.env.MOCK !== "false"));

  if (enableMock) {
    const store = options.mockStore ?? new MockBookingStore();
    app.use("/api/mock", createMockRouter(store));
  }

  app.get("/api/health", (_req, res) => {
    res.json({
      status: "ok",
      clinicToday: CLINIC_TODAY,
      timezone: TZ,
      mock: enableMock,
      voiceProvider: "gemini-live",
    });
  });

  app.post("/api/ai/understand", async (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: "Missing Authorization header" });
      return;
    }

    const body = (req.body ?? {}) as { message?: unknown; history?: unknown };
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!message) {
      res.status(400).json({ error: "Message is required" });
      return;
    }

    if (isEmergency(message)) {
      res.json({ intent: "EMERGENCY" });
      return;
    }

    const history = Array.isArray(body.history) ? (body.history as ChatTurn[]) : [];
    const intent = await understand(message, history);
    res.json(intent);
  });

  app.post("/api/chat", async (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: "Missing Authorization header" });
      return;
    }

    const body = (req.body ?? {}) as { message?: unknown; history?: unknown };
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!message) {
      res.status(400).json({ error: "Message is required" });
      return;
    }

    const history = Array.isArray(body.history) ? (body.history as ChatTurn[]) : [];
    const result = await handleChat(message, history, token);
    res.json(result);
  });

  app.post("/api/voice/session", async (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: "Missing Authorization header" });
      return;
    }

    const result = await createVoiceSession(token);
    if (!result.ok) {
      res.status(result.error.statusCode).json({ error: result.error.error });
      return;
    }

    res.json(result.data);
  });

  return app;
}

async function startServer() {
  const PORT = Number(process.env.PORT || 3000);
  if (
    !process.env.BACKEND_BASE_URL &&
    (process.env.MOCK === "true" ||
      (process.env.NODE_ENV !== "production" && process.env.MOCK !== "false"))
  ) {
    process.env.BACKEND_BASE_URL = `http://127.0.0.1:${PORT}/api/mock`;
  }

  if (
    process.env.NODE_ENV !== "production" &&
    !process.env.VOICE_TOKEN_SECRET?.trim()
  ) {
    process.env.VOICE_TOKEN_SECRET = crypto.randomBytes(32).toString("hex");
  }

  const app = createApp();
  const httpServer = http.createServer(app);
  attachGeminiLiveWebSocket(httpServer);

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), "dist");
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get("*", (_req, res) => {
        res.sendFile(path.join(distDir, "index.html"));
      });
    }
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`ShifaCare AI server running on http://localhost:${PORT}`);
  });
}

const isMainModule =
  typeof process !== "undefined" &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isMainModule) {
  startServer();
}
