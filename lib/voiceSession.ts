import { GoogleGenAI } from "@google/genai";
import { issueVoiceToken } from "./voiceToken.ts";

export const GEMINI_LIVE_MODEL = "gemini-4-live";

let cachedAuthClient: { key: string; client: GoogleGenAI } | null = null;

function getEphemeralAuthClient(apiKey: string): GoogleGenAI {
  if (cachedAuthClient && cachedAuthClient.key === apiKey) {
    return cachedAuthClient.client;
  }
  const client = new GoogleGenAI({
    apiKey,
    apiVersion: "v1alpha",
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
  cachedAuthClient = { key: apiKey, client };
  return client;
}

export interface VoiceSessionResult {
  voiceToken: string;
  wsPath: string;
  model: string;
  expiresAt: string;
}

export interface CreateVoiceSessionError {
  statusCode: number;
  error: string;
}

export async function createEphemeralLiveToken(
  ttlSeconds = 900,
  deps?: {
    createToken?: (opts: {
      uses: number;
      expireTime: string;
      newSessionExpireTime: string;
    }) => Promise<{ name?: string }>;
  },
): Promise<{ tokenName: string; expiresAt: string }> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey && !deps?.createToken) {
    throw new Error("GEMINI_API_KEY is not configured on the server.");
  }

  const nowMs = Date.now();
  const expireTime = new Date(nowMs + ttlSeconds * 1000).toISOString();
  const newSessionExpireTime = new Date(nowMs + Math.min(ttlSeconds, 120) * 1000).toISOString();

  let tokenResponse: { name?: string };
  if (deps?.createToken) {
    tokenResponse = await deps.createToken({
      uses: 1,
      expireTime,
      newSessionExpireTime,
    });
  } else {
    const client = getEphemeralAuthClient(apiKey!);
    tokenResponse = await client.authTokens.create({
      config: {
        uses: 1,
        expireTime,
        newSessionExpireTime,
      },
    });
  }

  const tokenName = typeof tokenResponse?.name === "string" ? tokenResponse.name.trim() : "";
  if (!tokenName) {
    throw new Error("Gemini ephemeral token endpoint returned an empty token.");
  }

  return { tokenName, expiresAt: expireTime };
}

async function resolveAuthenticatedUser(
  bearerToken: string,
): Promise<{ ok: true; userId: string } | { ok: false; statusCode: number; error: string }> {
  const supabaseUrl = process.env.SUPABASE_URL?.trim()?.replace(/\/+$/, "");
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY?.trim();

  if (supabaseUrl && supabaseAnonKey) {
    try {
      const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          apikey: supabaseAnonKey,
        },
      });

      if (!userRes.ok) {
        return { ok: false, statusCode: 401, error: "Invalid session token" };
      }

      const user = (await userRes.json()) as { id?: unknown };
      if (typeof user?.id !== "string" || !user.id.trim()) {
        return { ok: false, statusCode: 401, error: "Invalid user identity" };
      }

      return { ok: true, userId: user.id.trim() };
    } catch {
      return { ok: false, statusCode: 401, error: "Unable to verify session token" };
    }
  }

  const mockEnabled =
    process.env.MOCK === "true" ||
    (process.env.NODE_ENV !== "production" && process.env.MOCK !== "false");

  if (mockEnabled) {
    const cleaned = bearerToken.trim().toLowerCase();
    if (!cleaned) {
      return { ok: false, statusCode: 401, error: "Missing patient identity" };
    }
    return { ok: true, userId: `mock:${cleaned}` };
  }

  return {
    ok: false,
    statusCode: 500,
    error: "Supabase auth configuration is missing",
  };
}

export async function createVoiceSession(
  bearerToken: string,
  deps?: {
    createToken?: (opts: {
      uses: number;
      expireTime: string;
      newSessionExpireTime: string;
    }) => Promise<{ name?: string }>;
  },
): Promise<{ ok: true; data: VoiceSessionResult } | { ok: false; error: CreateVoiceSessionError }> {
  const auth = await resolveAuthenticatedUser(bearerToken);
  if (!auth.ok) {
    return {
      ok: false,
      error: { statusCode: auth.statusCode, error: auth.error },
    };
  }

  try {
    const ttlSeconds = 900;
    const { tokenName, expiresAt } = await createEphemeralLiveToken(ttlSeconds, deps);
    const voiceToken = issueVoiceToken(bearerToken, auth.userId, ttlSeconds, tokenName);

    return {
      ok: true,
      data: {
        voiceToken,
        wsPath: "/api/voice/live",
        model: GEMINI_LIVE_MODEL,
        expiresAt,
      },
    };
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? err.message
        : "Failed to create Gemini Live session credentials.";
    return {
      ok: false,
      error: { statusCode: 500, error: message },
    };
  }
}
