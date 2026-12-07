const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({ origin: "*" }));
app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public")));

const metadataCache = new Map();
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MIN_DURATION_SEC = 60;

function getCached(key) {
  const entry = metadataCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL_MS) {
    metadataCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCached(key, data) {
  if (metadataCache.size > 3000) {
    metadataCache.delete(metadataCache.keys().next().value);
  }
  metadataCache.set(key, { data, ts: Date.now() });
}

function fetchWithTimeout(url, options = {}, timeoutMs = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() =>
    clearTimeout(timer)
  );
}

function parseQueryParts(query) {
  const parts = query.split(/\s+-\s+/);
  if (parts.length >= 2) {
    return {
      expectedArtist: parts[0].trim(),
      expectedTitle: parts.slice(1).join(" - ").trim()
    };
  }
  return { expectedArtist: "", expectedTitle: query.trim() };
}

function normalizeText(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Strict original-version filter (blocks remixes, slowed/reverb, covers, live edits)
function isAuthenticOriginal({ query, candidateTitle, candidateChannel }) {
  const qLower = query.toLowerCase();
  const combined = `${String(candidateTitle || "").toLowerCase()} ${String(
    candidateChannel || ""
  ).toLowerCase()}`;

  const bannedTerms = [
    "remix", "rmx", "cover", "nightcore", "slowed", "sped up", "speed up",
    "reverb", "karaoke", "instrumental", "tribute", "8d", "bootleg",
    "mashup", "parody", "edit", "flip", "rework", "live", "acoustic",
    "demo", "session", "lo-fi", "lofi", "pitched", "bass boosted"
  ];

  for (const term of bannedTerms) {
    if (!qLower.includes(term) && combined.includes(term)) {
      return false;
    }
  }

  const { expectedArtist, expectedTitle } = parseQueryParts(query);
  const haystack = `${normalizeText(candidateChannel)} ${normalizeText(candidateTitle)}`;

  const titleWords = normalizeText(expectedTitle)
    .split(" ")
    .filter((w) => w.length > 2);
  if (titleWords.length > 0 && !titleWords.every((w) => haystack.includes(w))) {
    return false;
  }

  if (expectedArtist) {
    const normArtist = normalizeText(expectedArtist);
    if (normArtist && !haystack.includes(normArtist)) {
      return false;
    }
  }

  return true;
}

// Score official Topic / VEVO / Artist channels above third-party uploaders
function scoreOfficialChannel(channelTitle, expectedArtist) {
  const ch = String(channelTitle || "").toLowerCase();
  const artist = String(expectedArtist || "").toLowerCase();
  let score = 0;
  if (ch.includes("- topic")) score += 50;
  if (ch.includes("vevo")) score += 45;
  if (artist && ch === artist) score += 40;
  if (artist && ch.includes(artist)) score += 20;
  return score;
}

// Official YouTube Data API v3 Metadata Lookup (Music Category 10, Embeddable)
async function resolveOfficialYouTubeVideoId(query) {
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) return null;

  const { expectedArtist } = parseQueryParts(query);
  const searchUrl =
    `https://www.googleapis.com/youtube/v3/search` +
    `?part=snippet` +
    `&type=video` +
    `&videoCategoryId=10` +
    `&videoEmbeddable=true` +
    `&maxResults=8` +
    `&q=${encodeURIComponent(`${query} official audio`)}` +
    `&key=${encodeURIComponent(apiKey)}`;

  const res = await fetchWithTimeout(searchUrl, {}, 7000);
  if (!res.ok) return null;
  const data = await res.json();

  const candidates = (data.items || [])
    .filter((item) =>
      isAuthenticOriginal({
        query,
        candidateTitle: item.snippet?.title,
        candidateChannel: item.snippet?.channelTitle
      })
    )
    .map((item) => ({
      videoId: item.id?.videoId,
      title: item.snippet?.title,
      channel: item.snippet?.channelTitle,
      score: scoreOfficialChannel(item.snippet?.channelTitle, expectedArtist)
    }))
    .filter((c) => c.videoId)
    .sort((a, b) => b.score - a.score);

  return candidates[0] || null;
}

// Fallback: Open-catalog Audius stream URL for tracks with public stream endpoints
async function resolveAudiusStream(query) {
  try {
    const hostsRes = await fetchWithTimeout("https://api.audius.co", {}, 5000);
    const hostsJson = await hostsRes.json();
    const host = hostsJson.data?.[0] || "https://discoveryprovider.audius.co";

    const res = await fetchWithTimeout(
      `${host}/v1/tracks/search?query=${encodeURIComponent(query)}&limit=10`,
      {},
      7000
    );
    if (!res.ok) return null;
    const data = await res.json();

    const track = (data.data || []).find(
      (t) =>
        Number(t.duration || 0) >= MIN_DURATION_SEC &&
        isAuthenticOriginal({
          query,
          candidateTitle: t.title,
          candidateChannel: t.user?.name || t.user?.handle || ""
        })
    );

    if (!track) return null;
    return `${host}/v1/tracks/${track.id}/stream`;
  } catch {
    return null;
  }
}

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    youtubeApiConfigured: Boolean(process.env.YOUTUBE_API_KEY),
    cachedTracks: metadataCache.size
  });
});

// Unified official metadata endpoint for frontend playback
app.get("/api/resolve", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.status(400).json({ error: "Missing query" });

  const key = q.toLowerCase();
  const cached = getCached(key);
  if (cached) return res.json(cached);

  const ytMatch = await resolveOfficialYouTubeVideoId(q);
  if (ytMatch) {
    const payload = {
      type: "youtube_embed",
      videoId: ytMatch.videoId,
      title: ytMatch.title,
      channel: ytMatch.channel
    };
    setCached(key, payload);
    return res.json(payload);
  }

  const audiusUrl = await resolveAudiusStream(q);
  if (audiusUrl) {
    const payload = {
      type: "direct_audio",
      audioUrl: audiusUrl
    };
    setCached(key, payload);
    return res.json(payload);
  }

  res.status(404).json({ error: "No verified original track found" });
});

// Official iTunes catalog metadata search (filters out clips < 60s)
app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.json({ tracks: [] });
  try {
    const r = await fetchWithTimeout(
      `https://itunes.apple.com/search?term=${encodeURIComponent(
        q
      )}&media=music&limit=20`,
      {},
      6000
    );
    const data = await r.json();
    const tracks = (data.results || [])
      .filter((item) => (item.trackTimeMillis || 0) >= MIN_DURATION_SEC * 1000)
      .map((item) => ({
        title: item.trackName,
        artist: item.artistName,
        album: item.collectionName || "",
        duration: Math.round((item.trackTimeMillis || 180000) / 1000),
        cover: (item.artworkUrl100 || "").replace("100x100", "300x300"),
        query: `${item.artistName} - ${item.trackName}`
      }));
    res.json({ tracks });
  } catch {
    res.status(500).json({ tracks: [] });
  }
});

app.listen(PORT, () => {
  console.log(`Aetheris official metadata server running on port ${PORT}`);
});
