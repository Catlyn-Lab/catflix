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
  embedBase: trimSlash(env.VITE_EMBED_BASE),
  animeBridge: trimSlash(env.VITE_ANIME_BRIDGE),
  dramaSite: trimSlash(env.VITE_DRAMA_SITE),
  animeSite: trimSlash(env.VITE_ANIME_SITE),
  animeResolve: trimSlash(env.VITE_ANIME_RESOLVE),
  /** Public reader for sources that refuse this server (the drama site at times). */
  reader: env.VITE_READER_URL ?? "",
  /** Hosts whose anime and drama subtitle files may be translated (besides the source sites). */
  subtitleHosts: list(env.SUBTITLE_SOURCE_HOSTS || env.VITE_DIRECT_HOSTS),
  /** Analytics: an IP location service with `{ip}` in its address (when no CDN headers say). */
  geoipUrl: env.GEOIP_URL ?? "",

  /** "Trending on…" rows (see trending.mjs): ranking data only, matched to Catflix's catalogue. */
  trending: {
    // Netflix publishes its weekly Top 10 as data files (global, and per country).
    netflixUrl: trimSlash(env.NETFLIX_TOP10_URL || "https://www.netflix.com/tudum/top10/data"),
    // A country's own Top 10 (two-letter code) instead of the global one; empty = global.
    region: (env.TRENDING_REGION ?? "").toUpperCase(),
    // Countries whose Netflix TV Top 10 makes the Asian drama trending list.
    dramaCountries: list(env.DRAMA_TRENDING_COUNTRIES || "KR,TW,TH"),
    // Other platforms need TMDB's watch-provider data: name:providerId pairs, in a region.
    tmdbKey: env.TMDB_API_KEY ?? "",
    // TMDB's "API Read Access Token" (sent as a Bearer header); used instead of the key when set.
    tmdbToken: env.TMDB_READ_TOKEN ?? "",
    tmdbUrl: trimSlash(env.TMDB_API_URL || "https://api.themoviedb.org/3"),
    providers: list(env.TRENDING_PROVIDERS || "disney:337,max:1899,prime:9,apple:350").map((pair) => {
      const [name, id] = pair.split(":");
      return { name, id: Number(id) };
    }),
    providerRegion: (env.TRENDING_PROVIDER_REGION || "US").toUpperCase(),
    // Anime: MyAnimeList (through the Jikan API) first, AniList when it does not answer.
    jikanUrl: trimSlash(env.JIKAN_API_URL || "https://api.jikan.moe/v4"),
    anilistUrl: trimSlash(env.ANILIST_API_URL || "https://graphql.anilist.co"),
    refreshHours: number(env.TRENDING_REFRESH_HOURS, 12),
  },
  lockedHosts: list(env.VITE_LOCKED_HOSTS),
  lockedReferer: env.VITE_LOCKED_REFERER ?? "",

  /** Machine translation: `google` (batch endpoint) and `mymemory`, tried in order. */
  translators: list(env.TRANSLATORS || "google,mymemory"),
  googleTranslateUrl: env.GOOGLE_TRANSLATE_URL ?? "",
  myMemoryUrl: env.MYMEMORY_URL ?? "",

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
    v3Url: trimSlash(env.OPENSUBTITLES_V3_URL || "https://opensubtitles-v3.strem.io"),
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
