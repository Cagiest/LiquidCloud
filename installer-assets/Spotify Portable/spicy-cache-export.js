// Spicy Lyrics cache exporter.
// Reads only the local Cache Storage entry that Spicy Lyrics already loaded.
// It never performs a lyrics request and never reads Spotify credentials.
(function spicyCacheExport() {
  "use strict";

  var CACHE_NAME = "SpicyLyrics_LyricsStore_g1";
  var seen = new Set();
  var retryTimers = new Map();
  var RETRIES = 12;
  var RETRY_MS = 1000;

  function trackInfo() {
    var p = Spicetify.Player && Spicetify.Player.data;
    var item = p && (p.item || p.track);
    var meta = (item && item.metadata) || {};
    if (!item) return null;
    var uri = item.uri || meta.uri || "";
    var match = /^spotify:track:([^:]+)$/.exec(uri);
    if (!match) return null;
    var artists = Array.isArray(item.artists) ? item.artists : [];
    var artist = artists.map(function (a) { return a && a.name; }).filter(Boolean).join(", ");
    return {
      id: match[1],
      uri: uri,
      title: item.name || meta.title || "",
      artist: artist || meta.artist_name || "",
      album: (item.album && item.album.name) || meta.album_name || "",
      durationMs: Number((Spicetify.Player.getDuration && Spicetify.Player.getDuration()) || item.duration || 0) || 0,
    };
  }

  function escapeXml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/\"/g, "&quot;").replace(/'/g, "&apos;");
  }

  function time(sec) {
    return Number(sec || 0).toFixed(3) + "s";
  }

  function buildTtml(track, lyrics) {
    var lines = [];
    var type = lyrics && lyrics.Type;
    if (type === "Syllable" && Array.isArray(lyrics.Content)) {
      lyrics.Content.forEach(function (line) {
        var syllables = (line && line.Lead && line.Lead.Syllables || []).slice();
        if (!syllables.length) return;
        var begin = Math.min.apply(null, syllables.map(function (s) { return Number(s.StartTime || 0); }));
        var end = Math.max.apply(null, syllables.map(function (s) { return Number(s.EndTime || s.StartTime || 0); }));
        var body = syllables.map(function (s) {
          return '<span begin="' + time(s.StartTime) + '" end="' + time(s.EndTime || s.StartTime) + '" itunes:isPartOfWord="' + (s.IsPartOfWord ? 'true' : 'false') + '">' + escapeXml(s.Text) + '</span>';
        }).join("");
        lines.push('<p begin="' + time(begin) + '" end="' + time(end) + '">' + body + '</p>');
      });
    } else if (lyrics && Array.isArray(lyrics.Lines)) {
      lyrics.Lines.forEach(function (line) {
        var text = line.Text || line.text || "";
        if (text) lines.push("<p>" + escapeXml(text) + "</p>");
      });
    }
    return '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" xml:lang="en">\n' +
      '  <head><metadata><title>' + escapeXml(track.title) + '</title><artist>' + escapeXml(track.artist) + '</artist></metadata></head>\n' +
      '  <body><div>' + lines.join("\n    ") + '</div></body>\n</tt>\n';
  }

  function safeName(value) {
    return String(value || "untitled").replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").replace(/[ .]+$/, "").slice(0, 160) || "untitled";
  }

  function downloadText(filename, text, type) {
    var blob = new Blob([text], { type: type });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = filename; a.style.display = "none";
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 5000);
  }

  function saveJson(track, envelope) {
    var payload = {
      schema: "spicy-lyrics-cache-export/v1",
      exportedAt: new Date().toISOString(),
      track: track,
      cache: {
        name: CACHE_NAME,
        version: envelope.CacheVersion,
        expiresAt: envelope.ExpiresAt,
      },
      timedLyrics: envelope.Content,
    };
    var name = track.id + " - " + safeName(track.title);
    downloadText(name + ".json", JSON.stringify(payload, null, 2), "application/json");
    downloadText(name + ".ttml", buildTtml(track, envelope.Content), "application/ttml+xml");
    console.log("[spicy-cache-export] saved", name + ".json/.ttml", track.title);
    window.dispatchEvent(new CustomEvent("spicycacheexport", { detail: payload }));
  }

  async function tryExport(track, attempt) {
    if (!track || seen.has(track.uri)) return;
    try {
      var cache = await caches.open(CACHE_NAME);
      var response = await cache.match("/" + track.id);
      if (!response) {
        if (attempt < RETRIES) retryTimers.set(track.uri, setTimeout(function () { tryExport(track, attempt + 1); }, RETRY_MS));
        else console.info("[spicy-cache-export] no cached lyrics", track.id, track.title);
        return;
      }
      var envelope = await response.json();
      if (!envelope || !envelope.Content || !envelope.CacheVersion) return;
      seen.add(track.uri);
      saveJson(track, envelope);
    } catch (e) {
      console.warn("[spicy-cache-export] cache read failed", e);
    }
  }

  function onSongChange() {
    var track = trackInfo();
    if (!track) return;
    var old = retryTimers.get(track.uri);
    if (old) clearTimeout(old);
    // Spicy may write its cache shortly after the player event.
    setTimeout(function () { tryExport(track, 0); }, 1200);
  }

  function boot() {
    if (!window.Spicetify || !Spicetify.Player || !window.caches) {
      setTimeout(boot, 500);
      return;
    }
    window.SpicyCacheExport = { exportCurrent: onSongChange, cacheName: CACHE_NAME };
    // The overlay queues a Spotify track ID on its loopback server. Selecting it
    // here keeps authentication and playback state inside the real Spotify client.
    var lastCommand = "";
    async function pollTrackCommand() {
      try {
        var res = await fetch("http://127.0.0.1:8766/portable-track", { cache: "no-store" });
        if (!res.ok) return;
        var data = await res.json();
        var id = data && data.id;
        if (!/^[A-Za-z0-9]{22}$/.test(id || "") || id === lastCommand) return;
        lastCommand = id;
        if (Spicetify.Player.setVolume) Spicetify.Player.setVolume(0);
        if (Spicetify.Player.playUri) Spicetify.Player.playUri("spotify:track:" + id);
        setTimeout(function () { try { if (Spicetify.Player.pause) Spicetify.Player.pause(); } catch (e) {} }, 1200);
      } catch (e) {}
    }
    setInterval(pollTrackCommand, 500);
    try { Spicetify.Player.addEventListener("songchange", onSongChange); } catch (e) {}
    onSongChange();
    console.log("[spicy-cache-export] ready");
  }
  boot();
})();
