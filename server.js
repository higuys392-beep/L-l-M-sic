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

// 1. Live Track Search (Spotify catalog, limit <= 10 per Feb 2026 Spotify Web API rules)
app.get("/api/search", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) return res.json({ tracks: [] });

  try {
    const token = await getAppSpotifyToken();
    const apiRes = await fetch(
      `https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&limit=10`,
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

// 2. Import ANY Public Spotify OR SoundCloud Playlist / Set / Track
app.get("/api/playlist", async (req, res) => {
  const url = (req.query.url || "").trim();
  if (!url) return res.status(400).json({ error: "Missing playlist URL" });

  try {
    // --- SOUNDCLOUD PLAYLIST / SET / TRACK (with stub track hydration) ---
    if (url.includes("soundcloud.com")) {
      let cleanUrl = url;
      if (url.includes("on.soundcloud.com")) {
        const redirectRes = await fetch(url, { redirect: "follow" });
        cleanUrl = redirectRes.url;
      }

      if (!cleanUrl.includes("/sets/")) {
        const single = await soundcloud.tracks.get(cleanUrl);
        return res.json({
          name: single.title || "SoundCloud Track",
          tracks: [{
            title: single.title || "Unknown Track",
            artist: single.user?.username || "SoundCloud Artist",
            album: "SoundCloud",
            cover: single.artwork_url ? single.artwork_url.replace("-large", "-t300x300") : "",
            scUrl: single.permalink_url || cleanUrl
          }]
        });
      }

      const playlist = await soundcloud.playlists.get(cleanUrl);
      const rawTracks = playlist.tracks || [];
      const hydratedTracks = [];

      for (const item of rawTracks) {
        if (!item) continue;
        if (item.title) {
          hydratedTracks.push(item);
        } else if (item.id) {
          try {
            const fullTrack = await soundcloud.tracks.get(item.id);
            if (fullTrack && fullTrack.title) hydratedTracks.push(fullTrack);
          } catch (e) {}
        }
      }

      const tracks = hydratedTracks.map(t => ({
        title: t.title,
        artist: t.user?.username || "SoundCloud Artist",
        album: playlist.title || "SoundCloud",
        cover: t.artwork_url ? t.artwork_url.replace("-large", "-t300x300") : "",
        scUrl: t.permalink_url || ""
      }));

      return res.json({ name: playlist.title || "SoundCloud Playlist", tracks });
    }

    // --- SPOTIFY PLAYLIST (Embed JSON extraction + /items API fallback) ---
    const match = url.match(/playlist\/([a-zA-Z0-9]+)/);
    if (!match) return res.status(400).json({ error: "Paste a valid Spotify or SoundCloud playlist link" });

    const playlistId = match[1];
    let playlistName = "Imported Playlist";
    let tracks = [];

    // Method 1: Public Spotify embed payload (bypasses Feb 2026 Client Credentials playlist restriction)
    try {
      const embedRes = await fetch(`https://open.spotify.com/embed/playlist/${playlistId}`, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36"
        }
      });
      const html = await embedRes.text();
      const nextDataMatch = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);

      if (nextDataMatch) {
        const nextData = JSON.parse(nextDataMatch[1]);
        const entity = nextData?.props?.pageProps?.state?.data?.entity;
        if (entity?.name) playlistName = entity.name;

        const trackList = entity?.trackList || [];
        tracks = trackList
          .filter(t => t && (t.title || t.name))
          .map(t => ({
            title: t.title || t.name,
            artist: t.subtitle || (t.artists || []).map(a => a.name).join(", ") || "Unknown Artist",
            album: playlistName,
            cover: t.images?.[0]?.url || entity?.coverArt?.sources?.[0]?.url || "",
            scUrl: ""
          }));
      }
    } catch (e) {}

    // Method 2: Fallback to Spotify Web API (/items endpoint)
    if (tracks.length === 0) {
      const token = await getAppSpotifyToken();
      const metaRes = await fetch(`https://api.spotify.com/v1/playlists/${playlistId}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const meta = await metaRes.json();
      if (!metaRes.ok) throw new Error(meta.error?.message || "Playlist must be set to Public");
      if (meta.name) playlistName = meta.name;

      const inlineItems = meta.items?.items || meta.tracks?.items || [];
      for (const entry of inlineItems) {
        const t = entry.item || entry.track;
        if (!t || !t.name) continue;
        tracks.push({
          title: t.name,
          artist: (t.artists || []).map(a => a.name).join(", "),
          album: t.album?.name || "",
          cover: t.album?.images?.[2]?.url || t.album?.images?.[0]?.url || "",
          scUrl: ""
        });
      }

      const total = meta.items?.total || meta.tracks?.total || tracks.length;
      for (let offset = tracks.length; offset < total; offset += 50) {
        const pageRes = await fetch(
          `https://api.spotify.com/v1/playlists/${playlistId}/items?offset=${offset}&limit=50`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (!pageRes.ok) break;
        const pageData = await pageRes.json();
        for (const entry of pageData.items || []) {
          const t = entry.item || entry.track;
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
    }

    if (tracks.length === 0) {
      throw new Error("Could not extract songs—make sure the playlist is Public and not Private or Blend.");
    }

    res.json({ name: playlistName, tracks });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Keep legacy route working
app.get("/api/spotify-playlist", (req, res) => {
  res.redirect(307, `/api/playlist?url=${encodeURIComponent(req.query.url || "")}`);
});

// 3. Fast Parallel Audio Stream Relay (SoundCloud Full Tracks + Parallel Invidious/Piped Race)
const PIPED_INSTANCES = [
  "https://pipedapi.kavin.rocks",
  "https://pipedapi.adminforge.de",
  "https://api.piped.private.coffee",
  "https://pipedapi.leptons.xyz"
];

const INVIDIOUS_INSTANCES = [
  "https://invidious.nerdvpn.de",
  "https://inv.nadeko.net",
  "https://invidious.privacyredirect.com"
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

async function resolveFastestYouTubeAudio(videoId) {
  const tasks = [
    ...INVIDIOUS_INSTANCES.map(async (instance) => {
      const r = await fetch(`${instance}/api/v1/videos/${videoId}`, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error("fail");
      const data = await r.json();
      const formats = (data.adaptiveFormats || [])
        .filter(f => f.type?.startsWith("audio/"))
        .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
      const best = formats.find(f => f.type?.includes("mp4")) || formats[0];
      if (!best?.url) throw new Error("no url");
      return { url: best.url, mimeType: best.type.split(";")[0] };
    }),
    ...PIPED_INSTANCES.map(async (instance) => {
      const r = await fetch(`${instance}/streams/${videoId}`, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error("fail");
      const data = await r.json();
      const streams = (data.audioStreams || []).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
      const best = streams.find(s => s.mimeType?.includes("mp4") || s.mimeType?.includes("m4a")) || streams[0];
      if (!best?.url) throw new Error("no url");
      return { url: best.url, mimeType: best.mimeType };
    })
  ];

  return Promise.any(tasks);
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

    // B. Search SoundCloud for a full playable track (> 60s, skips 30s Go+ previews)
    try {
      const scSearch = await soundcloud.tracks.search({ q: query, limit: 5 });
      const fullTrack = (scSearch.collection || []).find(
        t => t.permalink_url && t.policy === "ALLOW" && (t.duration || 0) > 60000
      );
      if (fullTrack) {
        const scStream = await soundcloud.util.streamTrack(fullTrack.permalink_url);
        res.setHeader("Content-Type", "audio/mpeg");
        scStream.pipe(res);
        return;
      }
    } catch (e) {}

    // C. Parallel race across Invidious & Piped nodes
    const searchResult = await yts(`${query} official audio`);
    const video = searchResult.videos?.[0];
    if (!video || !video.videoId) return res.status(404).send("Track not found");

    const best = await resolveFastestYouTubeAudio(video.videoId);
    if (await pipeAudioUrl(best.url, best.mimeType, req, res)) return;

    res.status(502).send("Stream proxy failed");
  } catch (err) {
    res.status(502).send("Audio unavailable: " + err.message);
  }
});

app.listen(PORT, () => {
  console.log(`Lïl Müsic running on port ${PORT}`);
});

