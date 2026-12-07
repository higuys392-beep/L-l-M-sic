const express = require("express");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

let ytClient = null;
let ytInitAttempted = false;

async function getYt() {
  if (ytClient) return ytClient;
  if (ytInitAttempted) return null;
  ytInitAttempted = true;
  try {
    const { Innertube, UniversalCache } = require("youtubei.js");
    ytClient = await Innertube.create({
      cache: new UniversalCache(false),
      generate_session_locally: true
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

function isUnwantedEdit(query, candidateTitle) {
  const q = String(query || "").toLowerCase();
  const t = String(candidateTitle || "").toLowerCase();
  const blocked = ["remix", "nightcore", "sped up", "slowed", "reverb", "karaoke", "instrumental", "8d audio", "cover"];
  for (const word of blocked) {
    if (!q.includes(word) && t.includes(word)) return true;
  }
  return false;
}

app.get("/api/health", (req, res) => {
  res.json({ ok: true, mode: "file-bridge", timestamp: Date.now() });
});

const PIPED_INSTANCES = [
  "https://pipedapi.kavin.rocks",
  "https://pipedapi.tokhmi.xyz",
  "https://piped-api.garudalinux.org",
  "https://api.piped.projectsegfau.lt"
];

async function findFullAudioUrl(query) {
  const q = cleanQuery(query);
  if (!q) return "";

  // 1. Try YouTube InnerTube IOS / ANDROID direct audio stream
  try {
    const yt = await getYt();
    if (yt) {
      const search = await yt.music.search(q);
      let videoId = "";
      for (const shelf of search?.results || []) {
        for (const item of shelf?.contents || []) {
          const vid = item?.id || item?.video_id || "";
          const title = item?.title?.text || "";
          if (vid && !isUnwantedEdit(q, title)) {
            videoId = vid;
            break;
          }
        }
        if (videoId) break;
      }

      if (videoId) {
        for (const client of ["IOS", "ANDROID"]) {
          try {
            const info = await yt.getBasicInfo(videoId, { client });
            const formats = info?.streaming_data?.adaptive_formats || info?.streaming_data?.formats || [];
            const audio = formats
              .filter((f) => String(f.mime_type || "").startsWith("audio/") && f.url)
              .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
            if (audio?.url) return audio.url;
          } catch {}
        }

        // 2. Try Piped mirrors for that exact videoId
        for (const host of PIPED_INSTANCES) {
          try {
            const res = await fetch(`${host}/streams/${encodeURIComponent(videoId)}`, {
              signal: AbortSignal.timeout(3500)
            });
            if (!res.ok) continue;
            const data = await res.json();
            const stream = (data.audioStreams || []).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
            if (stream?.url) return stream.url;
          } catch {}
        }
      }
    }
  } catch {}

  // 3. Strict Audius full-track match (rejects all remixes/covers unless searched)
  try {
    const discRes = await fetch("https://api.audius.co", { signal: AbortSignal.timeout(3000) });
    const discJson = discRes.ok ? await discRes.json() : null;
    const host = discJson?.data?.[0] || "https://discoveryprovider.audius.co";
    const res = await fetch(
      `${host}/v1/tracks/search?query=${encodeURIComponent(q)}&app_name=AETHERIS`,
      { signal: AbortSignal.timeout(4000) }
    );
    if (res.ok) {
      const data = await res.json();
      const tokens = q.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      for (const item of (data.data || []).slice(0, 6)) {
        const title = item.title || "";
        const artist = item.user?.name || "";
        if (isUnwantedEdit(q, title)) continue;
        const hay = `${title} ${artist}`.toLowerCase();
        const matches = tokens.filter((t) => hay.includes(t)).length;
        if (tokens.length > 0 && matches / tokens.length >= 0.8 && item.id) {
          return `${host}/v1/tracks/${item.id}/stream?app_name=AETHERIS`;
        }
      }
    }
  } catch {}

  return "";
}

app.get("/api/resolve", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.json({ fullUrl: "" });

  const fullUrl = await findFullAudioUrl(q);
  const baseUrl = `${req.protocol}://${req.get("host")}`;
  res.json({
    fullUrl: fullUrl ? `${baseUrl}/api/stream?q=${encodeURIComponent(q)}` : ""
  });
});

app.get("/api/stream", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.status(400).end();

  const targetUrl = await findFullAudioUrl(q);
  if (!targetUrl) return res.status(404).end();

  try {
    const range = req.headers.range;
    const upstream = await fetch(targetUrl, {
      headers: {
        ...(range ? { Range: range } : {}),
        "User-Agent": "com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)"
      }
    });

    if (!upstream.ok && upstream.status !== 206) {
      return res.status(502).end();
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
    res.status(502).end();
  }
});

app.listen(PORT, () => {
  console.log(`AETHERIS file-bridge running on port ${PORT}`);
});
