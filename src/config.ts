import { normalizePhone } from "./phone.ts";

const env = process.env;
const str = (key: string, fallback = "") => env[key]?.trim() || fallback;
const int = (key: string, fallback: number, min: number, max: number) => {
  const n = Number(str(key, String(fallback)));
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} must be a whole number from ${min} to ${max}`);
  return n;
};
const phone = (key: string) => {
  const raw = str(key);
  if (!raw) return "";
  const p = normalizePhone(raw);
  if (!p) throw new Error(`${key} is not a valid phone number`);
  return p;
};

export type Language = "en-IN" | "hi-IN";

export const config = {
  ownerName: str("OWNER_NAME", "the owner"),
  ownerPhone: phone("OWNER_PHONE"),
  timezone: str("TIMEZONE", "Asia/Kolkata"),
  password: str("DASHBOARD_PASSWORD"),
  port: int("PORT", 3000, 1, 65535),
  publicUrl: str("PUBLIC_URL", str("RENDER_EXTERNAL_URL", "http://localhost:3000")).replace(/\/+$/, ""),
  model: str("CLAUDE_MODEL", "claude-opus-5-6"),
  plivo: { id: str("PLIVO_AUTH_ID"), token: str("PLIVO_AUTH_TOKEN"), number: phone("PLIVO_NUMBER") },
  language: (str("DEFAULT_LANGUAGE", "en-IN") === "hi-IN" ? "hi-IN" : "en-IN") as Language,
  voices: { "en-IN": str("VOICE_EN", "Polly.Raveena"), "hi-IN": str("VOICE_HI", "Polly.Aditi") } as Record<Language, string>,
  /** How Plivo listens. See .env.example. */
  speech: {
    model: str("SPEECH_MODEL", "default"),
    endSeconds: str("SPEECH_END_SECONDS", "2") === "auto" ? "auto" : String(int("SPEECH_END_SECONDS", 2, 2, 10)),
    interruptible: str("INTERRUPTIBLE", "no") === "yes",
  },
  /** Optional: listens in Hindi and English far better than Plivo does. */
  sarvam: { key: str("SARVAM_API_KEY"), model: str("SARVAM_MODEL", "saaras:v4"), url: str("SARVAM_URL", "wss://api.sarvam.ai") },
  callFrom: int("CALL_FROM_HOUR", 9, 0, 23),
  callUntil: int("CALL_UNTIL_HOUR", 21, 1, 24),
  maxAttempts: int("MAX_ATTEMPTS", 3, 1, 10),
  retryMinutes: int("RETRY_MINUTES", 15, 1, 1440),
  telegram: { token: str("TELEGRAM_BOT_TOKEN"), chat: str("TELEGRAM_CHAT_ID") },
  dataDir: str("DATA_DIR", "./data"),
};

if (config.callFrom >= config.callUntil) throw new Error("CALL_FROM_HOUR must be before CALL_UNTIL_HOUR");

export const phoneReady = () => !!(config.plivo.id && config.plivo.token && config.plivo.number);
