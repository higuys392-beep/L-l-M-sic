const express = require("express");
const cors = require("cors");
const { execFile } = require("child_process");
const path = require("path");
const fs = require("fs");
const { Readable } = require("stream");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({ origin: "*" }));
app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public")));

const streamCache = new Map();
const inFlight = new Map();
const CACHE_TTL_MS = 4 * 60 * 60 * 1000;
const MIN_DURATION_SEC = 60; // Strictly reject anything under 1 minute
const COOKIES_PATH = "/tmp/yt-cookies.txt";

// Write YT_COOKIES environment variable to /tmp/yt-cookies.txt on startup
function syncCookiesFile() {
  const raw = process.env.YT_COOKIES;
  if (!raw || !raw.trim()) return null;
  const normalized = raw.replace(/\r\n/g, "\n").trim() + "\n";
  fs.writeFileSync(COOKIES_PATH, normalized, { mode: 0o600 });
  return COOKIES_PATH;
}

const activeCookiesFile = syncCookiesFile();
if (activeCookiesFile) {
  console.log("Loaded YouTube cookies from YT_COOKIES env var");
}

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

function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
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

// Verify >= 60s duration, block remixes/covers, and confirm title/artist relevance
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
  const haystack = `${normArtist} ${normTitle}`;

  // Require at least half of the main title words to match
  if (expectedTitle) {
    const titleWords = normalizeText(expectedTitle)
      .split(" ")
      .filter(w => w.length > 2);
    if (titleWords.length > 0) {
      const matchedTitleWords = titleWords.filter(w => haystack.includes(w));
      if (matchedTitleWords.length / titleWords.length < 0.5) return false;
    }
  }

  // Require at least one significant artist token in uploader or title
  if (expectedArtist) {
    const artistTokens = normalizeText(expectedArtist)
      .split(" ")
      .filter(w => w.length > 2 && w !== "the");
    if (artistTokens.length > 0) {
      const hasArtist = artistTokens.some(tok => haystack.includes(tok));
      if (!hasArtist) return false;
    }
  }

  return true;
}

// 1. Audius Open Streaming API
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

// 2. SoundCloud Full-Length Progressive Stream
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

// 3. yt-dlp with YT_COOKIES authentication + original verification
function resolveViaYtDlp(query) {
  return new Promise((resolve, reject) => {
    const localBin = path.join(__dirname, "bin", "yt-dlp");
    const bin = fs.existsSync(localBin) ? localBin : "yt-dlp";
    const searchQuery = query.toLowerCase().includes("official")
      ? query
      : `${query} official audio`;

    const args = [
      `ytsearch4:${searchQuery}`,
      "-f",
      "bestaudio[ext=m4a]/bestaudio",
      "--print",
      "%(title)s\t%(uploader)s\t%(duration)s\t%(url)s",
      "--no-playlist",
      "--no-warnings"
    ];

    if (fs.existsSync(COOKIES_PATH)) {
      args.unshift("--cookies", COOKIES_PATH);
    } else {
      args.unshift("--extractor-args", "youtube:player_client=ios,web");
    }

    execFile(bin, args, { timeout: 8500 }, (err, stdout) => {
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

async function resolveBestStream(query) {
  const key = query.trim().toLowerCase();
  const cached = getCachedStream(key);
  if (cached) return cached;

  if (inFlight.has(key)) return inFlight.get(key);

  const job = (async () => {
    try {
      const url = await Promise.any([
        resolveViaYtDlp(query),
        resolveViaSoundCloud(query),
        resolveViaAudius(query)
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
  res.json({
    ok: true,
    cookiesLoaded: fs.existsSync(COOKIES_PATH),
    cachedTracks: streamCache.size
  });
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

    // Proxy googlevideo streams through Render so IP-bound URLs play cleanly
    if (url.includes("googlevideo.com")) {
      const headers = {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
      };
      if (req.headers.range) {
        headers.Range = req.headers.range;
      }

      const upstream = await fetch(url, { headers });
      if (!upstream.ok && upstream.status !== 206) {
        streamCache.delete(q.toLowerCase());
        return res.status(upstream.status).send("Upstream stream rejected");
      }

      res.status(upstream.status);
      for (const h of [
        "content-type",
        "content-length",
        "content-range",
        "accept-ranges"
      ]) {
        const val = upstream.headers.get(h);
        if (val) res.setHeader(h, val);
      }

      return Readable.fromWeb(upstream.body).pipe(res);
    }

    // SoundCloud and Audius URLs work directly via redirect
    res.redirect(302, url);
  } catch {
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
