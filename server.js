const express = require("express");
const path = require("path");
const { Readable } = require("stream");
const yts = require("yt-search");
const { default: Soundcloud } = require("soundcloud.ts");

const app = express();
const PORT = process.env.PORT || 3000;

const CLIENT_ID = process.env.SPOTIFY_CLIENT_ID || "";
const CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET || "";

// Auto-fetches a public SoundCloud client_id without needing an account
const soundcloud = new Soundcloud();

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

app.use(express.static(path.join(__dirname, "public")));

let cachedToken = "";
let tokenExpiresAt = 0;

async function getAppSpotifyToken() {
  if (cachedToken && Date.now() < tokenExpiresAt - 60000) return cachedToken;
  if (!CLIENT_ID || !CLIENT_SECRET) {
    throw new Error("Missing SPOTIFY_CLIENT_ID or SPOTIFY_CLIENT_SECRET in Render Environment");
  }

  const auth = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: "grant_type=client_credentials"
  });
  const data = await res.json();
  if (!data.access_token) throw new Error("Failed to authenticate Spotify app token");

  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + (data.expires_in || 3600) * 1000;
  return cachedToken;
}

// 1. Search Tracks (Spotify + SoundCloud fallback)
app.get("/api/search", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) return res.json({ tracks: [] });

  try {
    const token = await getAppSpotifyToken();
    const apiRes = await fetch(
      `https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&limit=25`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const data = await apiRes.json();
    const tracks = (data.tracks?.items || []).map(t => ({
      title: t.name,
      artist: (t.artists || []).map(a => a.name).join(", "),
      album: t.album?.name || "",
      cover: t.album?.images?.[2]?.url || t.album?.images?.[0]?.url || "",
      scUrl: ""
    }));
    res.json({ tracks });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Import ANY Public Spotify OR SoundCloud Playlist URL
app.get("/api/playlist", async (req, res) => {
  const url = (req.query.url || "").trim();
  if (!url) return res.status(400).json({ error: "Missing playlist URL" });

  try {
    // --- SOUNDCLOUD PLAYLIST / SET ---
    if (url.includes("soundcloud.com")) {
      const playlist = await soundcloud.playlists.get(url);
      const tracks = (playlist.tracks || [])
        .filter(t => t && t.title)
        .map(t => ({
          title: t.title,
          artist: t.user?.username || "SoundCloud Artist",
          album: playlist.title || "SoundCloud",
          cover: t.artwork_url ? t.artwork_url.replace("-large", "-t300x300") : "",
          scUrl: t.permalink_url || ""
        }));

      return res.json({ name: playlist.title || "SoundCloud Playlist", tracks });
    }

    // --- SPOTIFY PLAYLIST ---
    const match = url.match(/playlist\/([a-zA-Z0-9]+)/);
    if (!match) return res.status(400).json({ error: "Paste a valid Spotify or SoundCloud playlist link" });

    const token = await getAppSpotifyToken();
    const playlistId = match[1];

    const metaRes = await fetch(`https://api.spotify.com/v1/playlists/${playlistId}?fields=name,tracks(total)`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const meta = await metaRes.json();
    if (!metaRes.ok) throw new Error(meta.error?.message || "Playlist must be set to Public");

    const total = meta.tracks?.total || 100;
    const tracks = [];

    for (let offset = 0; offset < total; offset += 100) {
      const pageRes = await fetch(
        `https://api.spotify.com/v1/playlists/${playlistId}/tracks?offset=${offset}&limit=100`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const pageData = await pageRes.json();
      if (!pageRes.ok || !pageData.items) break;

      for (const item of pageData.items) {
        const t = item.track;
        if (!t || !t.name) continue;
        tracks.push({
          title: t.name,
          artist: (t.artists || []).map(a => a.name).join(", "),
          album: t.album?.name || "",
          cover: t.album?.images?.[2]?.url || t.album?.images?.[0]?.url || "",
          scUrl: ""
        });
      }
    }

    res.json({ name: meta.name || "Imported Playlist", tracks });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Keep old route working too so existing HTML files don't break
app.get("/api/spotify-playlist", (req, res) => {
  res.redirect(307, `/api/playlist?url=${encodeURIComponent(req.query.url || "")}`);
});

// 3. Audio Stream Relay (Direct SoundCloud stream OR Piped/Invidious fallback)
const PIPED_INSTANCES = [
  "https://pipedapi.kavin.rocks",
  "https://pipedapi.adminforge.de",
  "https://api.piped.private.coffee",
  "https://pipedapi.leptons.xyz",
  "https://pipedapi.nosebs.ru"
];

const INVIDIOUS_INSTANCES = [
  "https://inv.nadeko.net",
  "https://invidious.nerdvpn.de",
  "https://invidious.privacyredirect.com",
  "https://yewtu.be"
];

async function pipeAudioUrl(audioUrl, mimeType, req, res) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
  };
  if (req.headers.range) headers.Range = req.headers.range;

  const audioFetch = await fetch(audioUrl, { headers, signal: AbortSignal.timeout(8000) });
  if (!audioFetch.ok && audioFetch.status !== 206) return false;

  res.status(audioFetch.status);
  res.setHeader("Content-Type", mimeType || "audio/mp4");
  if (audioFetch.headers.get("content-length")) {
    res.setHeader("Content-Length", audioFetch.headers.get("content-length"));
  }
  if (audioFetch.headers.get("content-range")) {
    res.setHeader("Content-Range", audioFetch.headers.get("content-range"));
  }
  res.setHeader("Accept-Ranges", "bytes");

  Readable.fromWeb(audioFetch.body).pipe(res);
  return true;
}

app.get("/api/stream", async (req, res) => {
  const query = (req.query.q || "").trim();
  const scUrl = (req.query.scUrl || "").trim();

  try {
    // A. Direct SoundCloud stream if track came from SoundCloud
    if (scUrl) {
      const scStream = await soundcloud.util.streamTrack(scUrl);
      res.setHeader("Content-Type", "audio/mpeg");
      scStream.pipe(res);
      return;
    }

    if (!query) return res.status(400).send("Missing query");

    // B. Search SoundCloud directly as a super-reliable audio source first!
    try {
      const scSearch = await soundcloud.tracks.search({ q: query, limit: 1 });
      const firstSc = scSearch.collection?.[0];
      if (firstSc && firstSc.permalink_url && firstSc.access === "playable") {
        const scStream = await soundcloud.util.streamTrack(firstSc.permalink_url);
        res.setHeader("Content-Type", "audio/mpeg");
        scStream.pipe(res);
        return;
      }
    } catch (e) {}

    // C. Fallback to YouTube via Piped & Invidious nodes
    const searchResult = await yts(`${query} official audio`);
    const video = searchResult.videos?.[0];
    if (!video || !video.videoId) return res.status(404).send("Track not found");

    const videoId = video.videoId;

    for (const instance of PIPED_INSTANCES) {
      try {
        const streamRes = await fetch(`${instance}/streams/${videoId}`, {
          signal: AbortSignal.timeout(4500)
        });
        if (!streamRes.ok) continue;

        const streamData = await streamRes.json();
        const audioStreams = (streamData.audioStreams || []).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
        const best = audioStreams.find(s => s.mimeType?.includes("mp4") || s.mimeType?.includes("m4a")) || audioStreams[0];

        if (best?.url && (await pipeAudioUrl(best.url, best.mimeType, req, res))) {
          return;
        }
      } catch (e) {}
    }

    for (const instance of INVIDIOUS_INSTANCES) {
      try {
        const invRes = await fetch(`${instance}/api/v1/videos/${videoId}`, {
          signal: AbortSignal.timeout(4500)
        });
        if (!invRes.ok) continue;

        const invData = await invRes.json();
        const formats = (invData.adaptiveFormats || [])
          .filter(f => f.type?.startsWith("audio/"))
          .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
        const best = formats.find(f => f.type?.includes("mp4")) || formats[0];

        if (best?.url && (await pipeAudioUrl(best.url, best.type.split(";")[0], req, res))) {
          return;
        }
      } catch (e) {}
    }

    res.status(502).send("All audio relays are currently busy");
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.listen(PORT, () => {
  console.log(`Lïl Müsic running on port ${PORT}`);
});
