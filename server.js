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

const streamCache = new Map();
const inFlight = new Map();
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
  return entry;
}

function setCachedStream(key, url, isFull = true) {
  if (streamCache.size > 3000) {
    streamCache.delete(streamCache.keys().next().value);
  }
  streamCache.set(key, { url, isFull, ts: Date.now() });
}

function fetchWithTimeout(url, options = {}, timeoutMs = 3500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() =>
    clearTimeout(timer)
  );
}

// 1. Audius Open Streaming API (fast, full-length tracks, never blocks Render IPs)
async function resolveViaAudius(query) {
  const res = await fetchWithTimeout(
    `https://discoveryprovider.audius.co/v1/tracks/search?query=${encodeURIComponent(
      query
    )}&limit=3`,
    {},
    3000
  );
  const data = await res.json();
  const track = (data.data || []).find(t => t.id && (t.duration || 0) > 45);
  if (!track) throw new Error("No Audius track");
  return `https://discoveryprovider.audius.co/v1/tracks/${track.id}/stream`;
}

// 2. SoundCloud Full-Length Progressive Stream
async function getSoundCloudClientId() {
  if (cachedScClientId && Date.now() - scClientIdFetchedAt < CACHE_TTL_MS) {
    return cachedScClientId;
  }
  const homeRes = await fetchWithTimeout("https://soundcloud.com", {}, 3000);
  const html = await homeRes.text();
  const scriptUrls = [
    ...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js/g)
  ].map(m => m[0]);

  for (const scriptUrl of scriptUrls.slice(-4)) {
    const jsRes = await fetchWithTimeout(scriptUrl, {}, 3000);
    const js = await jsRes.text();
    const match = js.match(/client_id\s*:\s*"([a-zA-Z0-9]{32})"/);
    if (match) {
      cachedScClientId = match[1];
      scClientIdFetchedAt = Date.now();
      return cachedScClientId;
    }
  }
  throw new Error("No SC client_id");
}

async function resolveViaSoundCloud(query) {
  const clientId = await getSoundCloudClientId();
  const res = await fetchWithTimeout(
    `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(
      query
    )}&client_id=${clientId}&limit=5`,
    {},
    3000
  );
  const data = await res.json();
  const fullTrack = (data.collection || []).find(
    t =>
      t.duration > 45000 &&
      t.media?.transcodings?.some(tr => tr.format?.protocol === "progressive")
  );
  if (!fullTrack) throw new Error("No full SC track");

  const prog = fullTrack.media.transcodings.find(
    tr => tr.format?.protocol === "progressive"
  );
  const metaRes = await fetchWithTimeout(
    `${prog.url}?client_id=${clientId}`,
    {},
    3000
  );
  const meta = await metaRes.json();
  if (meta.url) return meta.url;
  throw new Error("No SC stream URL");
}

// 3. yt-dlp with iOS client override (helps bypass web bot check)
function resolveViaYtDlp(query) {
  return new Promise((resolve, reject) => {
    const localBin = path.join(__dirname, "bin", "yt-dlp");
    const bin = fs.existsSync(localBin) ? localBin : "yt-dlp";
    const args = [
      `ytsearch1:${query}`,
      "--extractor-args",
      "youtube:player_client=ios,web",
      "-f",
      "bestaudio[ext=m4a]/bestaudio",
      "--get-url",
      "--no-playlist",
      "--no-warnings"
    ];
    execFile(bin, args, { timeout: 5000 }, (err, stdout) => {
      if (err) return reject(err);
      const url = (stdout || "").trim().split(/\r?\n/)[0];
      if (url && url.startsWith("http")) return resolve(url);
      reject(new Error("No yt-dlp URL"));
    });
  });
}

// 4. Last-resort iTunes preview (only if all full-length sources miss)
async function resolveFallbackPreview(query) {
  const res = await fetchWithTimeout(
    `https://itunes.apple.com/search?term=${encodeURIComponent(
      query
    )}&media=music&limit=1`,
    {},
    2500
  );
  const data = await res.json();
  const preview = data.results?.[0]?.previewUrl;
  if (preview) return preview;
  throw new Error("Track not found");
}

async function resolveBestStream(query) {
  const key = query.trim().toLowerCase();
  const cached = getCachedStream(key);
  if (cached) return cached;

  if (inFlight.has(key)) return inFlight.get(key);

  const job = (async () => {
    try {
      const url = await Promise.any([
        resolveViaSoundCloud(query),
        resolveViaAudius(query),
        resolveViaYtDlp(query)
      ]);
      setCachedStream(key, url, true);
      return { url, isFull: true };
    } catch {
      const preview = await resolveFallbackPreview(query);
      setCachedStream(key, preview, false);
      return { url: preview, isFull: false };
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, job);
  return job;
}

app.get("/api/health", (req, res) => {
  res.json({ ok: true, cachedTracks: streamCache.size });
});

app.get("/api/prepare", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.status(400).json({ ok: false });
  try {
    const result = await resolveBestStream(q);
    res.json({ ok: true, isFull: result.isFull });
  } catch {
    res.status(404).json({ ok: false });
  }
});

app.get("/api/stream", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.status(400).send("Missing query");
  try {
    const { url } = await resolveBestStream(q);
    res.redirect(302, url);
  } catch {
    res.status(404).send("Track unavailable");
  }
});

app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.json({ tracks: [] });
  try {
    const r = await fetchWithTimeout(
      `https://itunes.apple.com/search?term=${encodeURIComponent(
        q
      )}&media=music&limit=20`,
      {},
      3500
    );
    const data = await r.json();
    const tracks = (data.results || []).map(item => ({
      title: item.trackName,
      artist: item.artistName,
      album: item.collectionName || "",
      duration: Math.round((item.trackTimeMillis || 180000) / 1000),
      cover: (item.artworkUrl100 || "").replace("100x100", "300x300"),
      audioUrl: `/api/stream?q=${encodeURIComponent(
        `${item.artistName} - ${item.trackName}`
      )}`
    }));
    res.json({ tracks });
  } catch {
    res.status(500).json({ tracks: [] });
  }
});

app.listen(PORT, () => {
  console.log(`Aetheris backend running on port ${PORT}`);
});
