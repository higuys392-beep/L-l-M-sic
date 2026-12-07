const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "5mb" }));
app.use(express.static(path.join(__dirname, "public")));

const AUDIUS_NODES = [
  "https://discoveryprovider.audius.co",
  "https://discoveryprovider2.audius.co",
  "https://discoveryprovider3.audius.co"
];

let cachedAudiusHost = null;
let audiusHostExpires = 0;

async function getAudiusHost() {
  if (cachedAudiusHost && Date.now() < audiusHostExpires) {
    return cachedAudiusHost;
  }
  try {
    const res = await fetch("https://api.audius.co", {
      signal: AbortSignal.timeout(4000)
    });
    if (res.ok) {
      const json = await res.json();
      if (Array.isArray(json.data) && json.data.length > 0) {
        cachedAudiusHost = json.data[0];
        audiusHostExpires = Date.now() + 10 * 60 * 1000;
        return cachedAudiusHost;
      }
    }
  } catch {}
  return AUDIUS_NODES[0];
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
  return url.replace("100x100bb", "500x500bb");
}

function scoreMatch(query, title, artist) {
  const qTokens = cleanQuery(query).toLowerCase().split(/\s+/).filter(Boolean);
  const hay = `${title} ${artist}`.toLowerCase();
  if (!qTokens.length) return 0;
  let hits = 0;
  for (const tok of qTokens) {
    if (hay.includes(tok)) hits++;
  }
  let score = hits / qTokens.length;
  // Penalize unwanted edits unless explicitly searched
  if (!/remix|nightcore|sped up|slowed|cover|karaoke|instrumental/i.test(query)) {
    if (/remix|nightcore|sped up|slowed|karaoke|instrumental/i.test(title)) {
      score -= 0.35;
    }
  }
  return score;
}

app.get("/api/health", (req, res) => {
  res.json({ ok: true, mode: "direct-audio", timestamp: Date.now() });
});

async function searchCatalogTracks(query, limit = 24) {
  const q = String(query || "").trim();
  if (!q) return [];

  const results = [];
  const seen = new Set();

  // 1. iTunes metadata + previewUrl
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
        const key = `${artist.toLowerCase()}::${title.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);

        results.push({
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

  // 2. Audius full-track catalog
  try {
    const host = await getAudiusHost();
    const audiusUrl = `${host}/v1/tracks/search?query=${encodeURIComponent(
      q
    )}&app_name=AETHERIS`;
    const res = await fetch(audiusUrl, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const data = await res.json();
      for (const t of (data.data || []).slice(0, limit)) {
        const title = t.title || "";
        const artist = t.user?.name || "";
        if (!title || !artist) continue;
        const key = `${artist.toLowerCase()}::${title.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);

        results.push({
          title,
          artist,
          album: "",
          duration: t.duration || 180,
          cover: t.artwork?.["480x480"] || t.artwork?.["150x150"] || "",
          previewUrl: `${host}/v1/tracks/${t.id}/stream?app_name=AETHERIS`,
          query: `${artist} - ${title}`
        });
      }
    }
  } catch {}

  return results;
}

app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.json({ tracks: [] });
  const tracks = await searchCatalogTracks(q, 24);
  res.json({ tracks });
});

app.get("/api/resolve", async (req, res) => {
  const rawQ = String(req.query.q || "").trim();
  if (!rawQ) return res.status(400).json({ error: "Missing query" });

  const q = cleanQuery(rawQ);
  let bestAudiusUrl = "";
  let bestAudiusCover = "";
  let bestAudiusScore = 0;

  // Search Audius for best full-track match
  try {
    const host = await getAudiusHost();
    const audiusRes = await fetch(
      `${host}/v1/tracks/search?query=${encodeURIComponent(q)}&app_name=AETHERIS`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (audiusRes.ok) {
      const data = await audiusRes.json();
      for (const item of (data.data || []).slice(0, 8)) {
        if (!item?.id) continue;
        const s = scoreMatch(q, item.title || "", item.user?.name || "");
        if (s > bestAudiusScore) {
          bestAudiusScore = s;
          bestAudiusUrl = `${host}/v1/tracks/${item.id}/stream?app_name=AETHERIS`;
          bestAudiusCover = item.artwork?.["480x480"] || "";
        }
      }
    }
  } catch {}

  // Also fetch iTunes preview as guaranteed fallback
  let itunesPreviewUrl = "";
  let itunesCover = "";
  try {
    const itRes = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(
        q
      )}&media=music&entity=song&limit=3`,
      { signal: AbortSignal.timeout(4500) }
    );
    if (itRes.ok) {
      const data = await itRes.json();
      const hit = (data.results || []).find((r) => r.previewUrl);
      if (hit) {
        itunesPreviewUrl = hit.previewUrl;
        itunesCover = normalizeArtwork(hit.artworkUrl100);
      }
    }
  } catch {}

  // Use Audius full stream if it's a solid match; otherwise use iTunes preview so we never play a random unrelated song
  const useAudius = bestAudiusUrl && bestAudiusScore >= 0.45;
  const primaryUrl = useAudius ? bestAudiusUrl : itunesPreviewUrl || bestAudiusUrl;
  const fallbackUrl = useAudius ? itunesPreviewUrl : "";

  res.json({
    query: rawQ,
    audioUrl: primaryUrl,
    fallbackUrl,
    cover: bestAudiusCover || itunesCover
  });
});

app.post("/api/match-tracks", async (req, res) => {
  const incoming = Array.isArray(req.body?.tracks) ? req.body.tracks : [];
  if (!incoming.length) return res.json({ tracks: [] });

  const matched = await Promise.all(
    incoming.slice(0, 60).map(async (item) => {
      const q = cleanQuery(item.query || `${item.artist || ""} - ${item.title || ""}`);
      if (!q) return item;
      try {
        const hits = await searchCatalogTracks(q, 1);
        if (hits.length > 0) {
          return {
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
  console.log(`AETHERIS direct-audio backend running on port ${PORT}`);
});
