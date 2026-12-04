const express = require("express");
const path = require("path");
const { Readable } = require("stream");
const yts = require("yt-search");
const { default: Soundcloud } = require("soundcloud.ts");
const ytdl = require("@distube/ytdl-core");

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

app.use(express.static(path.join(__dirname, "public")));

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

// 1. Multi-Source Live Track Search (Spotify + SoundCloud + YouTube in parallel)
app.get("/api/search", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) return res.json({ tracks: [] });

  const [spotifyTracks, scTracks, ytTracks] = await Promise.all([
    // Source A: Spotify Catalog
    (async () => {
      try {
        const token = await getAppSpotifyToken();
        const apiRes = await fetch(
          `https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&limit=10`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        const data = await apiRes.json();
        return (data.tracks?.items || []).map(t => ({
          title: t.name,
          artist: (t.artists || []).map(a => a.name).join(", "),
          album: t.album?.name || "",
          cover: t.album?.images?.[1]?.url || t.album?.images?.[0]?.url || "",
          scUrl: "",
          ytUrl: "",
          source: "Spotify"
        }));
      } catch {
        return [];
      }
    })(),

    // Source B: SoundCloud Full-Length Tracks
    (async () => {
      try {
        const scSearch = await soundcloud.tracks.search({ q, limit: 12 });
        return (scSearch.collection || [])
          .filter(t => t && t.title && t.permalink_url && (t.duration || 0) > 45000)
          .slice(0, 8)
          .map(t => ({
            title: t.title,
            artist: t.user?.username || "SoundCloud Artist",
            album: "SoundCloud",
            cover: t.artwork_url ? t.artwork_url.replace("-large", "-t300x300") : "",
            scUrl: t.permalink_url,
            ytUrl: "",
            source: "SoundCloud"
          }));
      } catch {
        return [];
      }
    })(),

    // Source C: YouTube Music / Audio Uploads
    (async () => {
      try {
        const searchResult = await yts(q);
        return (searchResult.videos || [])
          .filter(v => v && v.title && v.seconds > 45 && v.seconds < 900)
          .slice(0, 8)
          .map(v => {
            let cleanTitle = v.title
              .replace(/\((official\s*(music\s*)?video|audio|lyrics?|visualizer|hd|4k)\)/gi, "")
              .replace(/\[(official\s*(music\s*)?video|audio|lyrics?|visualizer|hd|4k)\]/gi, "")
              .trim();
            let artist = v.author?.name?.replace(/\s*-\s*Topic$/i, "") || "YouTube";
            if (cleanTitle.includes(" - ")) {
              const parts = cleanTitle.split(" - ");
              artist = parts[0].trim();
              cleanTitle = parts.slice(1).join(" - ").trim();
            }
            return {
              title: cleanTitle,
              artist,
              album: "YouTube",
              cover: v.thumbnail || "",
              scUrl: "",
              ytUrl: v.url || "",
              source: "YouTube"
            };
          });
      } catch {
        return [];
      }
    })()
  ]);

  // Interleave & deduplicate results so the user gets the best matches across all 3 platforms
  const combined = [];
  const seen = new Set();
  const maxLen = Math.max(spotifyTracks.length, scTracks.length, ytTracks.length);

  for (let i = 0; i < maxLen; i++) {
    for (const list of [spotifyTracks, scTracks, ytTracks]) {
      const item = list[i];
      if (!item) continue;
      const key = `${item.title.toLowerCase().replace(/[^a-z0-9]/g, "")}-${item.artist.toLowerCase().slice(0, 10)}`;
      if (!seen.has(key)) {
        seen.add(key);
        combined.push(item);
      }
    }
  }

  res.json({ tracks: combined.slice(0, 25) });
});

// 2. Import Public Spotify OR SoundCloud Playlist / Set / Track
app.get("/api/playlist", async (req, res) => {
  const url = (req.query.url || "").trim();
  if (!url) return res.status(400).json({ error: "Missing playlist URL" });

  try {
    // --- SOUNDCLOUD PLAYLIST / SET / TRACK ---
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
            scUrl: single.permalink_url || cleanUrl,
            ytUrl: ""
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
          } catch {}
        }
      }

      const tracks = hydratedTracks.map(t => ({
        title: t.title,
        artist: t.user?.username || "SoundCloud Artist",
        album: playlist.title || "SoundCloud",
        cover: t.artwork_url ? t.artwork_url.replace("-large", "-t300x300") : "",
        scUrl: t.permalink_url || "",
        ytUrl: ""
      }));

      return res.json({ name: playlist.title || "SoundCloud Playlist", tracks });
    }

    // --- SPOTIFY PLAYLIST ---
    const match = url.match(/playlist\/([a-zA-Z0-9]+)/);
    if (!match) return res.status(400).json({ error: "Paste a valid Spotify or SoundCloud playlist link" });

    const playlistId = match[1];
    let playlistName = "Imported Playlist";
    let tracks = [];

    try {
      const embedRes = await fetch(`https://open.spotify.com/embed/playlist/${playlistId}`, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36"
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
            scUrl: "",
            ytUrl: ""
          }));
      }
    } catch {}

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
          scUrl: "",
          ytUrl: ""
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
            scUrl: "",
            ytUrl: ""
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

app.get("/api/spotify-playlist", (req, res) => {
  res.redirect(307, `/api/playlist?url=${encodeURIComponent(req.query.url || "")}`);
});

// 3. Full-Length Audio Stream Relay (Direct SC/YT -> SC Search -> YT Search -> Deezer)
function cleanTrackQuery(raw) {
  return raw
    .replace(/\(feat\.[^)]*\)/gi, "")
    .replace(/\[feat\.[^\]]*\]/gi, "")
    .replace(/-\s*(remastered|radio edit|single version|deluxe|explicit|clean).*$/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function pipeAudioUrl(audioUrl, mimeType, req, res) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
  };
  if (req.headers.range) headers.Range = req.headers.range;

  const audioFetch = await fetch(audioUrl, { headers, signal: AbortSignal.timeout(9000) });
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

async function streamYoutubeVideo(videoUrl, req, res) {
  const agent = process.env.YT_COOKIE ? ytdl.createAgent(JSON.parse(process.env.YT_COOKIE)) : undefined;
  const info = await ytdl.getInfo(videoUrl, agent ? { agent } : {});
  const formats = ytdl.filterFormats(info.formats, "audioonly");
  const chosen =
    formats.find(f => f.mimeType?.includes("audio/mp4") && f.url) ||
    formats.find(f => f.url) ||
    ytdl.chooseFormat(info.formats, { quality: "highestaudio", filter: "audioonly" });

  if (chosen?.url) {
    return await pipeAudioUrl(chosen.url, chosen.mimeType?.split(";")[0] || "audio/mp4", req, res);
  }
  return false;
}

app.get("/api/stream", async (req, res) => {
  const rawQuery = (req.query.q || "").trim();
  const scUrl = (req.query.scUrl || "").trim();
  const ytUrl = (req.query.ytUrl || "").trim();

  try {
    // A. Direct SoundCloud URL if known
    if (scUrl) {
      try {
        const scClient = new Soundcloud();
        const scStream = await scClient.util.streamTrack(scUrl);
        res.setHeader("Content-Type", "audio/mpeg");
        scStream.on("error", () => { if (!res.headersSent) res.status(502).end(); });
        scStream.pipe(res);
        return;
      } catch {}
    }

    // B. Direct YouTube URL if known
    if (ytUrl) {
      try {
        if (await streamYoutubeVideo(ytUrl, req, res)) return;
      } catch {}
    }

    if (!rawQuery) return res.status(400).send("Missing query");
    const query = cleanTrackQuery(rawQuery);

    // C. Search SoundCloud top 12 results for any full-length playable upload (> 60s)
    try {
      const scClient = new Soundcloud();
      const scSearch = await scClient.tracks.search({ q: query, limit: 12 });
      const candidates = (scSearch.collection || []).filter(
        t => t.permalink_url && (t.duration || 0) > 60000 && t.policy !== "BLOCK" && t.policy !== "SNIP"
      );
      for (const candidate of candidates.slice(0, 3)) {
        try {
          const scStream = await scClient.util.streamTrack(candidate.permalink_url);
          res.setHeader("Content-Type", "audio/mpeg");
          scStream.on("error", () => { if (!res.headersSent) res.status(502).end(); });
          scStream.pipe(res);
          return;
        } catch {}
      }
    } catch {}

    // D. Search YouTube for official audio / lyric videos
    try {
      const searchResult = await yts(`${query} official audio`);
      const videos = (searchResult.videos || []).filter(v => v.seconds > 60 && v.seconds < 660).slice(0, 2);
      for (const video of videos) {
        try {
          if (await streamYoutubeVideo(video.url, req, res)) return;
        } catch {}
      }
    } catch {}

    // E. Guaranteed fallback: Deezer CDN MP3 stream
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
  console.log(`Lïl Müsic running on port ${PORT}`);
});
