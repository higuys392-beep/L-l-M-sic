const express = require("express");
const path = require("path");
const { Readable } = require("stream");
const yts = require("yt-search");
const { default: Soundcloud } = require("soundcloud.ts");
const ytdl = require("@distube/ytdl-core");
const youtubedl = require("youtube-dl-exec");

const app = express();
const PORT = process.env.PORT || 3000;

const CLIENT_ID = process.env.SPOTIFY_CLIENT_ID || "";
const CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET || "";

const soundcloud = new Soundcloud();

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  res.setHeader("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length, X-Audio-Source");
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

// Helper: Normalize mobile m.soundcloud.com & on.soundcloud.com links to desktop https://soundcloud.com/...
async function normalizeSoundCloudUrl(rawUrl) {
  let cleanUrl = rawUrl.split("?")[0].trim();

  if (cleanUrl.includes("on.soundcloud.com")) {
    const redirectRes = await fetch(cleanUrl, {
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36"
      }
    });
    cleanUrl = redirectRes.url.split("?")[0];
  }

  cleanUrl = cleanUrl.replace(/^https?:\/\/(m|mobile)\.soundcloud\.com/i, "https://soundcloud.com");
  return cleanUrl;
}

// Helper: Scrape a working SoundCloud API-v2 client_id automatically (cached 1 hour)
let cachedScClientId = process.env.SOUNDCLOUD_CLIENT_ID || "";
let scClientIdExpires = 0;

async function getSoundCloudClientId() {
  if (cachedScClientId && Date.now() < scClientIdExpires) return cachedScClientId;
  try {
    const homeRes = await fetch("https://soundcloud.com", {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" }
    });
    const html = await homeRes.text();
    const scriptUrls = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js/g)].map(m => m[0]);
    for (const jsUrl of scriptUrls.slice(-4)) {
      const jsRes = await fetch(jsUrl);
      const jsText = await jsRes.text();
      const idMatch = jsText.match(/client_id\s*:\s*"([a-zA-Z0-9]{32})"/);
      if (idMatch) {
        cachedScClientId = idMatch[1];
        scClientIdExpires = Date.now() + 3600 * 1000;
        return cachedScClientId;
      }
    }
  } catch {}
  return cachedScClientId;
}

// Relevance scorer so exact songs always rank at the top
function scoreTrack(track, query) {
  const q = query.toLowerCase().trim();
  const qWords = q.split(/\s+/).filter(Boolean);
  const title = (track.title || "").toLowerCase();
  const artist = (track.artist || "").toLowerCase();
  const full = `${title} ${artist}`;

  let score = 0;
  if (title === q) score += 120;
  else if (title.startsWith(q)) score += 85;
  else if (title.includes(q)) score += 60;
  if (full.includes(q)) score += 50;

  let matchedWords = 0;
  for (const w of qWords) {
    if (title.includes(w)) { score += 18; matchedWords++; }
    else if (artist.includes(w)) { score += 15; matchedWords++; }
  }
  if (qWords.length > 0 && matchedWords === qWords.length) score += 45;

  if (track.source === "Spotify") score += 28;
  else if (track.source === "Catalog") score += 24;
  else if (track.source === "YouTube") score += 16;
  else if (track.source === "SoundCloud") score += 12;

  const noiseWords = ["slowed", "reverb", "sped up", "nightcore", "bass boosted", "8d audio", "karaoke", "instrumental", "cover"];
  for (const nw of noiseWords) {
    if (title.includes(nw) && !q.includes(nw)) score -= 45;
  }
  return score;
}

// 1. Relevance-Ranked Multi-Source Search
app.get("/api/search", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) return res.json({ tracks: [] });

  const [spotifyTracks, deezerTracks, ytTracks, scTracks] = await Promise.all([
    (async () => {
      try {
        const token = await getAppSpotifyToken();
        const apiRes = await fetch(
          `https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&limit=12`,
          { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) }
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
      } catch { return []; }
    })(),

    (async () => {
      try {
        const dzRes = await fetch(
          `https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=12`,
          { signal: AbortSignal.timeout(5000) }
        );
        const dzData = await dzRes.json();
        return (dzData.data || []).map(t => ({
          title: t.title,
          artist: t.artist?.name || "Unknown Artist",
          album: t.album?.title || "",
          cover: t.album?.cover_medium || t.album?.cover || "",
          scUrl: "",
          ytUrl: "",
          source: "Catalog"
        }));
      } catch { return []; }
    })(),

    (async () => {
      try {
        const searchResult = await yts(q);
        return (searchResult.videos || [])
          .filter(v => v && v.title && v.seconds > 45 && v.seconds < 900)
          .slice(0, 10)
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
      } catch { return []; }
    })(),

    (async () => {
      try {
        const scSearch = await soundcloud.tracks.search({ q, limit: 12 });
        return (scSearch.collection || [])
          .filter(t => t && t.title && t.permalink_url && (t.duration || 0) > 60000)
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
      } catch { return []; }
    })()
  ]);

  const all = [...spotifyTracks, ...deezerTracks, ...ytTracks, ...scTracks];
  all.sort((a, b) => scoreTrack(b, q) - scoreTrack(a, q));

  const deduped = [];
  const seen = new Map();

  for (const item of all) {
    const normTitle = item.title.toLowerCase().replace(/\(.*?\)|\[.*?\]/g, "").replace(/[^a-z0-9]/g, "");
    const normArtist = item.artist.toLowerCase().split(/[,&]/)[0].replace(/[^a-z0-9]/g, "");
    const key = `${normTitle}-${normArtist}`;

    if (!seen.has(key)) {
      seen.set(key, item);
      deduped.push(item);
    } else {
      const existing = seen.get(key);
      if (!existing.ytUrl && item.ytUrl) existing.ytUrl = item.ytUrl;
      if (!existing.scUrl && item.scUrl) existing.scUrl = item.scUrl;
      if (!existing.cover && item.cover) existing.cover = item.cover;
    }
  }

  res.json({ tracks: deduped.slice(0, 25) });
});

// 2. Import Public Spotify OR SoundCloud Playlist / Set / Track (supports m.soundcloud.com)
app.get("/api/playlist", async (req, res) => {
  const url = (req.query.url || "").trim();
  if (!url) return res.status(400).json({ error: "Missing playlist URL" });

  try {
    if (url.includes("soundcloud.com")) {
      const cleanUrl = await normalizeSoundCloudUrl(url);

      // Method A: Direct SoundCloud API-v2 /resolve + bulk /tracks?ids=...
      try {
        const scClientId = await getSoundCloudClientId();
        if (scClientId) {
          const resolveRes = await fetch(
            `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(cleanUrl)}&client_id=${scClientId}`,
            { headers: { "User-Agent": "Mozilla/5.0" } }
          );
          if (resolveRes.ok) {
            const resolved = await resolveRes.json();

            if (resolved.kind === "track") {
              return res.json({
                name: resolved.title || "SoundCloud Track",
                tracks: [{
                  title: resolved.title || "Unknown Track",
                  artist: resolved.user?.username || "SoundCloud Artist",
                  album: "SoundCloud",
                  cover: resolved.artwork_url ? resolved.artwork_url.replace("-large", "-t300x300") : "",
                  scUrl: resolved.permalink_url || cleanUrl,
                  ytUrl: ""
                }]
              });
            }

            if (resolved.kind === "playlist" && Array.isArray(resolved.tracks)) {
              const trackMap = new Map();
              const missingIds = [];

              for (const t of resolved.tracks) {
                if (t && t.title) trackMap.set(t.id, t);
                else if (t && t.id) missingIds.push(t.id);
              }

              for (let i = 0; i < missingIds.length; i += 50) {
                const chunk = missingIds.slice(i, i + 50).join(",");
                const bulkRes = await fetch(
                  `https://api-v2.soundcloud.com/tracks?ids=${chunk}&client_id=${scClientId}`
                );
                if (bulkRes.ok) {
                  const fullList = await bulkRes.json();
                  for (const item of fullList) {
                    if (item && item.id) trackMap.set(item.id, item);
                  }
                }
              }

              const orderedTracks = resolved.tracks
                .map(t => trackMap.get(t.id))
                .filter(t => t && t.title)
                .map(t => ({
                  title: t.title,
                  artist: t.user?.username || "SoundCloud Artist",
                  album: resolved.title || "SoundCloud",
                  cover: t.artwork_url ? t.artwork_url.replace("-large", "-t300x300") : "",
                  scUrl: t.permalink_url || "",
                  ytUrl: ""
                }));

              if (orderedTracks.length > 0) {
                return res.json({
                  name: resolved.title || "SoundCloud Playlist",
                  tracks: orderedTracks
                });
              }
            }
          }
        }
      } catch {}

      // Method B: Desktop HTML window.__sc_hydration extraction
      try {
        const pageRes = await fetch(cleanUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36"
          }
        });
        const html = await pageRes.text();
        const hydMatch = html.match(/window\.__sc_hydration\s*=\s*(\[[\s\S]*?\]);<\/script>/);
        if (hydMatch) {
          const hydration = JSON.parse(hydMatch[1]);
          const playlistObj = hydration.find(h => h.hydratable === "playlist")?.data;
          const soundObj = hydration.find(h => h.hydratable === "sound")?.data;

          if (soundObj && !playlistObj) {
            return res.json({
              name: soundObj.title || "SoundCloud Track",
              tracks: [{
                title: soundObj.title || "Unknown Track",
                artist: soundObj.user?.username || "SoundCloud Artist",
                album: "SoundCloud",
                cover: soundObj.artwork_url ? soundObj.artwork_url.replace("-large", "-t300x300") : "",
                scUrl: soundObj.permalink_url || cleanUrl,
                ytUrl: ""
              }]
            });
          }

          if (playlistObj && Array.isArray(playlistObj.tracks)) {
            const hydrated = [];
            for (const t of playlistObj.tracks) {
              if (t && t.title) hydrated.push(t);
              else if (t && t.id) {
                const full = await soundcloud.tracks.get(t.id).catch(() => null);
                if (full && full.title) hydrated.push(full);
              }
            }
            if (hydrated.length > 0) {
              return res.json({
                name: playlistObj.title || "SoundCloud Playlist",
                tracks: hydrated.map(t => ({
                  title: t.title,
                  artist: t.user?.username || "SoundCloud Artist",
                  album: playlistObj.title || "SoundCloud",
                  cover: t.artwork_url ? t.artwork_url.replace("-large", "-t300x300") : "",
                  scUrl: t.permalink_url || "",
                  ytUrl: ""
                }))
              });
            }
          }
        }
      } catch {}

      // Method C: soundcloud.ts fallback on normalized desktop URL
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
        if (item.title) hydratedTracks.push(item);
        else if (item.id) {
          const full = await soundcloud.tracks.get(item.id).catch(() => null);
          if (full && full.title) hydratedTracks.push(full);
        }
      }

      return res.json({
        name: playlist.title || "SoundCloud Playlist",
        tracks: hydratedTracks.map(t => ({
          title: t.title,
          artist: t.user?.username || "SoundCloud Artist",
          album: playlist.title || "SoundCloud",
          cover: t.artwork_url ? t.artwork_url.replace("-large", "-t300x300") : "",
          scUrl: t.permalink_url || "",
          ytUrl: ""
        }))
      });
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

// 3. Sequential Full-Length Audio Stream Relay: 1. Spotify -> 2. YouTube -> 3. SoundCloud
const resolvedStreamCache = new Map();

function cleanTrackQuery(raw) {
  return raw
    .replace(/\(feat\.[^)]*\)/gi, "")
    .replace(/\[feat\.[^\]]*\]/gi, "")
    .replace(/-\s*(remastered|radio edit|single version|deluxe|explicit|clean).*$/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Step 1: Check Spotify first for canonical Track + Artist metadata
async function lookupSpotifyMetadata(query) {
  try {
    const token = await getAppSpotifyToken();
    const apiRes = await fetch(
      `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track&limit=1`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(4000) }
    );
    if (!apiRes.ok) return null;
    const data = await apiRes.json();
    const track = data.tracks?.items?.[0];
    if (!track) return null;

    const artist = (track.artists || []).map(a => a.name).join(" ");
    return {
      canonicalQuery: `${track.name} ${artist}`.trim(),
      previewUrl: track.preview_url || null
    };
  } catch {
    return null;
  }
}

// Step 2: Resolve full-length YouTube stream
async function resolveYoutubeDirect(videoUrl) {
  try {
    const rawUrl = await youtubedl(videoUrl, {
      getUrl: true,
      format: "bestaudio[ext=m4a]/bestaudio/best",
      noPlaylist: true,
      noWarnings: true,
      noCheckCertificates: true,
      socketTimeout: 4,
      extractorArgs: "youtube:player_client=android,ios",
      addHeader: ["referer:youtube.com", "user-agent:Mozilla/5.0"]
    });
    const directUrl = String(rawUrl || "").trim().split(/\r?\n/)[0];
    if (directUrl && directUrl.startsWith("http")) {
      return {
        type: "url",
        url: directUrl,
        mimeType: directUrl.includes("mime=audio%2Fwebm") ? "audio/webm" : "audio/mp4",
        sourceName: "YouTube-ytdlp",
        expiresAt: Date.now() + 1000 * 60 * 20
      };
    }
  } catch {}

  try {
    const agent = process.env.YT_COOKIE ? ytdl.createAgent(JSON.parse(process.env.YT_COOKIE)) : undefined;
    const info = await ytdl.getInfo(videoUrl, {
      ...(agent ? { agent } : {}),
      playerClients: ["ANDROID", "IOS"]
    });
    const formats = ytdl.filterFormats(info.formats, "audioonly");
    const chosen =
      formats.find(f => f.mimeType?.includes("audio/mp4") && f.url) ||
      formats.find(f => f.url);
    if (chosen?.url) {
      return {
        type: "url",
        url: chosen.url,
        mimeType: chosen.mimeType?.split(";")[0] || "audio/mp4",
        sourceName: "YouTube-ytdl",
        expiresAt: Date.now() + 1000 * 60 * 15
      };
    }
  } catch {}

  return null;
}

async function searchAndResolveYouTube(query) {
  try {
    const searchResult = await yts(`${query} official audio`);
    const topVideo = (searchResult.videos || []).find(v => v.seconds > 60 && v.seconds < 660);
    if (!topVideo) return null;
    return await resolveYoutubeDirect(topVideo.url);
  } catch {
    return null;
  }
}

// Step 3: Resolve full-length SoundCloud stream
async function resolveSoundCloudFullOnly(permalinkOrObj) {
  try {
    const scClientId = await getSoundCloudClientId();
    if (!scClientId) return null;

    let trackObj = typeof permalinkOrObj === "object" ? permalinkOrObj : null;
    if (!trackObj) {
      const clean = await normalizeSoundCloudUrl(permalinkOrObj);
      const res = await fetch(
        `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(clean)}&client_id=${scClientId}`,
        { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(4000) }
      );
      if (!res.ok) return null;
      trackObj = await res.json();
    }

    if (!trackObj || trackObj.policy === "SNIP" || trackObj.policy === "BLOCK") return null;
    if ((trackObj.duration || 0) <= 45000) return null;

    const transcodings = trackObj?.media?.transcodings || [];
    const prog = transcodings.find(t => t.format?.protocol === "progressive");
    if (prog?.url) {
      const sep = prog.url.includes("?") ? "&" : "?";
      const streamRes = await fetch(`${prog.url}${sep}client_id=${scClientId}`, {
        headers: { "User-Agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(4000)
      });
      if (streamRes.ok) {
        const streamData = await streamRes.json();
        if (streamData?.url && !streamData.url.includes(".m3u8")) {
          return {
            type: "url",
            url: streamData.url,
            mimeType: "audio/mpeg",
            sourceName: "SoundCloud-Progressive",
            expiresAt: Date.now() + 1000 * 60 * 12
          };
        }
      }
    }

    if (trackObj.permalink_url) {
      return {
        type: "sc-stream",
        permalink: trackObj.permalink_url,
        mimeType: "audio/mpeg",
        sourceName: "SoundCloud-HLS",
        expiresAt: Date.now() + 1000 * 60 * 12
      };
    }
  } catch {}
  return null;
}

async function searchAndResolveSoundCloud(query) {
  try {
    const scClientId = await getSoundCloudClientId();
    if (!scClientId) return null;
    const scRes = await fetch(
      `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&client_id=${scClientId}&limit=8`,
      { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(4000) }
    );
    if (!scRes.ok) return null;
    const scData = await scRes.json();
    const candidate = (scData.collection || []).find(
      t => (t.duration || 0) > 60000 && t.policy !== "SNIP" && t.policy !== "BLOCK"
    );
    if (!candidate) return null;
    return await resolveSoundCloudFullOnly(candidate);
  } catch {
    return null;
  }
}

async function resolvePlayableSource(rawQuery, scUrl, ytUrl) {
  const cacheKey = `${ytUrl}|${scUrl}|${rawQuery.toLowerCase()}`;
  const cached = resolvedStreamCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached;
  }

  const baseQuery = cleanTrackQuery(rawQuery);

  // 1. SPOTIFY FIRST: Resolve exact track & artist match from Spotify catalog
  const spotifyMatch = baseQuery ? await lookupSpotifyMetadata(baseQuery) : null;
  const searchQuery = spotifyMatch?.canonicalQuery || baseQuery;

  // 2. YOUTUBE SECOND: Check direct YouTube URL, then search YouTube using Spotify's verified query
  if (ytUrl) {
    const directYt = await resolveYoutubeDirect(ytUrl);
    if (directYt) {
      resolvedStreamCache.set(cacheKey, directYt);
      return directYt;
    }
  }
  if (searchQuery) {
    const ytResult = await searchAndResolveYouTube(searchQuery);
    if (ytResult) {
      ytResult.sourceName = spotifyMatch ? `Spotify->${ytResult.sourceName}` : ytResult.sourceName;
      resolvedStreamCache.set(cacheKey, ytResult);
      return ytResult;
    }
  }

  // 3. SOUNDCLOUD THIRD: Check direct SoundCloud URL, then search SoundCloud
  if (scUrl) {
    const directSc = await resolveSoundCloudFullOnly(scUrl);
    if (directSc) {
      resolvedStreamCache.set(cacheKey, directSc);
      return directSc;
    }
  }
  if (searchQuery) {
    const scResult = await searchAndResolveSoundCloud(searchQuery);
    if (scResult) {
      scResult.sourceName = spotifyMatch ? `Spotify->${scResult.sourceName}` : scResult.sourceName;
      resolvedStreamCache.set(cacheKey, scResult);
      return scResult;
    }
  }

  return null;
}

async function pipeSeekableAudio(source, req, res) {
  if (source.type === "sc-stream") {
    try {
      const scStream = await soundcloud.util.streamTrack(source.permalink);
      res.status(200);
      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("X-Audio-Source", source.sourceName);
      scStream.pipe(res);
      return true;
    } catch {
      return false;
    }
  }

  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
  };
  if (req.headers.range) {
    headers.Range = req.headers.range;
  }

  const audioFetch = await fetch(source.url, { headers, signal: AbortSignal.timeout(8000) });
  if (!audioFetch.ok && audioFetch.status !== 206) return false;

  res.status(audioFetch.status);
  res.setHeader("Content-Type", source.mimeType || audioFetch.headers.get("content-type") || "audio/mpeg");
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("X-Audio-Source", source.sourceName || "unknown");

  if (audioFetch.headers.get("content-length")) {
    res.setHeader("Content-Length", audioFetch.headers.get("content-length"));
  }
  if (audioFetch.headers.get("content-range")) {
    res.setHeader("Content-Range", audioFetch.headers.get("content-range"));
  }

  Readable.fromWeb(audioFetch.body).pipe(res);
  return true;
}

app.get("/api/stream", async (req, res) => {
  const rawQuery = (req.query.q || "").trim();
  const scUrl = (req.query.scUrl || "").trim();
  const ytUrl = (req.query.ytUrl || "").trim();

  if (!rawQuery && !scUrl && !ytUrl) return res.status(400).send("Missing query");

  try {
    let source = await resolvePlayableSource(rawQuery, scUrl, ytUrl);
    if (!source) return res.status(502).send("No full-length audio source found");

    const ok = await pipeSeekableAudio(source, req, res);
    if (!ok) {
      resolvedStreamCache.delete(`${ytUrl}|${scUrl}|${rawQuery.toLowerCase()}`);
      source = await resolvePlayableSource(rawQuery, scUrl, ytUrl);
      if (!source || !(await pipeSeekableAudio(source, req, res))) {
        if (!res.headersSent) res.status(502).send("Stream failed");
      }
    }
  } catch (err) {
    if (!res.headersSent) res.status(502).send("Audio unavailable: " + err.message);
  }
});

app.listen(PORT, () => {
  console.log(`Lïl Müsic running on port ${PORT}`);
});
