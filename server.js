const express = require("express");
const path = require("path");
const crypto = require("crypto");
const play = require("play-dl");

const app = express();
const PORT = process.env.PORT || 3000;

const CLIENT_ID = process.env.SPOTIFY_CLIENT_ID || "";
const CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET || "";

// In-memory session store mapping session IDs to Spotify access tokens
const sessions = new Map();

app.use(express.static(path.join(__dirname, "public")));

function getRedirectUri(req) {
  const proto = req.headers["x-forwarded-proto"] || req.protocol;
  return `${proto}://${req.get("host")}/callback`;
}

// 1. Start Spotify Login (Proxied through your domain)
app.get("/auth/spotify", (req, res) => {
  if (!CLIENT_ID || !CLIENT_SECRET) {
    return res.status(500).send("Missing SPOTIFY_CLIENT_ID or SPOTIFY_CLIENT_SECRET in server environment variables.");
  }
  const state = crypto.randomBytes(16).toString("hex");
  const scope = "playlist-read-private playlist-read-collaborative";
  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    scope,
    redirect_uri: getRedirectUri(req),
    state
  });
  res.redirect(`https://accounts.spotify.com/authorize?${params.toString()}`);
});

// 2. OAuth Callback: Exchange code for access token on server
app.get("/callback", async (req, res) => {
  const code = req.query.code;
  if (!code) return res.redirect("/?error=auth_failed");

  try {
    const authHeader = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");
    const tokenRes = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${authHeader}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: getRedirectUri(req)
      })
    });

    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) {
      return res.redirect("/?error=token_failed");
    }

    const sessionId = crypto.randomBytes(24).toString("hex");
    sessions.set(sessionId, {
      accessToken: tokenData.access_token,
      expiresAt: Date.now() + (tokenData.expires_in || 3600) * 1000
    });

    res.redirect(`/?sp_session=${sessionId}`);
  } catch (err) {
    console.error("OAuth callback error:", err.message);
    res.redirect("/?error=server_error");
  }
});

// 3. Fetch all user playlists (Exportify list view)
app.get("/api/me/playlists", async (req, res) => {
  const session = sessions.get(req.query.session);
  if (!session || Date.now() > session.expiresAt) {
    return res.status(401).json({ error: "Session expired. Please reconnect Spotify." });
  }

  try {
    let url = "https://api.spotify.com/v1/me/playlists?limit=50";
    const allPlaylists = [];

    while (url) {
      const apiRes = await fetch(url, {
        headers: { Authorization: `Bearer ${session.accessToken}` }
      });
      const data = await apiRes.json();
      if (!apiRes.ok) throw new Error(data.error?.message || "Failed to fetch playlists");

      for (const item of data.items || []) {
        allPlaylists.push({
          id: item.id,
          name: item.name,
          owner: item.owner?.display_name || "Unknown",
          total: item.tracks?.total || 0,
          public: item.public
        });
      }
      url = data.next;
    }

    res.json({ playlists: allPlaylists });
  } catch (err) {
    console.error("Playlists fetch error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 4. Fetch ALL tracks for a chosen playlist (handles 100+ songs automatically)
app.get("/api/me/playlist-tracks", async (req, res) => {
  const session = sessions.get(req.query.session);
  const playlistId = req.query.id;
  if (!session || Date.now() > session.expiresAt) {
    return res.status(401).json({ error: "Session expired. Please reconnect Spotify." });
  }
  if (!playlistId) return res.status(400).json({ error: "Missing playlist ID" });

  try {
    let url = `https://api.spotify.com/v1/playlists/${encodeURIComponent(playlistId)}/tracks?limit=100`;
    const tracks = [];

    while (url) {
      const apiRes = await fetch(url, {
        headers: { Authorization: `Bearer ${session.accessToken}` }
      });
      const data = await apiRes.json();
      if (!apiRes.ok) throw new Error(data.error?.message || "Failed to fetch tracks");

      for (const item of data.items || []) {
        const t = item.track;
        if (!t || !t.name) continue;
        tracks.push({
          title: t.name,
          artist: (t.artists || []).map(a => a.name).join(", ") || "Unknown Artist",
          album: t.album?.name || "",
          uri: t.uri || ""
        });
      }
      url = data.next;
    }

    res.json({ tracks });
  } catch (err) {
    console.error("Tracks fetch error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 5. Public Spotify playlist URL fallback (no login required, max 100 tracks)
app.get("/api/spotify-playlist", async (req, res) => {
  const url = req.query.url || "";
  const match = url.match(/playlist\/([a-zA-Z0-9]+)/);
  if (!match) return res.status(400).json({ error: "Invalid Spotify playlist URL" });

  try {
    const embedUrl = `https://open.spotify.com/embed/playlist/${match[1]}`;
    const response = await fetch(embedUrl, { headers: { "User-Agent": "Mozilla/5.0" } });
    const html = await response.text();
    const jsonMatch = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!jsonMatch) return res.status(404).json({ error: "Playlist is private or unavailable." });

    const parsed = JSON.parse(jsonMatch[1]);
    const entity = parsed?.props?.pageProps?.state?.data?.entity;
    if (!entity || !entity.trackList) return res.status(404).json({ error: "No tracks found." });

    const tracks = entity.trackList.map(t => ({
      title: t.title || "Unknown Title",
      artist: t.subtitle || "Unknown Artist"
    }));
    res.json({ name: entity.name || "Imported Spotify Playlist", tracks });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch public playlist" });
  }
});

// 6. Audio stream relay
app.get("/api/stream", async (req, res) => {
  const query = req.query.q;
  if (!query) return res.status(400).send("Missing query");

  try {
    const results = await play.search(`${query} official audio`, {
      source: { youtube: "video" },
      limit: 1
    });
    if (!results.length) return res.status(404).send("Track not found");

    const streamInfo = await play.stream(results[0].url, { quality: 2 });
    res.setHeader("Content-Type", streamInfo.type || "audio/webm");
    res.setHeader("Transfer-Encoding", "chunked");

    streamInfo.stream.on("error", () => {
      if (!res.headersSent) res.status(500).end();
    });
    streamInfo.stream.pipe(res);
  } catch (err) {
    res.status(500).send("Failed to resolve audio stream");
  }
});

app.listen(PORT, () => {
  console.log(`Lïl Müsic running on port ${PORT}`);
});
