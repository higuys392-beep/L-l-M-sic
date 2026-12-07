const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "5mb" }));
app.use(express.static(path.join(__dirname, "public")));

let ytClient = null;
let ytInitAttempted = false;

async function getYtMusic() {
  if (ytClient) return ytClient;
  if (ytInitAttempted) return null;
  ytInitAttempted = true;
  try {
    const { Innertube, UniversalCache } = require("youtubei.js");
    ytClient = await Innertube.create({
      cache: new UniversalCache(false),
      generate_session_locally: true,
      lang: "en",
      location: "US"
    });
    return ytClient;
  } catch {
    return null;
  }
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

function isUnwantedEdit(query, candidateTitle) {
  const q = String(query || "").toLowerCase();
  const t = String(candidateTitle || "").toLowerCase();
  const blocked = ["remix", "nightcore", "sped up", "slowed", "reverb", "karaoke", "instrumental", "8d audio", "cover"];
  for (const word of blocked) {
    if (!q.includes(word) && t.includes(word)) return true;
  }
  return false;
}

app.get("/api/health", async (req, res) => {
  const yt = await getYtMusic();
  res.json({
    ok: true,
    engine: yt ? "youtube-music+catalog" : "catalog-direct",
    timestamp: Date.now()
  });
});

// 1. Reliable Multi-Catalog Search (iTunes + Deezer + YouTube Music ID enrichment)
async function searchOfficialSongs(query, limit = 24) {
  const q = String(query || "").trim();
  if (!q) return [];

  const results = [];
  const seen = new Set();

  // Primary A: iTunes Search API (fast, exact studio tracks, 30s AAC previews)
  try {
    const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(
      q
    )}&media=music&entity=song&limit=${limit}`;
    const res = await fetch(itunesUrl, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const data = await res.json();
      for (const item of data.results || []) {
        const title = item.trackName || "";
        const artist = item.artistName || "";
        if (!title || !artist) continue;
        if (isUnwantedEdit(q, title)) continue;

        const key = `${artist.toLowerCase()}::${title.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);

        results.push({
          videoId: "",
          title,
          artist,
          album: item.collectionName || "",
          duration: item.trackTimeMillis ? Math.round(item.trackTimeMillis / 1000) : 180,
          cover: normalizeArtwork(item.artworkUrl100),
          previewUrl: item.previewUrl || "",
          query: `${artist} - ${title}`
        });
      }
    }
  } catch {}

  // Primary B: Deezer Public Search API (supplement + 30s MP3 previews)
  if (results.length < 10) {
    try {
      const dzUrl = `https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=${limit}`;
      const res = await fetch(dzUrl, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const data = await res.json();
        for (const item of data.data || []) {
          const title = item.title || "";
          const artist = item.artist?.name || "";
          if (!title || !artist) continue;
          if (isUnwantedEdit(q, title)) continue;

          const key = `${artist.toLowerCase()}::${title.toLowerCase()}`;
          if (seen.has(key)) continue;
          seen.add(key);

          results.push({
            videoId: "",
            title,
            artist,
            album: item.album?.title || "",
            duration: item.duration || 180,
            cover: item.album?.cover_big || item.album?.cover_medium || "",
            previewUrl: item.preview || "",
            query: `${artist} - ${title}`
          });
        }
      }
    } catch {}
  }

  // Fallback C: Unfiltered YouTube Music search if iTunes/Deezer returned nothing
  if (results.length === 0) {
    try {
      const yt = await getYtMusic();
      if (yt) {
        const ytRes = await yt.music.search(q);
        const shelves = ytRes?.results || [];
        for (const shelf of shelves) {
          for (const item of shelf?.contents || []) {
            const videoId = item?.id || item?.video_id || "";
            const title = item?.title?.text || (typeof item?.title === "string" ? item.title : "") || "";
            const artist = item?.artists?.map((a) => a.name).join(", ") || item?.author?.name || "";
            if (!videoId || !title) continue;
            const key = `${artist.toLowerCase()}::${title.toLowerCase()}`;
            if (seen.has(key)) continue;
            seen.add(key);

            results.push({
              videoId,
              title,
              artist: artist || "YouTube Music",
              album: item?.album?.name || "",
              duration: item?.duration?.seconds || 180,
              cover: normalizeArtwork(item?.thumbnails?.[0]?.url || ""),
              previewUrl: "",
              query: artist ? `${artist} - ${title}` : title
            });
          }
        }
      }
    } catch {}
  }

  return results.slice(0, limit);
}

app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.json({ tracks: [] });
  const tracks = await searchOfficialSongs(q, 24);
  res.json({ tracks });
});

// 2. Resolve Direct Playable Audio URLs (Full Track if available + Guaranteed 30s Studio Preview)
async function findYouTubeVideoId(query) {
  try {
    const yt = await getYtMusic();
    if (!yt) return "";
    const ytRes = await yt.music.search(query);
    for (const shelf of ytRes?.results || []) {
      for (const item of shelf?.contents || []) {
        const vid = item?.id || item?.video_id || "";
        const title = item?.title?.text || "";
        if (vid && !isUnwantedEdit(query, title)) return vid;
      }
    }
  } catch {}
  return "";
}

async function extractDirectYouTubeAudioUrl(videoId) {
  if (!videoId) return "";
  try {
    const yt = await getYtMusic();
    if (!yt) return "";
    for (const client of ["IOS", "ANDROID"]) {
      try {
        const info = await yt.getBasicInfo(videoId, { client });
        const formats = info?.streaming_data?.adaptive_formats || info?.streaming_data?.formats || [];
        const audioFormats = formats
          .filter((f) => String(f.mime_type || "").startsWith("audio/") && f.url)
          .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
        if (audioFormats[0]?.url) return audioFormats[0].url;
      } catch {}
    }
  } catch {}
  return "";
}

async function fetchDirectPreviewUrl(query) {
  const q = cleanQuery(query);
  if (!q) return { previewUrl: "", cover: "" };

  // Try iTunes first
  try {
    const res = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=music&entity=song&limit=5`,
      { signal: AbortSignal.timeout(4500) }
    );
    if (res.ok) {
      const data = await res.json();
      const hit = (data.results || []).find(
        (r) => r.previewUrl && !isUnwantedEdit(q, r.trackName || "")
      );
      if (hit?.previewUrl) {
        return {
          previewUrl: hit.previewUrl,
          cover: normalizeArtwork(hit.artworkUrl100)
        };
      }
    }
  } catch {}

  // Try Deezer second
  try {
    const res = await fetch(
      `https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=5`,
      { signal: AbortSignal.timeout(4500) }
    );
    if (res.ok) {
      const data = await res.json();
      const hit = (data.data || []).find(
        (r) => r.preview && !isUnwantedEdit(q, r.title || "")
      );
      if (hit?.preview) {
        return {
          previewUrl: hit.preview,
          cover: hit.album?.cover_big || ""
        };
      }
    }
  } catch {}

  return { previewUrl: "", cover: "" };
}

app.get("/api/resolve", async (req, res) => {
  const rawQ = String(req.query.q || "").trim();
  let videoId = String(req.query.id || "").trim();
  const baseUrl = `${req.protocol}://${req.get("host")}`;

  const [previewData, resolvedVid] = await Promise.all([
    fetchDirectPreviewUrl(rawQ),
    videoId ? Promise.resolve(videoId) : findYouTubeVideoId(cleanQuery(rawQ))
  ]);

  videoId = resolvedVid || videoId;

  // Check if Render can actually extract a non-blocked full stream for this videoId
  let fullStreamUrl = "";
  if (videoId) {
    const rawYtUrl = await extractDirectYouTubeAudioUrl(videoId);
    if (rawYtUrl) {
      fullStreamUrl = `${baseUrl}/api/stream?id=${encodeURIComponent(videoId)}`;
    }
  }

  res.json({
    query: rawQ,
    videoId,
    audioUrl: fullStreamUrl || previewData.previewUrl || "",
    fallbackUrl: previewData.previewUrl || "",
    cover: previewData.cover || ""
  });
});

app.get("/api/stream", async (req, res) => {
  const videoId = String(req.query.id || "").trim();
  if (!videoId) return res.status(400).json({ error: "Missing videoId" });

  const directUrl = await extractDirectYouTubeAudioUrl(videoId);
  if (!directUrl) return res.status(404).json({ error: "Full stream unavailable" });

  try {
    const rangeHeader = req.headers.range;
    const upstream = await fetch(directUrl, {
      headers: {
        ...(rangeHeader ? { Range: rangeHeader } : {}),
        "User-Agent": "com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)"
      }
    });

    if (!upstream.ok && upstream.status !== 206) {
      return res.status(502).json({ error: "Upstream rejected stream" });
    }

    res.status(upstream.status);
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "audio/mp4");
    res.setHeader("Accept-Ranges", "bytes");
    const len = upstream.headers.get("content-length");
    const rng = upstream.headers.get("content-range");
    if (len) res.setHeader("Content-Length", len);
    if (rng) res.setHeader("Content-Range", rng);

    const reader = upstream.body.getReader();
    req.on("close", () => {
      try { reader.cancel(); } catch {}
    });

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch {
    res.status(502).json({ error: "Stream proxy interrupted" });
  }
});

// 3. Batch Match Imported Tracks
app.post("/api/match-tracks", async (req, res) => {
  const incoming = Array.isArray(req.body?.tracks) ? req.body.tracks : [];
  if (!incoming.length) return res.json({ tracks: [] });

  const matched = await Promise.all(
    incoming.slice(0, 60).map(async (item) => {
      const q = cleanQuery(item.query || `${item.artist || ""} - ${item.title || ""}`);
      if (!q) return item;
      try {
        const hits = await searchOfficialSongs(q, 1);
        if (hits.length > 0) {
          return {
            videoId: hits[0].videoId || "",
            title: hits[0].title,
            artist: hits[0].artist,
            album: hits[0].album || item.album || "",
            duration: hits[0].duration || item.duration || 180,
            cover: hits[0].cover || item.cover || "",
            previewUrl: hits[0].previewUrl || item.previewUrl || "",
            query: hits[0].query
          };
        }
      } catch {}
      return item;
    })
  );

  res.json({ tracks: matched });
});

// 4. Public Spotify Link Importer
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
  console.log(`AETHERIS backend running on port ${PORT}`);
});
