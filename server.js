const express = require("express");
const path = require("path");
const { Readable } = require("stream");

const app = express();
// Allow requests from local file:// HTML files on Chromebooks
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

const PORT = process.env.PORT || 3000;

const CLIENT_ID = process.env.SPOTIFY_CLIENT_ID || "";
const CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET || "";

app.use(express.static(path.join(__dirname, "public")));

// Cached app-only Spotify token (NO user login needed)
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

// 1. Live Spotify-style Search (Songs & Artists, no login)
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
      cover: t.album?.images?.[2]?.url || t.album?.images?.[0]?.url || ""
    }));
    res.json({ tracks });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Import ANY Public Spotify Playlist URL into Player (Supports 100+ songs, no login)
app.get("/api/spotify-playlist", async (req, res) => {
  const url = req.query.url || "";
  const match = url.match(/playlist\/([a-zA-Z0-9]+)/);
  if (!match) return res.status(400).json({ error: "Invalid Spotify playlist link" });

  try {
    const token = await getAppSpotifyToken();
    const playlistId = match[1];

    const metaRes = await fetch(`https://api.spotify.com/v1/playlists/${playlistId}?fields=name`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const meta = await metaRes.json();
    if (!metaRes.ok) throw new Error(meta.error?.message || "Playlist must be set to Public");

    let nextUrl = `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=100`;
    const tracks = [];

    while (nextUrl) {
      const pageRes = await fetch(nextUrl, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const pageData = await pageRes.json();
      if (!pageRes.ok) break;

      for (const item of pageData.items || []) {
        const t = item.track;
        if (!t || !t.name) continue;
        tracks.push({
          title: t.name,
          artist: (t.artists || []).map(a => a.name).join(", "),
          album: t.album?.name || "",
          cover: t.album?.images?.[2]?.url || t.album?.images?.[0]?.url || ""
        });
      }
      nextUrl = pageData.next;
    }

    res.json({ name: meta.name || "Imported Playlist", tracks });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Direct Link-to-CSV File Download (Bypasses Chromebook blob download blocks)
app.get("/api/export-csv", async (req, res) => {
  const url = req.query.url || "";
  const match = url.match(/playlist\/([a-zA-Z0-9]+)/);
  if (!match) return res.status(400).send("Invalid Spotify playlist link");

  try {
    const token = await getAppSpotifyToken();
    const playlistId = match[1];

    const metaRes = await fetch(`https://api.spotify.com/v1/playlists/${playlistId}?fields=name`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const meta = await metaRes.json();
    if (!metaRes.ok) return res.status(400).send(meta.error?.message || "Playlist must be Public");

    let nextUrl = `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=100`;
    const rows = ['"Track Name","Artist Name(s)","Album Name"'];

    while (nextUrl) {
      const pageRes = await fetch(nextUrl, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const pageData = await pageRes.json();
      if (!pageRes.ok) break;

      for (const item of pageData.items || []) {
        const t = item.track;
        if (!t || !t.name) continue;
        const cols = [
          t.name,
          (t.artists || []).map(a => a.name).join(", "),
          t.album?.name || ""
        ].map(v => `"${String(v).replace(/"/g, '""')}"`);
        rows.push(cols.join(","));
      }
      nextUrl = pageData.next;
    }

    const safeName = (meta.name || "playlist").replace(/[^a-z0-9]/gi, "_");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}.csv"`);
    res.send(rows.join("\n"));
  } catch (err) {
    res.status(500).send("Failed to export CSV: " + err.message);
  }
});

// 4. Server-side POST fallback to download active library/search view as .CSV
app.use(express.urlencoded({ extended: true, limit: "5mb" }));
app.post("/api/download-csv", (req, res) => {
  const name = (req.body.name || "playlist").replace(/[^a-z0-9]/gi, "_");
  const csvContent = req.body.csv || "";
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${name}.csv"`);
  res.send(csvContent);
});

// 5. Reliable Audio Stream Relay (Piped API fallback chain)
const PIPED_INSTANCES = [
  "https://pipedapi.kavin.rocks",
  "https://pipedapi.adminforge.de",
  "https://api.piped.private.coffee",
  "https://pipedapi.leptons.xyz"
];

app.get("/api/stream", async (req, res) => {
  const query = (req.query.q || "").trim();
  if (!query) return res.status(400).send("Missing query");

  for (const instance of PIPED_INSTANCES) {
    try {
      const searchRes = await fetch(
        `${instance}/search?q=${encodeURIComponent(query + " audio")}&filter=music_songs`,
        { signal: AbortSignal.timeout(5000) }
      );
      if (!searchRes.ok) continue;

      const searchData = await searchRes.json();
      const first = (searchData.items || []).find(i => i.url && i.url.includes("/watch?v="));
      if (!first) continue;

      const videoId = first.url.split("v=")[1]?.split("&")[0];
      if (!videoId) continue;

      const streamRes = await fetch(`${instance}/streams/${videoId}`, {
        signal: AbortSignal.timeout(5000)
      });
      if (!streamRes.ok) continue;

      const streamData = await streamRes.json();
      const audioStreams = (streamData.audioStreams || []).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
      const bestAudio = audioStreams.find(s => s.mimeType?.includes("mp4") || s.mimeType?.includes("m4a")) || audioStreams[0];

      if (!bestAudio || !bestAudio.url) continue;

      const audioFetch = await fetch(bestAudio.url, {
        headers: req.headers.range ? { Range: req.headers.range } : {}
      });

      if (!audioFetch.ok && audioFetch.status !== 206) continue;

      res.status(audioFetch.status);
      res.setHeader("Content-Type", bestAudio.mimeType || "audio/mp4");
      if (audioFetch.headers.get("content-length")) {
        res.setHeader("Content-Length", audioFetch.headers.get("content-length"));
      }
      if (audioFetch.headers.get("content-range")) {
        res.setHeader("Content-Range", audioFetch.headers.get("content-range"));
      }
      res.setHeader("Accept-Ranges", "bytes");

      Readable.fromWeb(audioFetch.body).pipe(res);
      return;
    } catch (err) {
      // Try next Piped node
    }
  }

  res.status(502).send("No audio stream available right now");
});

app.listen(PORT, () => {
  console.log(`Lïl Müsic running on port ${PORT}`);
});
