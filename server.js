const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || "";

app.use(cors());
app.use(express.json({ limit: "5mb" }));
app.use(express.static(path.join(__dirname, "public")));

const AUDIUS_DISCOVERY_FALLBACKS = [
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
  } catch {
    // Use fallback host
  }
  return AUDIUS_DISCOVERY_FALLBACKS[0];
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

// 1. Health Check
app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    youtubeApiConfigured: Boolean(YOUTUBE_API_KEY),
    timestamp: Date.now()
  });
});

// 2. HTTPS YouTube IFrame Embed Host (Prevents file:// origin Error 153 & tracks session IDs)
app.get("/embed-host", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="referrer" content="strict-origin-when-cross-origin" />
  <title>aetheris-embed</title>
  <style>
    html, body, #player {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: #000;
      overflow: hidden;
    }
  </style>
</head>
<body>
  <div id="player"></div>
  <script src="https://www.youtube.com/iframe_api"></script>
  <script>
    let player = null;
    let playerReady = false;
    let currentSid = "";
    let currentVid = "";
    let progressTimer = null;

    function postToParent(payload) {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(
          Object.assign({ source: "aetheris-embed", sid: currentSid, videoId: currentVid }, payload),
          "*"
        );
      }
    }

    function startProgressLoop() {
      stopProgressLoop();
      progressTimer = setInterval(() => {
        if (!player || !playerReady || !currentSid) return;
        try {
          const state = player.getPlayerState();
          if (state === 1) {
            postToParent({
              event: "progress",
              currentTime: player.getCurrentTime() || 0,
              duration: player.getDuration() || 0
            });
          }
        } catch (e) {}
      }, 450);
    }

    function stopProgressLoop() {
      if (progressTimer) {
        clearInterval(progressTimer);
        progressTimer = null;
      }
    }

    window.onYouTubeIframeAPIReady = function () {
      player = new YT.Player("player", {
        width: "100%",
        height: "100%",
        playerVars: {
          autoplay: 1,
          controls: 0,
          disablekb: 1,
          fs: 0,
          iv_load_policy: 3,
          modestbranding: 1,
          playsinline: 1,
          rel: 0,
          origin: window.location.origin
        },
        events: {
          onReady: function () {
            playerReady = true;
            postToParent({ event: "host_ready" });
          },
          onStateChange: function (event) {
            if (!currentSid) return;
            postToParent({ event: "state", state: event.data });
            if (event.data === 1) {
              startProgressLoop();
            } else if (event.data === 0 || event.data === 2) {
              stopProgressLoop();
            }
          },
          onError: function (event) {
            if (!currentSid) return;
            stopProgressLoop();
            postToParent({ event: "error", code: event.data });
          }
        }
      });
    };

    window.addEventListener("message", function (event) {
      const msg = event.data;
      if (!msg || msg.target !== "aetheris-embed") return;

      if (msg.cmd === "load") {
        stopProgressLoop();
        currentSid = msg.sid || "";
        currentVid = msg.videoId || "";
        if (player && playerReady && currentVid) {
          try {
            player.loadVideoById({ videoId: currentVid, startSeconds: 0 });
            player.playVideo();
          } catch (e) {}
        }
      } else if (msg.cmd === "stop") {
        stopProgressLoop();
        currentSid = "";
        currentVid = "";
        if (player && playerReady) {
          try {
            player.stopVideo();
          } catch (e) {}
        }
      } else if (msg.cmd === "play") {
        if (player && playerReady) {
          try { player.playVideo(); } catch (e) {}
        }
      } else if (msg.cmd === "pause") {
        if (player && playerReady) {
          try { player.pauseVideo(); } catch (e) {}
        }
      } else if (msg.cmd === "seek") {
        if (player && playerReady && typeof msg.seconds === "number") {
          try { player.seekTo(msg.seconds, true); } catch (e) {}
        }
      } else if (msg.cmd === "volume") {
        if (player && playerReady && typeof msg.volume === "number") {
          try {
            if (msg.volume <= 0) {
              player.mute();
            } else {
              player.unMute();
              player.setVolume(msg.volume);
            }
          } catch (e) {}
        }
      }
    });
  </script>
</body>
</html>`);
});

// 3. Search Catalog (iTunes + Audius)
async function searchCatalogTracks(query, limit = 20) {
  const q = String(query || "").trim();
  if (!q) return [];

  const results = [];
  const seen = new Set();

  // Primary metadata from iTunes Search API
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
  } catch {
    // Fall through to Audius
  }

  // Supplement from Audius if needed
  if (results.length < 5) {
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
    } catch {
      // Ignore
    }
  }

  return results;
}

app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.json({ tracks: [] });
  const tracks = await searchCatalogTracks(q, 24);
  res.json({ tracks });
});

// 4. Resolve Streamable YouTube IDs + Direct Audio URLs
async function fetchYouTubeCandidates(query) {
  const candidates = [];
  const seen = new Set();

  // A. Official YouTube Data API v3 (if key is set on Render)
  if (YOUTUBE_API_KEY) {
    try {
      const ytUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&videoCategoryId=10&maxResults=5&q=${encodeURIComponent(
        `${query} official audio`
      )}&key=${encodeURIComponent(YOUTUBE_API_KEY)}`;
      const res = await fetch(ytUrl, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const data = await res.json();
        for (const item of data.items || []) {
          const vid = item.id?.videoId;
          if (vid && !seen.has(vid)) {
            seen.add(vid);
            candidates.push(vid);
          }
        }
      }
    } catch {
      // Fall through to HTML fallback
    }
  }

  // B. Lightweight YouTube Search Results Scrape (no API key needed)
  if (candidates.length === 0) {
    try {
      const searchPage = await fetch(
        `https://www.youtube.com/results?search_query=${encodeURIComponent(
          `${query} official audio`
        )}`,
        {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
            "Accept-Language": "en-US,en;q=0.9"
          },
          signal: AbortSignal.timeout(5500)
        }
      );
      if (searchPage.ok) {
        const html = await searchPage.text();
        const matches = html.matchAll(/"videoId":"([a-zA-Z0-9_-]{11})"/g);
        for (const m of matches) {
          const vid = m[1];
          if (!seen.has(vid)) {
            seen.add(vid);
            candidates.push(vid);
            if (candidates.length >= 5) break;
          }
        }
      }
    } catch {
      // Ignore
    }
  }

  return candidates;
}

async function fetchDirectAudioUrl(query) {
  // 1. Try Audius full-track stream
  try {
    const host = await getAudiusHost();
    const res = await fetch(
      `${host}/v1/tracks/search?query=${encodeURIComponent(query)}&app_name=AETHERIS`,
      { signal: AbortSignal.timeout(4500) }
    );
    if (res.ok) {
      const data = await res.json();
      const first = data.data?.[0];
      if (first?.id) {
        return {
          audioUrl: `${host}/v1/tracks/${first.id}/stream?app_name=AETHERIS`,
          cover: first.artwork?.["480x480"] || ""
        };
      }
    }
  } catch {
    // Fall through to iTunes preview
  }

  // 2. Fallback to iTunes 30s AAC preview
  try {
    const res = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(
        query
      )}&media=music&entity=song&limit=1`,
      { signal: AbortSignal.timeout(4500) }
    );
    if (res.ok) {
      const data = await res.json();
      const hit = data.results?.[0];
      if (hit?.previewUrl) {
        return {
          audioUrl: hit.previewUrl,
          cover: normalizeArtwork(hit.artworkUrl100)
        };
      }
    }
  } catch {
    // Ignore
  }

  return { audioUrl: "", cover: "" };
}

app.get("/api/resolve", async (req, res) => {
  const rawQ = String(req.query.q || "").trim();
  if (!rawQ) return res.status(400).json({ error: "Missing query" });

  const q = cleanQuery(rawQ);
  const [candidates, direct] = await Promise.all([
    fetchYouTubeCandidates(q),
    fetchDirectAudioUrl(q)
  ]);

  res.json({
    query: rawQ,
    videoId: candidates[0] || "",
    candidates,
    audioUrl: direct.audioUrl,
    cover: direct.cover
  });
});

// 5. Batch Match Imported Tracks Against Catalog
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
            query: hits[0].query
          };
        }
      } catch {
        // Keep original item
      }
      return item;
    })
  );

  res.json({ tracks: matched });
});

// 6. Public Spotify Link Importer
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
  console.log(`AETHERIS Studio backend running on port ${PORT}`);
});
