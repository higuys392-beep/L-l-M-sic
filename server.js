const express = require("express");
const path = require("path");
const { Readable } = require("stream");
const yts = require("yt-search");
const { default: Soundcloud } = require("soundcloud.ts");
const ytdl = require("@distube/ytdl-core");
const { YtDlp } = require("@choewy/yt-dlp");

const app = express();
const PORT = process.env.PORT || 3000;

const CLIENT_ID = process.env.SPOTIFY_CLIENT_ID || "";
const CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET || "";

const soundcloud = new Soundcloud();

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

app.use(express.json({ limit: "15mb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/health", (req, res) => {
  res.json({ ok: true, spotifyConfigured: Boolean(CLIENT_ID && CLIENT_SECRET) });
});

let cachedToken = "";
let tokenExpiresAt = 0;

async function getAppSpotifyToken() {
  if (cachedToken && Date.now() < tokenExpiresAt - 60000) return cachedToken;
  if (!CLIENT_ID || !CLIENT_SECRET) {
    throw new Error("Missing SPOTIFY_CLIENT_ID or SPOTIFY_CLIENT_SECRET");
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

// Built-in RFC-4180 CSV parser (no external dependencies needed)
function parseCsvText(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) return [];

  const splitLine = line => {
    const out = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === "," && !inQuotes) {
        out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };

  const headers = splitLine(lines[0]).map(h => h.toLowerCase().trim());
  return lines.slice(1).map(line => {
    const cols = splitLine(line);
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = cols[idx] || "";
    });
    return obj;
  });
}

// 1. Live Track Search (Spotify catalog with YouTube fallback)
app.get("/api/search", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) return res.json({ tracks: [] });

  try {
    if (CLIENT_ID && CLIENT_SECRET) {
      const token = await getAppSpotifyToken();
      const apiRes = await fetch(
        `https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&limit=12`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const data = await apiRes.json();
      const tracks = (data.tracks?.items || []).map(t => {
        const artistStr = (t.artists || []).map(a => a.name).join(", ");
        return {
          title: t.name,
          artist: artistStr,
          album: t.album?.name || "",
          duration: Math.round((t.duration_ms || 180000) / 1000),
          cover: t.album?.images?.[1]?.url || t.album?.images?.[0]?.url || "",
          scUrl: "",
          audioUrl: `/api/stream?q=${encodeURIComponent(`${artistStr} - ${t.name}`)}`
        };
      });
      return res.json({ tracks });
    }

    const ytRes = await yts(q);
    const tracks = (ytRes.videos || []).slice(0, 12).map(v => ({
      title: v.title,
      artist: v.author?.name || "YouTube",
      album: "YouTube Search",
      duration: v.seconds || 180,
      cover: v.thumbnail || "",
      scUrl: "",
      audioUrl: `/api/stream?q=${encodeURIComponent(v.title)}`
    }));
    res.json({ tracks });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Import CSV Playlist -> Optional Spotify Metadata + Auto /api/stream Resolution
app.post("/api/import-csv", async (req, res) => {
  try {
    const csvText = String(req.body?.csvText || "");
    if (!csvText.trim()) {
      return res.status(400).json({ error: "Empty CSV input" });
    }

    const records = parseCsvText(csvText);
    let token = null;
    try {
      if (CLIENT_ID && CLIENT_SECRET) token = await getAppSpotifyToken();
    } catch (e) {}

    const tracks = [];
    for (const norm of records) {
      const rawTitle = norm.title || norm.track || norm["track name"] || norm.name || norm.song || "";
      const rawArtist = norm.artist || norm.artists || norm["artist name(s)"] || norm["artist name"] || "";
      if (!rawTitle) continue;

      let title = rawTitle;
      let artist = rawArtist || "Unknown Artist";
      let album = norm.album || norm["album name"] || "Imported CSV";
      let cover = norm.cover || norm.artwork || norm.image || "";
      let duration = 180;

      const rawDur = norm.duration || norm["duration (ms)"] || norm.length || "";
      if (rawDur) {
        if (rawDur.includes(":")) {
          const p = rawDur.split(":").map(Number);
          duration = p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + (p[1] || 0);
        } else if (!Number.isNaN(Number(rawDur))) {
          const n = Number(rawDur);
          duration = n > 3600 ? Math.round(n / 1000) : Math.round(n);
        }
      }

      if (token) {
        try {
          const q = encodeURIComponent(rawArtist ? `track:${rawTitle} artist:${rawArtist}` : rawTitle);
          const spRes = await fetch(`https://api.spotify.com/v1/search?q=${q}&type=track&limit=1`, {
            headers: { Authorization: `Bearer ${token}` }
          });
          const spData = await spRes.json();
          const spTrack = spData?.tracks?.items?.[0];
          if (spTrack) {
            title = spTrack.name || title;
            artist = (spTrack.artists || []).map(a => a.name).join(", ") || artist;
            album = spTrack.album?.name || album;
            cover = spTrack.album?.images?.[1]?.url || spTrack.album?.images?.[0]?.url || cover;
            if (spTrack.duration_ms) duration = Math.round(spTrack.duration_ms / 1000);
          }
        } catch (e) {}
      }

      const directUrl = norm.audio_url || norm.url || norm.stream_url || norm.mp3 || "";
      const searchQuery = artist && artist !== "Unknown Artist" ? `${artist} - ${title}` : title;

      tracks.push({
        title,
        artist,
        album,
        duration,
        cover,
        scUrl: "",
        audioUrl: directUrl || `/api/stream?q=${encodeURIComponent(searchQuery)}`
      });
    }

    res.json({ tracks });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Import Public Spotify OR SoundCloud Playlist / Set / Track
app.get("/api/playlist", async (req, res) => {
  const url = (req.query.url || "").trim();
  if (!url) return res.status(400).json({ error: "Missing playlist URL" });

  try {
    if (url.includes("soundcloud.com")) {
      let cleanUrl = url;
      if (url.includes("on.soundcloud.com")) {
        const redirectRes = await fetch(url, { redirect: "follow" });
        cleanUrl = redirectRes.url;
      }

      if (!cleanUrl.includes("/sets/")) {
        const single = await soundcloud.tracks.get(cleanUrl);
        const scPermalink = single.permalink_url || cleanUrl;
        return res.json({
          name: single.title || "SoundCloud Track",
          tracks: [{
            title: single.title || "Unknown Track",
            artist: single.user?.username || "SoundCloud Artist",
            album: "SoundCloud",
            duration: Math.round((single.duration || 180000) / 1000),
            cover: single.artwork_url ? single.artwork_url.replace("-large", "-t300x300") : "",
            scUrl: scPermalink,
            audioUrl: `/api/stream?scUrl=${encodeURIComponent(scPermalink)}`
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
        duration: Math.round((t.duration || 180000) / 1000),
        cover: t.artwork_url ? t.artwork_url.replace("-large", "-t300x300") : "",
        scUrl: t.permalink_url || "",
        audioUrl: t.permalink_url
          ? `/api/stream?scUrl=${encodeURIComponent(t.permalink_url)}`
          : `/api/stream?q=${encodeURIComponent(`${t.user?.username || ""} - ${t.title}`)}`
      }));

      return res.json({ name: playlist.title || "SoundCloud Playlist", tracks });
    }

    const match = url.match(/playlist\/([a-zA-Z0-9]+)/);
    if (!match) return res.status(400).json({ error: "Paste a valid Spotify or SoundCloud playlist link" });

    const playlistId = match[1];
    let playlistName = "Imported Playlist";
    let tracks = [];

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
          .map(t => {
            const title = t.title || t.name;
            const artist = t.subtitle || (t.artists || []).map(a => a.name).join(", ") || "Unknown Artist";
            return {
              title,
              artist,
              album: playlistName,
              duration: Math.round((t.duration || 180000) / 1000),
              cover: t.images?.[0]?.url || entity?.coverArt?.sources?.[0]?.url || "",
              scUrl: "",
              audioUrl: `/api/stream?q=${encodeURIComponent(`${artist} - ${title}`)}`
            };
          });
      }
    } catch (e) {}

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
        const artist = (t.artists || []).map(a => a.name).join(", ");
        tracks.push({
          title: t.name,
          artist,
          album: t.album?.name || "",
          duration: Math.round((t.duration_ms || 180000) / 1000),
          cover: t.album?.images?.[2]?.url || t.album?.images?.[0]?.url || "",
          scUrl: "",
          audioUrl: `/api/stream?q=${encodeURIComponent(`${artist} - ${t.name}`)}`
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
          const artist = (t.artists || []).map(a => a.name).join(", ");
          tracks.push({
            title: t.name,
            artist,
            album: t.album?.name || "",
            duration: Math.round((t.duration_ms || 180000) / 1000),
            cover: t.album?.images?.[2]?.url || t.album?.images?.[0]?.url || "",
            scUrl: "",
            audioUrl: `/api/stream?q=${encodeURIComponent(`${artist} - ${t.name}`)}`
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

// Legacy route alias
app.get("/api/spotify-playlist", (req, res) => {
  res.redirect(307, `/api/playlist?url=${encodeURIComponent(req.query.url || "")}`);
});

// 4. Full-Length Audio Stream Relay (SoundCloud -> ytdl-core -> yt-dlp -> Deezer)
function cleanTrackQuery(raw) {
  return raw
    .replace(/\(feat\.[^)]*\)/gi, "")
    .replace(/\[feat\.[^\]]*\]/gi, "")
    .replace(/-\s*(remastered|radio edit|single version|deluxe).*$/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function pipeAudioUrl(audioUrl, mimeType, req, res) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
  };
  if (req.headers.range) headers.Range = req.headers.range;

  const audioFetch = await fetch(audioUrl, { headers, signal: AbortSignal.timeout(8000) });
  if (!audioFetch.ok && audioFetch.status !== 206) return false;

  res.status(audioFetch.status);
  res.setHeader("Content-Type", mimeType || "audio/mpeg");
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
  const rawQuery = (req.query.q || "").trim();
  const scUrl = (req.query.scUrl || "").trim();

  try {
    // A. Direct SoundCloud stream if imported from SoundCloud
    if (scUrl) {
      const scClient = new Soundcloud();
      const scStream = await scClient.util.streamTrack(scUrl);
      res.setHeader("Content-Type", "audio/mpeg");
      scStream.on("error", () => { if (!res.headersSent) res.status(502).end(); });
      scStream.pipe(res);
      return;
    }

    if (!rawQuery) return res.status(400).send("Missing query");
    const query = cleanTrackQuery(rawQuery);

    // B. Search SoundCloud top 10 results for any full-length playable upload (> 90s)
    try {
      const scClient = new Soundcloud();
      const scSearch = await scClient.tracks.search({ q: query, limit: 10 });
      const fullTrack = (scSearch.collection || []).find(
        t => t.permalink_url && (t.policy === "ALLOW" || t.access === "playable") && (t.duration || 0) > 90000
      );
      if (fullTrack) {
        const scStream = await scClient.util.streamTrack(fullTrack.permalink_url);
        res.setHeader("Content-Type", "audio/mpeg");
        scStream.on("error", () => { if (!res.headersSent) res.status(502).end(); });
        scStream.pipe(res);
        return;
      }
    } catch (e) {}

    // C. Search YouTube for lyric/audio uploads
    const searchResult = await yts(`${query} lyrics`);
    const video = (searchResult.videos || []).find(v => v.seconds > 60 && v.seconds < 600) || searchResult.videos?.[0];

    if (video?.url) {
      try {
        const agent = process.env.YT_COOKIE ? ytdl.createAgent(JSON.parse(process.env.YT_COOKIE)) : undefined;
        const info = await ytdl.getInfo(video.url, agent ? { agent } : {});
        const audioFormat = ytdl.chooseFormat(info.formats, {
          quality: "highestaudio",
          filter: "audioonly"
        });
        if (audioFormat?.url && (await pipeAudioUrl(audioFormat.url, audioFormat.mimeType?.split(";")[0] || "audio/mp4", req, res))) {
          return;
        }
      } catch (e) {}

      try {
        const { stream } = await new YtDlp({ url: video.url }).audio().stream();
        res.setHeader("Content-Type", "audio/webm");
        stream.on("error", () => { if (!res.headersSent) res.status(502).end(); });
        stream.pipe(res);
        return;
      } catch (e) {}
    }

    // D. Guaranteed fallback: Deezer CDN MP3 stream
    const dzRes = await fetch(`https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=1`);
    const dzData = await dzRes.json();
    const previewUrl = dzData.data?.[0]?.preview;
    if (previewUrl && (await pipeAudioUrl(previewUrl, "audio/mpeg", req, res))) {
      return;
    }

    res.status(502).send("No playable audio source found");
  } catch (err) {
    if (!res.headersSent) res.status(502).send("Audio unavailable: " + err.message);
  }
});

app.listen(PORT, () => {
  console.log(`Aetheris Music running on port ${PORT}`);
});
