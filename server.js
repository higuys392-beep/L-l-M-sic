const express = require("express");
const cors = require("cors");
const path = require("path");
const { Innertube, UniversalCache } = require("youtubei.js");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "5mb" }));
app.use(express.static(path.join(__dirname, "public")));

let ytClient = null;
let ytInitPromise = null;

async function getYtMusic() {
  if (ytClient) return ytClient;
  if (!ytInitPromise) {
    ytInitPromise = Innertube.create({
      cache: new UniversalCache(false),
      generate_session_locally: true
    })
      .then((client) => {
        ytClient = client;
        return client;
      })
      .catch((err) => {
        ytInitPromise = null;
        throw err;
      });
  }
  return ytInitPromise;
}

function cleanQuery(q) {
  return String(q || "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeArtwork(url) {
  if (!url || typeof url !== "string") return "";
  return url
    .replace(/=w\d+-h\d+[^&?]*/g, "=w544-h544-l90-rj")
    .replace("100x100bb", "500x500bb");
}

function extractMusicItems(searchResult) {
  const tracks = [];
  const seen = new Set();

  const shelves = searchResult?.results || [];
  for (const shelf of shelves) {
    const contents = shelf?.contents || [];
    for (const item of contents) {
      const videoId = item?.id || item?.video_id || item?.endpoint?.payload?.videoId;
      const title =
        item?.title?.text ||
        (typeof item?.title === "string" ? item.title : "") ||
        item?.flex_columns?.[0]?.title?.text ||
        "";
      if (!videoId || !title || seen.has(videoId)) continue;
      seen.add(videoId);

      const artist =
        item?.artists?.map((a) => a.name).join(", ") ||
        item?.author?.name ||
        item?.flex_columns?.[1]?.title?.runs?.[0]?.text ||
        "Unknown Artist";

      const album = item?.album?.name || "";
      const duration =
        item?.duration?.seconds ||
        (typeof item?.duration === "number" ? item.duration : 180);

      const rawThumb =
        item?.thumbnails?.[0]?.url ||
        item?.thumbnail?.contents?.[0]?.url ||
        "";

      tracks.push({
        videoId,
        title,
        artist,
        album,
        duration,
        cover: normalizeArtwork(rawThumb),
        query: `${artist} - ${title}`
      });
    }
  }
  return tracks;
}

app.get("/api/health", async (req, res) => {
  try {
    await getYtMusic();
    res.json({ ok: true, engine: "youtube-music", timestamp: Date.now() });
  } catch {
    res.json({ ok: true, engine: "fallback", timestamp: Date.now() });
  }
});

// 1. Exact YouTube Music Song Search
async function searchYouTubeMusic(query, limit = 24) {
  const q = String(query || "").trim();
  if (!q) return [];

  try {
    const yt = await getYtMusic();
    const res = await yt.music.search(q, { type: "song" });
    const songs = extractMusicItems(res);
    if (songs.length > 0) return songs.slice(0, limit);
  } catch {
    // Fall back to general YouTube Music search if filtered shelf is empty
  }

  try {
    const yt = await getYtMusic();
    const res = await yt.music.search(q);
    const items = extractMusicItems(res);
    if (items.length > 0) return items.slice(0, limit);
  } catch {}

  // Backup metadata search via iTunes if YouTube Music is temporarily rate-limited
  try {
    const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(
      q
    )}&media=music&entity=song&limit=${limit}`;
    const res = await fetch(itunesUrl, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const data = await res.json();
      return (data.results || []).map((item) => ({
        videoId: "",
        title: item.trackName || "",
        artist: item.artistName || "",
        album: item.collectionName || "",
        duration: item.trackTimeMillis ? Math.round(item.trackTimeMillis / 1000) : 180,
        cover: normalizeArtwork(item.artworkUrl100),
        previewUrl: item.previewUrl || "",
        query: `${item.artistName} - ${item.trackName}`
      }));
    }
  } catch {}

  return [];
}

app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.json({ tracks: [] });
  const tracks = await searchYouTubeMusic(q, 24);
  res.json({ tracks });
});

// 2. Resolve Track to Direct Stream Endpoint (Works 100% on file://)
app.get("/api/resolve", async (req, res) => {
  const rawQ = String(req.query.q || "").trim();
  let videoId = String(req.query.id || "").trim();
  let cover = "";

  if (!videoId && rawQ) {
    const hits = await searchYouTubeMusic(cleanQuery(rawQ), 1);
    if (hits[0]) {
      videoId = hits[0].videoId || "";
      cover = hits[0].cover || "";
    }
  }

  const baseUrl = `${req.protocol}://${req.get("host")}`;
  if (videoId) {
    return res.json({
      query: rawQ,
      videoId,
      audioUrl: `${baseUrl}/api/stream?id=${encodeURIComponent(videoId)}&q=${encodeURIComponent(rawQ)}`,
      cover
    });
  }

  // Direct fallback if no videoId was found
  return res.json({
    query: rawQ,
    videoId: "",
    audioUrl: `${baseUrl}/api/stream?q=${encodeURIComponent(rawQ)}`,
    cover
  });
});

// 3. Direct Full-Track Audio Stream Proxy (No iframe, works on file://)
async function getFallbackDirectAudio(query) {
  // Audius full-track stream
  try {
    const discRes = await fetch("https://api.audius.co", { signal: AbortSignal.timeout(3500) });
    const discJson = discRes.ok ? await discRes.json() : null;
    const host = discJson?.data?.[0] || "https://discoveryprovider.audius.co";
    const res = await fetch(
      `${host}/v1/tracks/search?query=${encodeURIComponent(cleanQuery(query))}&app_name=AETHERIS`,
      { signal: AbortSignal.timeout(4500) }
    );
    if (res.ok) {
      const data = await res.json();
      const first = data.data?.[0];
      if (first?.id) {
        return `${host}/v1/tracks/${first.id}/stream?app_name=AETHERIS`;
      }
    }
  } catch {}

  // iTunes preview fallback
  try {
    const res = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(
        cleanQuery(query)
      )}&media=music&entity=song&limit=1`,
      { signal: AbortSignal.timeout(4500) }
    );
    if (res.ok) {
      const data = await res.json();
      if (data.results?.[0]?.previewUrl) return data.results[0].previewUrl;
    }
  } catch {}

  return "";
}

app.get("/api/stream", async (req, res) => {
  const videoId = String(req.query.id || "").trim();
  const query = String(req.query.q || "").trim();

  if (videoId) {
    try {
      const yt = await getYtMusic();
      const info = await yt.getBasicInfo(videoId);
      const format = info.chooseFormat({ type: "audio", quality: "best" });
      const decipheredUrl = format?.decipher(yt.session.player);

      if (decipheredUrl) {
        const rangeHeader = req.headers.range;
        const upstream = await fetch(decipheredUrl, {
          headers: {
            ...(rangeHeader ? { Range: rangeHeader } : {}),
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
          }
        });

        if (upstream.ok || upstream.status === 206) {
          res.status(upstream.status);
          const contentType = upstream.headers.get("content-type") || "audio/mp4";
          const contentLength = upstream.headers.get("content-length");
          const contentRange = upstream.headers.get("content-range");
          res.setHeader("Content-Type", contentType);
          res.setHeader("Accept-Ranges", "bytes");
          if (contentLength) res.setHeader("Content-Length", contentLength);
          if (contentRange) res.setHeader("Content-Range", contentRange);

          const reader = upstream.body.getReader();
          req.on("close", () => {
            try { reader.cancel(); } catch {}
          });

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(Buffer.from(value));
          }
          return res.end();
        }
      }
    } catch {
      // Fall through to backup audio stream if YouTube blocks datacenter IP
    }
  }

  if (query) {
    const fallbackUrl = await getFallbackDirectAudio(query);
    if (fallbackUrl) {
      return res.redirect(302, fallbackUrl);
    }
  }

  res.status(404).json({ error: "No playable audio stream found" });
});

// 4. Batch Match Imported Tracks Against YouTube Music
app.post("/api/match-tracks", async (req, res) => {
  const incoming = Array.isArray(req.body?.tracks) ? req.body.tracks : [];
  if (!incoming.length) return res.json({ tracks: [] });

  const matched = await Promise.all(
    incoming.slice(0, 60).map(async (item) => {
      const q = cleanQuery(item.query || `${item.artist || ""} - ${item.title || ""}`);
      if (!q) return item;
      try {
        const hits = await searchYouTubeMusic(q, 1);
        if (hits.length > 0) {
          return {
            videoId: hits[0].videoId || "",
            title: hits[0].title,
            artist: hits[0].artist,
            album: hits[0].album || item.album || "",
            duration: hits[0].duration || item.duration || 180,
            cover: hits[0].cover || item.cover || "",
            query: hits[0].query
          };
        }
      } catch {}
      return item;
    })
  );

  res.json({ tracks: matched });
});

// 5. Public Spotify Link Importer
app.post("/api/import-url", async (req, res) => {
  const url = String(req.body?.url || "").trim();
  if (!url.includes("spotify.com")) {
    return res.status(400).json({ error: "Please paste a valid public Spotify URL." });
  }

  try {
    const embedUrl = url.replace("open.spotify.com/", "open.spotify.com/embed/");
    const pageRes = await fetch(embedUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
      },
      signal: AbortSignal.timeout(7000)
    });

    if (!pageRes.ok) {
      return res.status(400).json({ error: "Could not read Spotify page. Make sure it is public." });
    }

    const html = await pageRes.text();
    const nextDataMatch = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!nextDataMatch) {
      return res.status(400).json({ error: "No tracklist found on that Spotify link." });
    }

    const parsed = JSON.parse(nextDataMatch[1]);
    const entity = parsed?.props?.pageProps?.state?.data?.entity || {};
    const playlistName = entity.name || entity.title || "Spotify Import";
    const trackList = entity.trackList || [];

    if (!trackList.length) {
      return res.status(400).json({ error: "Spotify playlist or album had 0 readable tracks." });
    }

    const rawTracks = trackList.map((t) => {
      const title = t.title || "Unknown Title";
      const artist = t.subtitle || "Unknown Artist";
      const primaryArtist = artist.split(",")[0].trim();
      return {
        title,
        artist,
        album: playlistName,
        duration: t.duration ? Math.round(t.duration / 1000) : 180,
        cover: "",
        query: `${primaryArtist} - ${title}`
      };
    });

    res.json({ name: playlistName, tracks: rawTracks });
  } catch {
    res.status(500).json({ error: "Failed to parse Spotify link." });
  }
});

app.listen(PORT, () => {
  console.log(`AETHERIS YouTube Music backend running on port ${PORT}`);
});
