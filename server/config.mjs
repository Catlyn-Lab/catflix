// Settings from `.env` (see `.env.example`). The server reads the web app's VITE_* source settings
// too, so each address is written once.
import fs from "node:fs";
import path from "node:path";

export const root = path.join(import.meta.dirname, "..");
const file = path.join(root, ".env");
if (fs.existsSync(file)) process.loadEnvFile(file);

const env = process.env;
const list = (value) =>
  (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
const number = (value, fallback) =>
  Number.isFinite(Number(value)) && value !== "" ? Number(value) : fallback;
const trimSlash = (value) => (value ?? "").replace(/\/+$/, "");

const publicUrl = trimSlash(env.PUBLIC_URL) || `http://localhost:${env.PORT || 8110}`;

export const config = {
  port: number(env.PORT, 8110),
  publicUrl,
  secureCookies: publicUrl.startsWith("https://"),
  dbPath: path.resolve(root, env.DB_PATH || "data/catflix.db"),
  /** Pages allowed to call the account, sync and subtitle routes with credentials. */
  allowedOrigins: new Set([new URL(publicUrl).origin, ...list(env.ALLOWED_ORIGINS)]),
  sessionDays: number(env.SESSION_DAYS, 180),

  google: {
    clientId: env.GOOGLE_CLIENT_ID ?? "",
    clientSecret: env.GOOGLE_CLIENT_SECRET ?? "",
  },

  catalogueHosts: list(env.VITE_CATALOGUE_HOSTS),
  lockedHosts: list(env.VITE_LOCKED_HOSTS),
  lockedReferer: env.VITE_LOCKED_REFERER ?? "",

  /** Machine translation: `google` (batch endpoint) and `mymemory`, tried in order. */
  translators: list(env.TRANSLATORS || "google,mymemory"),
  googleTranslateUrl: env.GOOGLE_TRANSLATE_URL ?? "",
  myMemoryUrl: env.MYMEMORY_URL ?? "",
  guestJobsPerHour: number(env.GUEST_SUBTITLE_JOBS_PER_HOUR, 6),

  ai: {
    baseUrl: trimSlash(env.AI_BASE_URL),
    apiKey: env.AI_API_KEY ?? "",
    model: env.AI_MODEL ?? "",
    // "anthropic" (Messages API) or "openai" (any OpenAI-compatible chat endpoint); guessed from the URL.
    provider: env.AI_PROVIDER || (/anthropic\.com/.test(env.AI_BASE_URL ?? "") ? "anthropic" : "openai"),
    dailyCharacters: number(env.AI_DAILY_CHARACTERS, 200_000),
    // All viewers together, per day: a ceiling on what the AI can cost.
    globalDailyCharacters: number(env.AI_GLOBAL_DAILY_CHARACTERS, 2_000_000),
    // Reasoning models think before answering; "none" or "low" makes them much faster. Empty: not sent.
    reasoningEffort: env.AI_REASONING_EFFORT ?? "",
    // Batches translated at the same time (the earliest first).
    concurrency: Math.max(1, Math.min(8, number(env.AI_CONCURRENCY, 4))),
  },
  // Asian drama subtitles: "original" (the drama's own files) or "alternative" (looked up on the
  // subtitle services below, the drama's own files only when nothing is found).
  dramaSubtitles: env.DRAMA_SUBTITLES === "alternative" ? "alternative" : "original",
  subdl: {
    apiKey: env.SUBDL_API_KEY ?? "",
    apiUrl: trimSlash(env.SUBDL_API_URL || "https://api.subdl.com/api/v1/subtitles"),
    downloadUrl: trimSlash(env.SUBDL_DOWNLOAD_URL || "https://dl.subdl.com"),
  },
  opensubtitles: {
    apiKey: env.OPENSUBTITLES_API_KEY ?? "",
    apiUrl: trimSlash(env.OPENSUBTITLES_API_URL || "https://api.opensubtitles.com/api/v1"),
    // Optional: an account raises the daily download allowance.
    username: env.OPENSUBTITLES_USERNAME ?? "",
    password: env.OPENSUBTITLES_PASSWORD ?? "",
  },
  // Languages looked up, as two-letter codes.
  alternativeLanguages: (env.ALTERNATIVE_SUBTITLE_LANGUAGES || "en,id")
    .split(",")
    .map((code) => code.trim().toLowerCase())
    .filter(Boolean),
};

export const googleReady = () => Boolean(config.google.clientId && config.google.clientSecret);
// Anthropic needs a key; a local OpenAI-compatible server may not.
export const aiReady = () =>
  Boolean(config.ai.baseUrl && config.ai.model && (config.ai.provider !== "anthropic" || config.ai.apiKey));
