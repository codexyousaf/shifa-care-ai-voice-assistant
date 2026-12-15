export const EMERGENCY_MESSAGE =
  "Your symptoms may require urgent medical attention. Please call 1122 or go to the nearest emergency department now. Do not wait for an appointment.";

const EMERGENCY_PATTERNS: RegExp[] = [
  /\bchest\s+(?:pain|tightness|pressure)\b/,
  /\bpain\s+in\s+(?:my\s+|the\s+)?chest\b/,
  /\b(?:cant|cannot|unable\s+to|difficulty|trouble)\s+(?:in\s+)?breath(?:ing|e)\b/,
  /\bshortness\s+of\s+breath\b/,
  /\bheart\s+attack\b/,
  /\bunconscious\b/,
  /\bnot\s+breathing\b/,
  /\bsevere\s+bleeding\b/,
  /\bstroke\b/,
  // Roman Urdu emergency phrases
  /\bseene\s+mein\s+dard\b/,
  /\bsaans\s+nahi\b/,
  /\bdil\s+ka\s+dora\b/,
];

export function isEmergency(message: string | null | undefined): boolean {
  if (!message) return false;
  const cleaned = message
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return false;
  return EMERGENCY_PATTERNS.some((pattern) => pattern.test(cleaned));
}
