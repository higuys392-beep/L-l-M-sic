const express = require("express");
const path = require("path");
const play = require("play-dl");

const app = express();
const PORT = process.env.PORT || 3000;

// Serve the frontend HTML player from /public
app.use(express.static(path.join(__dirname, "public")));

// Stream endpoint: searches track query on server and relays audio stream
app.get("/api/stream", async (req, res) => {
  const query = req.query.q;
  if (!query) return res.status(400).send("Missing query");

  try {
    const results = await play.search(`${query} official audio`, {
      source: { youtube: "video" },
      limit: 1
    });

    if (!results.length) {
      return res.status(404).send("Track not found");
    }

    const streamInfo = await play.stream(results[0].url, { quality: 2 });
    res.setHeader("Content-Type", streamInfo.type || "audio/webm");
    res.setHeader("Transfer-Encoding", "chunked");

    streamInfo.stream.on("error", (err) => {
      console.error("Stream error:", err.message);
      if (!res.headersSent) res.status(500).end();
    });

    streamInfo.stream.pipe(res);
  } catch (err) {
    console.error("Lookup error:", err.message);
    res.status(500).send("Failed to resolve audio stream");
  }
});

app.listen(PORT, () => {
  console.log(`Spotifast Cloud running on port ${PORT}`);
});
