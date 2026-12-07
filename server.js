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
const MIN_DURATION_SEC = 60; // Strictly reject anything under 1 minute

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

function setCachedStream(key, url) {
  if (streamCache.size > 3000) {
    streamCache.delete(streamCache.keys().next().value);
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

// Extract expected artist and title from "Artist - Title"
function parseQueryParts(query) {
  const parts = query.split(/\s+-\s+/);
  if (parts.length >= 2) {
    return {
      expectedArtist: parts[0].trim().toLowerCase(),
      expectedTitle: parts.slice(1).join(" - ").trim().toLowerCase()
    };
  }
  return { expectedArtist: "", expectedTitle: query.trim().toLowerCase() };
}

function normalizeText(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Verify original artist & reject remixes/covers unless explicitly requested
function isAuthenticOriginal({ query, candidateTitle, candidateArtist, durationSec }) {
  if (!durationSec || durationSec < MIN_DURATION_SEC) return false;

  const qLower = query.toLowerCase();
  const titleLower = String(candidateTitle || "").toLowerCase();
  const artistLower = String(candidateArtist || "").toLowerCase();
  const combined = `${titleLower} ${artistLower}`;

  const bannedWords = [
    "remix",
    "cover",
    "nightcore",
    "slowed",
    "sped up",
    "speed up",
    "reverb",
    "karaoke",
    "instrumental",
    "tribute",
    "8d audio",
    "bootleg",
    "mashup",
    "parody"
  ];

  for (const word of bannedWords) {
    if (!qLower.includes(word) && combined.includes(word)) {
      return false;
    }
  }

  const { expectedArtist, expectedTitle } = parseQueryParts(query);
  const normTitle = normalizeText(candidateTitle);
  const normArtist = normalizeText(candidateArtist);

  // Check that core title words appear
  if (expectedTitle) {
    const titleWords = normalizeText(expectedTitle)
      .split(" ")
      .filter(w => w.length > 2);
    if (titleWords.length > 0) {
      const matchedTitleWords = titleWords.filter(w => normTitle.includes(w));
      if (matchedTitleWords.length / titleWords.length < 0.6) return false;
    }
  }

  // Check that the original artist matches either the uploader/artist field or the title
  if (expectedArtist) {
    const cleanExpectedArtist = normalizeText(expectedArtist);
    const artistTokens = cleanExpectedArtist.split(" ").filter(w => w.length > 1);
    const haystack = `${normArtist} ${normTitle}`;
    const artistMatch =
      haystack.includes(cleanExpectedArtist) ||
      (artistTokens.length > 0 &&
        artistTokens.every(tok => haystack.includes(tok)));
    if (!artistMatch) return false;
  }

  return true;
}

// 1. Audius Open Streaming API (checks duration >= 60s + original artist)
async function resolveViaAudius(query) {
  const res = await fetchWithTimeout(
    `https://discoveryprovider.audius.co/v1/tracks/search?query=${encodeURIComponent(
      query
    )}&limit=8`,
    {},
    3500
  );
  const data = await res.json();
  const track = (data.data || []).find(t =>
    isAuthenticOriginal({
      query,
      candidateTitle: t.title,
      candidateArtist: t.user?.name || t.user?.handle || "",
      durationSec: Number(t.duration || 0)
    })
  );
  if (!track) throw new Error("No verified original Audius track >= 60s");
  return `https://discoveryprovider.audius.co/v1/tracks/${track.id}/stream`;
}

// 2. SoundCloud Full-Length Progressive Stream (checks duration >= 60s + original artist)
async function getSoundCloudClientId() {
  if (cachedScClientId && Date.now() - scClientIdFetchedAt < CACHE_TTL_MS) {
    return cachedScClientId;
  }
  const homeRes = await fetchWithTimeout("https://soundcloud.com", {}, 3500);
  const html = await homeRes.text();
  const scriptUrls = [
    ...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js/g)
  ].map(m => m[0]);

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
  throw new Error("No SC client_id");
}

async function resolveViaSoundCloud(query) {
  const clientId = await getSoundCloudClientId();
  const res = await fetchWithTimeout(
    `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(
      query
    )}&client_id=${clientId}&limit=10`,
    {},
    3500
  );
  const data = await res.json();

  const fullTrack = (data.collection || []).find(t => {
    const hasProgressive = t.media?.transcodings?.some(
      tr => tr.format?.protocol === "progressive"
    );
    if (!hasProgressive) return false;

    const artistName =
      t.publisher_metadata?.artist || t.user?.username || "";
    return isAuthenticOriginal({
      query,
      candidateTitle: t.title,
      candidateArtist: artistName,
      durationSec: Math.round((t.duration || 0) / 1000)
    });
  });

  if (!fullTrack) throw new Error("No verified original SoundCloud track >= 60s");

  const prog = fullTrack.media.transcodings.find(
    tr => tr.format?.protocol === "progressive"
  );
  const metaRes = await fetchWithTimeout(
    `${prog.url}?client_id=${clientId}`,
    {},
    3500
  );
  const meta = await metaRes.json();
  if (meta.url) return meta.url;
  throw new Error("No SC stream URL");
}

// 3. yt-dlp with metadata verification (fetches top 4 results, verifies artist + duration >= 60s)
function resolveViaYtDlp(query) {
  return new Promise((resolve, reject) => {
    const localBin = path.join(__dirname, "bin", "yt-dlp");
    const bin = fs.existsSync(localBin) ? localBin : "yt-dlp";
    const searchQuery = query.toLowerCase().includes("official")
      ? query
      : `${query} official audio`;

    const args = [
      `ytsearch4:${searchQuery}`,
      "--extractor-args",
      "youtube:player_client=ios,web",
      "-f",
      "bestaudio[ext=m4a]/bestaudio",
      "--print",
      "%(title)s\t%(uploader)s\t%(duration)s\t%(url)s",
      "--no-playlist",
      "--no-warnings"
    ];

    execFile(bin, args, { timeout: 6500 }, (err, stdout) => {
      if (err) return reject(err);
      const lines = (stdout || "").trim().split(/\r?\n/).filter(Boolean);

      for (const line of lines) {
        const [title, uploader, durStr, url] = line.split("\t");
        const durationSec = Number(durStr || 0);
        if (
          url &&
          url.startsWith("http") &&
          isAuthenticOriginal({
            query,
            candidateTitle: title,
            candidateArtist: uploader,
            durationSec
          })
        ) {
          return resolve(url);
        }
      }
      reject(new Error("No verified original yt-dlp track >= 60s"));
    });
  });
}

// Master resolver: ONLY returns verified original tracks >= 60s (no 30s preview fallback)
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
      setCachedStream(key, url);
      return { url };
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
    await resolveBestStream(q);
    res.json({ ok: true });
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
    // Returns 404 when no verified >= 60s original track is found so the player skips cleanly
    res.status(404).send("No verified full-length original track found");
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
    const tracks = (data.results || [])
      .filter(item => (item.trackTimeMillis || 0) >= MIN_DURATION_SEC * 1000)
      .map(item => ({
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
