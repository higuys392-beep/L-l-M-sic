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

function isAcceptableMatch({ query, candidateTitle, candidateChannel }) {
  const qLower = query.toLowerCase();
  const combined = `${String(candidateTitle || "").toLowerCase()} ${String(
    candidateChannel || ""
  ).toLowerCase()}`;

  // Only filter out unwanted edits if the user didn't explicitly ask for them
  const unwantedEdits = [
    "nightcore", "slowed", "sped up", "speed up",
    "karaoke", "8d", "parody", "reaction", "review", "tutorial"
  ];

  for (const term of unwantedEdits) {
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
    const matchedCount = titleWords.filter((w) => haystack.includes(w)).length;
    if (matchedCount === 0) return false;
  }

  return true;
}

function scoreCandidate(item, expectedArtist, expectedTitle) {
  const title = String(item.snippet?.title || "").toLowerCase();
  const ch = String(item.snippet?.channelTitle || "").toLowerCase();
  const artist = normalizeText(expectedArtist);
  const normTitle = normalizeText(expectedTitle);
  let score = 0;

  if (ch.includes("- topic")) score += 50;
  if (ch.includes("vevo")) score += 45;
  if (title.includes("official audio") || title.includes("official video")) score += 30;
  if (artist && ch === artist) score += 40;
  if (artist && (ch.includes(artist) || title.includes(artist))) score += 25;
  if (normTitle && normalizeText(title).includes(normTitle)) score += 20;
  if (title.includes("live") || title.includes("instrumental")) score -= 15;

  return score;
}

async function queryYouTubeSearch(searchQuery, apiKey) {
  const searchUrl =
    `https://www.googleapis.com/youtube/v3/search` +
    `?part=snippet` +
    `&type=video` +
    `&videoEmbeddable=true` +
    `&maxResults=8` +
    `&q=${encodeURIComponent(searchQuery)}` +
    `&key=${encodeURIComponent(apiKey)}`;

  const res = await fetchWithTimeout(searchUrl, {}, 6500);
  if (!res.ok) return [];
  const data = await res.json();
  return data.items || [];
}

async function resolveOfficialYouTubeVideoId(query) {
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) return null;

  const { expectedArtist, expectedTitle } = parseQueryParts(query);
  const primaryQuery = expectedArtist
    ? `${expectedArtist} - ${expectedTitle}`
    : expectedTitle;

  // Pass 1: Exact artist + title
  let items = await queryYouTubeSearch(primaryQuery, apiKey);

  // Pass 2: Fallback without punctuation/extra tags if Pass 1 was empty
  if (!items.length && expectedTitle) {
    const cleanFallback = `${normalizeText(expectedArtist)} ${normalizeText(expectedTitle)}`.trim();
    if (cleanFallback && cleanFallback !== primaryQuery.toLowerCase()) {
      items = await queryYouTubeSearch(cleanFallback, apiKey);
    }
  }

  const candidates = items
    .filter((item) =>
      isAcceptableMatch({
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
    .sort((a, b) => b.score - a.score);

  return candidates[0] || items[0] && {
    videoId: items[0].id?.videoId,
    title: items[0].snippet?.title,
    channel: items[0].snippet?.channelTitle,
    thumbnail: items[0].snippet?.thumbnails?.medium?.url || ""
  } || null;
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
        isAcceptableMatch({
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

app.get("/api/resolve", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.status(400).json({ error: "Missing query" });

  const key = q.toLowerCase();
  const cached = getCached(key);
  if (cached) return res.json(cached);

  const ytMatch = await resolveOfficialYouTubeVideoId(q);
  if (ytMatch && ytMatch.videoId) {
    const payload = {
      type: "youtube_embed",
      videoId: ytMatch.videoId,
      title: ytMatch.title,
      channel: ytMatch.channel,
      cover: ytMatch.thumbnail
    };
    setCached(key, payload);
    return res.json(payload);
  }

  const audiusMatch = await resolveAudiusStream(q);
  if (audiusMatch) {
    const payload = {
      type: "direct_audio",
      audioUrl: audiusMatch.audioUrl,
      cover: audiusMatch.cover
    };
    setCached(key, payload);
    return res.json(payload);
  }

  res.status(404).json({ error: "No matching track found" });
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

    const tracks = items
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

    if (!tracks.length) {
      return res.status(404).json({
        error: "No tracks found (make sure the Spotify playlist is set to Public)."
      });
    }

    res.json({ name: playlistName, tracks });
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to import Spotify playlist" });
  }
});

// Persistent HTTPS YouTube IFrame host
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
