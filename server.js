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
const MIN_DURATION_SEC = 45;

let spotifyToken = null;
let spotifyTokenExpiresAt = 0;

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

function fetchWithTimeout(url, options = {}, timeoutMs = 6500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() =>
    clearTimeout(timer)
  );
}

function parseQueryParts(query) {
  const parts = query.split(/\s+-\s+/);
  if (parts.length >= 2) {
    const rawArtist = parts[0].trim();
    const primaryArtist = rawArtist.split(/,|&|\bfeat\.?\b|\bft\.?\b/i)[0].trim();
    return {
      expectedArtist: primaryArtist || rawArtist,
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

// Snap any raw imported track ("Artist - Title") to the identical official song in the main catalog
async function matchCanonicalCatalogTrack(rawQuery, fallbackTrack = {}) {
  const cleanSearch = normalizeText(rawQuery.replace(/\s+-\s+/g, " "));
  if (!cleanSearch) return fallbackTrack;

  try {
    const r = await fetchWithTimeout(
      `https://itunes.apple.com/search?term=${encodeURIComponent(
        cleanSearch
      )}&media=music&limit=5`,
      {},
      5000
    );
    if (!r.ok) return fallbackTrack;
    const data = await r.json();
    const results = (data.results || []).filter(
      (item) => (item.trackTimeMillis || 0) >= MIN_DURATION_SEC * 1000
    );
    if (!results.length) return fallbackTrack;

    const { expectedArtist, expectedTitle } = parseQueryParts(rawQuery);
    const normTitle = normalizeText(expectedTitle);
    const normArtist = normalizeText(expectedArtist);

    // Pick best matching original version (penalizing remixes unless requested)
    const wantRemix = /\b(remix|rmx|slowed|sped up|nightcore|cover)\b/i.test(rawQuery);
    const scored = results
      .map((item) => {
        const tNorm = normalizeText(item.trackName);
        const aNorm = normalizeText(item.artistName);
        let score = 0;
        if (normTitle && tNorm === normTitle) score += 50;
        else if (normTitle && tNorm.includes(normTitle)) score += 30;
        if (normArtist && aNorm.includes(normArtist)) score += 40;
        if (!wantRemix && /\b(remix|rmx|nightcore|slowed|sped up|karaoke)\b/i.test(item.trackName)) {
          score -= 60;
        }
        return { item, score };
      })
      .sort((a, b) => b.score - a.score);

    const best = scored[0].item;
    return {
      title: best.trackName,
      artist: best.artistName,
      album: best.collectionName || fallbackTrack.album || "",
      duration: Math.round((best.trackTimeMillis || 180000) / 1000),
      cover: (best.artworkUrl100 || "").replace("100x100", "300x300") || fallbackTrack.cover || "",
      query: `${best.artistName} - ${best.trackName}`
    };
  } catch {
    return fallbackTrack;
  }
}

function isOriginalCandidate({ query, candidateTitle, candidateChannel }) {
  const qLower = query.toLowerCase();
  const combined = `${String(candidateTitle || "").toLowerCase()} ${String(
    candidateChannel || ""
  ).toLowerCase()}`;

  const remixOrEditTerms = [
    "remix", "rmx", "nightcore", "slowed", "sped up", "speed up",
    "reverb", "karaoke", "8d", "bootleg", "mashup", "parody",
    "flip", "rework", "pitched", "bass boosted", "reaction", "tutorial"
  ];

  for (const term of remixOrEditTerms) {
    if (!qLower.includes(term) && combined.includes(term)) {
      return false;
    }
  }

  const { expectedTitle } = parseQueryParts(query);
  const haystack = `${normalizeText(candidateChannel)} ${normalizeText(candidateTitle)}`;
  const titleWords = normalizeText(expectedTitle)
    .split(" ")
    .filter((w) => w.length > 2);

  if (titleWords.length > 0) {
    const matched = titleWords.filter((w) => haystack.includes(w)).length;
    if (matched === 0) return false;
  }

  return true;
}

function scoreCandidate(item, expectedArtist, expectedTitle) {
  const title = String(item.snippet?.title || "").toLowerCase();
  const ch = String(item.snippet?.channelTitle || "").toLowerCase();
  const artist = normalizeText(expectedArtist);
  const normTitle = normalizeText(expectedTitle);
  let score = 0;

  // Prefer official audio/lyric uploads alongside artist channels so if VEVO blocks embed, fallback plays
  if (title.includes("official audio") || title.includes("lyrics") || title.includes("audio")) score += 45;
  if (ch.includes("- topic")) score += 40;
  if (artist && ch === artist) score += 35;
  if (artist && (ch.includes(artist) || title.includes(artist))) score += 25;
  if (normTitle && normalizeText(title).includes(normTitle)) score += 20;
  if (ch.includes("vevo")) score += 15;
  if (title.includes("live") || title.includes("instrumental") || title.includes("cover")) score -= 20;

  return score;
}

async function queryYouTubeSearch(searchQuery, apiKey) {
  const searchUrl =
    `https://www.googleapis.com/youtube/v3/search` +
    `?part=snippet` +
    `&type=video` +
    `&videoEmbeddable=true` +
    `&maxResults=10` +
    `&q=${encodeURIComponent(searchQuery)}` +
    `&key=${encodeURIComponent(apiKey)}`;

  const res = await fetchWithTimeout(searchUrl, {}, 6500);
  if (!res.ok) return [];
  const data = await res.json();
  return data.items || [];
}

async function resolveOriginalYouTubeCandidates(query) {
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) return [];

  const { expectedArtist, expectedTitle } = parseQueryParts(query);
  const primaryQuery = expectedArtist
    ? `${expectedArtist} - ${expectedTitle} official audio`
    : `${expectedTitle} official audio`;

  let items = await queryYouTubeSearch(primaryQuery, apiKey);

  // Secondary broader search if "official audio" returned too few results
  if (items.length < 3) {
    const plainQuery = expectedArtist ? `${expectedArtist} - ${expectedTitle}` : expectedTitle;
    const extraItems = await queryYouTubeSearch(plainQuery, apiKey);
    const seen = new Set(items.map((i) => i.id?.videoId));
    for (const it of extraItems) {
      if (it.id?.videoId && !seen.has(it.id.videoId)) {
        items.push(it);
        seen.add(it.id.videoId);
      }
    }
  }

  return items
    .filter((item) =>
      isOriginalCandidate({
        query,
        candidateTitle: item.snippet?.title,
        candidateChannel: item.snippet?.channelTitle
      })
    )
    .map((item) => ({
      videoId: item.id?.videoId,
      title: item.snippet?.title,
      channel: item.snippet?.channelTitle,
      thumbnail:
        item.snippet?.thumbnails?.medium?.url ||
        item.snippet?.thumbnails?.default?.url ||
        "",
      score: scoreCandidate(item, expectedArtist, expectedTitle)
    }))
    .filter((c) => c.videoId)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}

async function resolveAudiusStream(query) {
  try {
    const { expectedArtist, expectedTitle } = parseQueryParts(query);
    const cleanQuery = expectedArtist
      ? `${expectedArtist} ${expectedTitle}`
      : expectedTitle;

    const hostsRes = await fetchWithTimeout("https://api.audius.co", {}, 4500);
    const hostsJson = await hostsRes.json();
    const host = hostsJson.data?.[0] || "https://discoveryprovider.audius.co";

    const res = await fetchWithTimeout(
      `${host}/v1/tracks/search?query=${encodeURIComponent(cleanQuery)}&limit=10`,
      {},
      6000
    );
    if (!res.ok) return null;
    const data = await res.json();

    const track = (data.data || []).find(
      (t) =>
        Number(t.duration || 0) >= MIN_DURATION_SEC &&
        isOriginalCandidate({
          query,
          candidateTitle: t.title,
          candidateChannel: t.user?.name || t.user?.handle || ""
        })
    );

    if (!track) return null;
    return {
      audioUrl: `${host}/v1/tracks/${track.id}/stream`,
      cover: track.artwork?.["480x480"] || track.artwork?.["150x150"] || ""
    };
  } catch {
    return null;
  }
}

async function getSpotifyAccessToken() {
  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;

  if (spotifyToken && Date.now() < spotifyTokenExpiresAt) {
    return spotifyToken;
  }

  const creds = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const res = await fetchWithTimeout(
    "https://accounts.spotify.com/api/token",
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${creds}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: "grant_type=client_credentials"
    },
    6000
  );

  if (!res.ok) return null;
  const data = await res.json();
  spotifyToken = data.access_token;
  spotifyTokenExpiresAt = Date.now() + (data.expires_in - 60) * 1000;
  return spotifyToken;
}

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    youtubeApiConfigured: Boolean(process.env.YOUTUBE_API_KEY),
    spotifyApiConfigured: Boolean(
      process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET
    ),
    cachedTracks: metadataCache.size
  });
});

// New endpoint: Match uploaded/imported track queries against the main search catalog
app.post("/api/match-tracks", async (req, res) => {
  const rawTracks = Array.isArray(req.body?.tracks) ? req.body.tracks.slice(0, 150) : [];
  if (!rawTracks.length) return res.json({ tracks: [] });

  const matched = [];
  const BATCH_SIZE = 6;
  for (let i = 0; i < rawTracks.length; i += BATCH_SIZE) {
    const slice = rawTracks.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      slice.map((t) =>
        matchCanonicalCatalogTrack(t.query || `${t.artist} - ${t.title}`, t)
      )
    );
    matched.push(...results);
  }

  res.json({ tracks: matched });
});

app.get("/api/resolve", async (req, res) => {
  const rawQ = String(req.query.q || "").trim();
  if (!rawQ) return res.status(400).json({ error: "Missing query" });

  // First normalize through the main search catalog so raw queries match the exact official song
  const canonical = await matchCanonicalCatalogTrack(rawQ, { query: rawQ });
  const q = canonical.query || rawQ;

  const key = q.toLowerCase();
  const cached = getCached(key);
  if (cached) return res.json(cached);

  const [ytCandidates, audiusMatch] = await Promise.all([
    resolveOriginalYouTubeCandidates(q),
    resolveAudiusStream(q)
  ]);

  if (ytCandidates.length > 0 || audiusMatch) {
    const payload = {
      type: ytCandidates.length > 0 ? "youtube_embed" : "direct_audio",
      videoId: ytCandidates[0]?.videoId || "",
      candidates: ytCandidates.map((c) => c.videoId),
      audioUrl: audiusMatch?.audioUrl || "",
      cover: canonical.cover || ytCandidates[0]?.thumbnail || audiusMatch?.cover || "",
      matchedTitle: canonical.title || "",
      matchedArtist: canonical.artist || ""
    };
    setCached(key, payload);
    return res.json(payload);
  }

  res.status(404).json({ error: "No matching original track found" });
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

app.post("/api/import-url", async (req, res) => {
  const rawUrl = String(req.body?.url || "").trim();
  if (!rawUrl) return res.status(400).json({ error: "Missing playlist or track URL" });

  const spotifyMatch = rawUrl.match(
    /open\.spotify\.com\/(?:intl-[a-z]+\/)?(playlist|album|track)\/([a-zA-Z0-9]+)/
  );

  if (!spotifyMatch) {
    return res.status(400).json({
      error: "Unsupported URL. Paste a public Spotify playlist, album, or track link."
    });
  }

  const [, kind, id] = spotifyMatch;
  const token = await getSpotifyAccessToken();
  if (!token) {
    return res.status(500).json({
      error: "SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET are not configured on Render."
    });
  }

  try {
    let items = [];
    let playlistName = "Imported Spotify Playlist";

    if (kind === "playlist") {
      const metaRes = await fetchWithTimeout(
        `https://api.spotify.com/v1/playlists/${id}?fields=name`,
        { headers: { Authorization: `Bearer ${token}` } },
        6000
      );
      if (metaRes.ok) {
        const meta = await metaRes.json();
        if (meta.name) playlistName = meta.name;
      }

      let nextUrl = `https://api.spotify.com/v1/playlists/${id}/tracks?limit=100`;
      while (nextUrl && items.length < 300) {
        const pageRes = await fetchWithTimeout(
          nextUrl,
          { headers: { Authorization: `Bearer ${token}` } },
          7000
        );
        if (!pageRes.ok) break;
        const page = await pageRes.json();
        for (const entry of page.items || []) {
          if (entry.track && entry.track.name) items.push(entry.track);
        }
        nextUrl = page.next;
      }
    } else if (kind === "album") {
      const albumRes = await fetchWithTimeout(
        `https://api.spotify.com/v1/albums/${id}`,
        { headers: { Authorization: `Bearer ${token}` } },
        7000
      );
      if (albumRes.ok) {
        const album = await albumRes.json();
        playlistName = album.name || "Imported Album";
        const cover = album.images?.[0]?.url || "";
        items = (album.tracks?.items || []).map((t) => ({
          ...t,
          album: { name: album.name, images: [{ url: cover }] }
        }));
      }
    } else if (kind === "track") {
      const trRes = await fetchWithTimeout(
        `https://api.spotify.com/v1/tracks/${id}`,
        { headers: { Authorization: `Bearer ${token}` } },
        7000
      );
      if (trRes.ok) {
        const tr = await trRes.json();
        playlistName = tr.name || "Imported Track";
        items = [tr];
      }
    }

    const rawTracks = items
      .filter((t) => (t.duration_ms || 0) >= MIN_DURATION_SEC * 1000)
      .map((t) => {
        const primaryArtist = t.artists?.[0]?.name || "Unknown Artist";
        const displayArtist =
          (t.artists || []).map((a) => a.name).join(", ") || primaryArtist;
        return {
          title: t.name,
          artist: displayArtist,
          album: t.album?.name || "",
          duration: Math.round((t.duration_ms || 180000) / 1000),
          cover: t.album?.images?.[0]?.url || "",
          query: `${primaryArtist} - ${t.name}`
        };
      });

    if (!rawTracks.length) {
      return res.status(404).json({
        error: "No tracks found (make sure the Spotify playlist is set to Public)."
      });
    }

    // Match every imported Spotify track against the main catalog search engine
    const tracks = [];
    for (let i = 0; i < rawTracks.length; i += 6) {
      const batch = rawTracks.slice(i, i + 6);
      const matched = await Promise.all(
        batch.map((t) => matchCanonicalCatalogTrack(t.query, t))
      );
      tracks.push(...matched);
    }

    res.json({ name: playlistName, tracks });
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to import Spotify playlist" });
  }
});

app.get("/embed-host", (req, res) => {
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <meta name="referrer" content="strict-origin-when-cross-origin" />
  <style>
    html, body, #player { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
  </style>
</head>
<body>
  <div id="player"></div>
  <script src="https://www.youtube.com/iframe_api"></script>
  <script>
    let player = null;
    let ready = false;
    let activeSid = "";
    let pendingLoad = null;
    let desiredVol = 85;

    function notifyParent(payload) {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ source: "aetheris-embed", sid: activeSid, ...payload }, "*");
      }
    }

    window.onYouTubeIframeAPIReady = function () {
      player = new YT.Player("player", {
        width: "220",
        height: "200",
        videoId: "jfKfPfyJRdk",
        playerVars: {
          autoplay: 0,
          playsinline: 1,
          rel: 0,
          modestbranding: 1,
          enablejsapi: 1
        },
        events: {
          onReady: (e) => {
            ready = true;
            e.target.setVolume(desiredVol);
            if (pendingLoad) {
              activeSid = pendingLoad.sid;
              e.target.loadVideoById(pendingLoad.videoId, 0);
              pendingLoad = null;
            }
            notifyParent({ event: "host_ready" });
          },
          onStateChange: (e) => {
            if (!activeSid) return;
            notifyParent({ event: "state", state: e.data });
          },
          onError: (e) => {
            if (!activeSid) return;
            notifyParent({ event: "error", code: e.data });
          }
        }
      });
    };

    setInterval(() => {
      if (ready && player && player.getDuration && activeSid) {
        notifyParent({
          event: "progress",
          currentTime: player.getCurrentTime() || 0,
          duration: player.getDuration() || 0
        });
      }
    }, 350);

    window.addEventListener("message", (e) => {
      const msg = e.data;
      if (!msg || msg.target !== "aetheris-embed") return;

      if (msg.cmd === "load") {
        activeSid = msg.sid || "";
        if (ready && player && typeof player.loadVideoById === "function") {
          player.setVolume(desiredVol);
          player.loadVideoById(msg.videoId, 0);
        } else {
          pendingLoad = { videoId: msg.videoId, sid: activeSid };
        }
        return;
      }

      if (!ready || !player) return;
      if (msg.cmd === "play") player.playVideo();
      else if (msg.cmd === "pause") player.pauseVideo();
      else if (msg.cmd === "stop") {
        activeSid = "";
        player.stopVideo();
      } else if (msg.cmd === "seek") player.seekTo(msg.seconds, true);
      else if (msg.cmd === "volume") {
        desiredVol = msg.volume;
        player.setVolume(desiredVol);
      }
    });
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`Aetheris official metadata server running on port ${PORT}`);
});
