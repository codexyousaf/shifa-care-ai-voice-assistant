import crypto from "node:crypto";

export interface VoiceTokenPayload {
  accessToken: string;
  userId: string;
  liveToken?: string;
}

interface RawTokenClaims {
  at: string;
  sub: string;
  lt?: string;
  exp: number;
}

const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

function getVoiceTokenKey(): Buffer {
  const secret = process.env.VOICE_TOKEN_SECRET?.trim() ?? "";
  if (!/^[0-9a-fA-F]{64}$/.test(secret)) {
    throw new Error(
      "VOICE_TOKEN_SECRET must be a 64-character hex string (32 bytes).",
    );
  }
  return Buffer.from(secret, "hex");
}

export function issueVoiceToken(
  accessToken: string,
  userId: string,
  ttlSec = 900,
  liveToken?: string,
): string {
  const key = getVoiceTokenKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const claims: RawTokenClaims = {
    at: accessToken,
    sub: userId,
    ...(liveToken ? { lt: liveToken } : {}),
    exp: Math.floor(Date.now() / 1000) + ttlSec,
  };

  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(claims), "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return Buffer.concat([iv, authTag, ciphertext]).toString("base64url");
}

export function openVoiceToken(token: string | null | undefined): VoiceTokenPayload | null {
  if (!token || typeof token !== "string") return null;

  const key = getVoiceTokenKey();
  let combined: Buffer;
  try {
    combined = Buffer.from(token, "base64url");
  } catch {
    return null;
  }

  if (combined.length < IV_LENGTH + AUTH_TAG_LENGTH + 1) {
    return null;
  }

  const iv = combined.subarray(0, IV_LENGTH);
  const authTag = combined.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
  const ciphertext = combined.subarray(IV_LENGTH + AUTH_TAG_LENGTH);

  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");

    const parsed = JSON.parse(decrypted) as Partial<RawTokenClaims>;
    if (
      typeof parsed.at !== "string" ||
      !parsed.at ||
      typeof parsed.sub !== "string" ||
      !parsed.sub ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }

    if (Date.now() / 1000 >= parsed.exp) {
      return null;
    }

    const result: VoiceTokenPayload = {
      accessToken: parsed.at,
      userId: parsed.sub,
    };
    if (typeof parsed.lt === "string" && parsed.lt) {
      result.liveToken = parsed.lt;
    }
    return result;
  } catch {
    return null;
  }
}
