const express = require("express");
const cors = require("cors");
const { execFile } = require("child_process");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({ origin: "*" }));
app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public")));

// 1. In-memory caches (4-hour TTL for stream URLs)
const streamCache = new Map();
const inFlightResolutions = new Map();
const CACHE_TTL_MS = 4 * 60 * 60 * 1000;

let cachedScClientId = null;
let scClientIdFetchedAt = 0;

function getCachedStream(key) {
  const entry = streamCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL_MS) {
    streamCache.delete(key);
    return null;
  }
  return entry.url;
}

function setCachedStream(key, url) {
  if (streamCache.size > 2000) {
    const oldestKey = streamCache.keys().next().value;
    streamCache.delete(oldestKey);
  }
  streamCache.set(key, { url, ts: Date.now() });
}

function fetchWithTimeout(url, options = {}, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() =>
    clearTimeout(timer)
  );
}

// Provider A: Bundled standalone yt-dlp binary (full-length audio)
function resolveViaYtDlp(query) {
  return new Promise((resolve, reject) => {
    const localBin = path.join(__dirname, "bin", "yt-dlp");
    const bin = fs.existsSync(localBin) ? localBin : "yt-dlp";
    const args = [
      `ytsearch1:${query}`,
      "-f",
      "bestaudio[ext=m4a]/bestaudio",
      "--get-url",
      "--no-playlist",
      "--no-warnings"
    ];

    execFile(bin, args, { timeout: 6500 }, (err, stdout) => {
      if (err) return reject(err);
      const url = (stdout || "").trim().split(/\r?\n/)[0];
      if (url && url.startsWith("http")) return resolve(url);
      reject(new Error("No yt-dlp URL"));
    });
  });
}

// Provider B: SoundCloud full-length progressive stream resolver
async function getSoundCloudClientId() {
  if (cachedScClientId && Date.now() - scClientIdFetchedAt < CACHE_TTL_MS) {
    return cachedScClientId;
  }
  const homeRes = await fetchWithTimeout("https://soundcloud.com", {}, 3500);
  const html = await homeRes.text();
  const scriptUrls = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js/g)].map(
    m => m[0]
  );

  for (const scriptUrl of scriptUrls.slice(-4)) {
    const jsRes = await fetchWithTimeout(scriptUrl, {}, 3500);
    const js = await jsRes.text();
    const match = js.match(/client_id\s*:\s*"([a-zA-Z0-9]{32})"/);
    if (match) {
      cachedScClientId = match[1];
      scClientIdFetchedAt = Date.now();
      return cachedScClientId;
    }
  }
  throw new Error("Could not extract SoundCloud client_id");
}

async function resolveViaSoundCloud(query) {
  const clientId = await getSoundCloudClientId();
  const searchUrl = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(
    query
  )}&client_id=${clientId}&limit=5`;
  const res = await fetchWithTimeout(searchUrl, {}, 3500);
  const data = await res.json();

  const fullTrack = (data.collection || []).find(
    t =>
      t.duration > 45000 &&
      t.media &&
      Array.isArray(t.media.transcodings) &&
      t.media.transcodings.some(tr => tr.format?.protocol === "progressive")
  );
  if (!fullTrack) throw new Error("No full SoundCloud track");

  const progressive = fullTrack.media.transcodings.find(
    tr => tr.format?.protocol === "progressive"
  );
  const streamMetaRes = await fetchWithTimeout(
    `${progressive.url}?client_id=${clientId}`,
    {},
    3500
  );
  const streamMeta = await streamMetaRes.json();
  if (streamMeta.url) return streamMeta.url;
  throw new Error("No progressive URL");
}

// Provider C: Parallel Piped API instances (full-length audio)
async function resolveViaPiped(query) {
  const instances = [
    "https://pipedapi.kavin.rocks",
    "https://pipedapi.adminforge.de",
    "https://api.piped.private.coffee"
  ];

  return Promise.any(
    instances.map(async base => {
      const sRes = await fetchWithTimeout(
        `${base}/search?q=${encodeURIComponent(query)}&filter=music_songs`,
        {},
        3500
      );
      const sData = await sRes.json();
      const first = (sData.items || [])[0];
      if (!first || !first.url) throw new Error("No Piped item");
      const videoId = first.url.split("v=")[1];
      const stRes = await fetchWithTimeout(`${base}/streams/${videoId}`, {}, 3500);
      const stData = await stRes.json();
      const audioStream = (stData.audioStreams || []).sort(
        (a, b) => (b.bitrate || 0) - (a.bitrate || 0)
      )[0];
      if (audioStream && audioStream.url) return audioStream.url;
      throw new Error("No Piped audio stream");
    })
  );
}

// Last-resort fallback only if all full-track providers fail
async function resolveFallbackPreview(query) {
  const res = await fetchWithTimeout(
    `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&limit=1`,
    {},
    3000
  );
  const data = await res.json();
  const preview = data.results?.[0]?.previewUrl;
  if (preview) return preview;
  throw new Error("No audio found");
}

// Master parallel resolver with deduplication & caching
async function resolveFullAudioUrl(query) {
  const normalized = query.trim().toLowerCase();
  const cached = getCachedStream(normalized);
  if (cached) return cached;

  if (inFlightResolutions.has(normalized)) {
    return inFlightResolutions.get(normalized);
  }

  const job = (async () => {
    try {
      // Race all 3 full-length providers in parallel!
      const fullUrl = await Promise.any([
        resolveViaYtDlp(query),
        resolveViaSoundCloud(query),
        resolveViaPiped(query)
      ]);
      setCachedStream(normalized, fullUrl);
      return fullUrl;
    } catch {
      const fallbackUrl = await resolveFallbackPreview(query);
      setCachedStream(normalized, fallbackUrl);
      return fallbackUrl;
    } finally {
      inFlightResolutions.delete(normalized);
    }
  })();

  inFlightResolutions.set(normalized, job);
  return job;
}

app.get("/api/health", (req, res) => {
  res.json({ ok: true, cachedTracks: streamCache.size });
});

// Pre-warm endpoint called by frontend for the NEXT track in queue
app.get("/api/prepare", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.status(400).json({ error: "Missing query" });
  try {
    await resolveFullAudioUrl(q);
    res.json({ ok: true });
  } catch {
    res.status(404).json({ ok: false });
  }
});

// Direct stream redirect (instant browser buffering without double-proxying lag)
app.get("/api/stream", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.status(400).send("Missing query");
  try {
    const audioUrl = await resolveFullAudioUrl(q);
    res.redirect(302, audioUrl);
  } catch (err) {
    res.status(404).send("Stream unavailable");
  }
});

// Fast metadata search via iTunes (instant) while audio resolves on demand
app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.json({ tracks: [] });
  try {
    const r = await fetchWithTimeout(
      `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=music&limit=20`,
      {},
      4000
    );
    const data = await r.json();
    const tracks = (data.results || []).map(item => ({
      title: item.trackName,
      artist: item.artistName,
      album: item.collectionName || "",
      duration: Math.round((item.trackTimeMillis || 180000) / 1000),
      cover: (item.artworkUrl100 || "").replace("100x100", "300x300"),
      audioUrl: `/api/stream?q=${encodeURIComponent(`${item.artistName} - ${item.trackName}`)}`
    }));
    res.json({ tracks });
  } catch {
    res.status(500).json({ tracks: [] });
  }
});

app.listen(PORT, () => {
  console.log(`Aetheris backend running on port ${PORT}`);
});
