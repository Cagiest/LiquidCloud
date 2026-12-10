// spicy-feed.js — a tiny companion Spicetify extension.
//
// It does NOT fetch anything itself. It reads the timed lyrics that the real
// Spicy Lyrics extension has already fetched and rendered in YOUR Spotify
// client, and hands them off as a structured feed. Three ways to consume it:
//
//   1. window.SpicyFeed            -> latest state, read any time
//   2. console.log "SPICYFEED {…}" -> one NDJSON line per change (read via the
//                                     Spotify remote-debugging port, or DevTools)
//   3. window event "spicyfeed"    -> CustomEvent(detail) for another in-page script
//
// Feed events (the `event` field):
//   track   {title, artist, uri, durationMs}
//   lyrics  {uri, kind, lineCount, lines:[{index,text}]}
//   line    {index, text, positionMs}
//   word    {lineIndex, text, positionMs}
//   nolyrics{uri}
//   view    {open:bool}   // whether the lyrics DOM is currently present
//
// Requirements: the Spicy Lyrics view must be on screen (open the lyrics page
// or enable Popup/Compact lyrics) so the lyrics DOM exists to read.
//
// The DOM hooks (data-lyrics-type, [data-index], the "Active"/"Sung" classes)
// match Spicy Lyrics as of this build; if a future Spicy update renames them,
// update SELECTORS below.

(function spicyFeed() {
  "use strict";

  var SELECTORS = {
    page: "#SpicyLyricsPage",
    container: "[data-lyrics-type]",
    line: "[data-index]",
    activeClass: "Active",
  };

  // Wait until Spicetify's player API is ready.
  if (
    !window.Spicetify ||
    !Spicetify.Player ||
    !Spicetify.Player.data ||
    !Spicetify.Platform
  ) {
    setTimeout(spicyFeed, 300);
    return;
  }

  var state = {
    event: "idle",
    track: null, // {title, artist, uri, durationMs}
    lyrics: null, // {uri, kind, lineCount, lines:[{index,text}]}
    currentLine: null, // {index, text}
    currentWord: null, // {text}
    viewOpen: false,
  };
  window.SpicyFeed = state;

  function emit(ev) {
    try {
      // 2) NDJSON on the console — external readers filter on the prefix.
      console.log("SPICYFEED " + JSON.stringify(ev));
    } catch (e) {}
    try {
      // 3) In-page event for another script in the same client.
      window.dispatchEvent(new CustomEvent("spicyfeed", { detail: ev }));
    } catch (e) {}
  }

  function progressMs() {
    try {
      return Math.round(Spicetify.Player.getProgress());
    } catch (e) {
      return null;
    }
  }

  function readTrack() {
    try {
      var item = (Spicetify.Player.data && (Spicetify.Player.data.item || Spicetify.Player.data.track)) || {};
      var meta = item.metadata || {};
      var title = item.name || meta.title || "";
      var artist = "";
      if (Array.isArray(item.artists) && item.artists.length) {
        artist = item.artists.map(function (a) { return a.name; }).filter(Boolean).join(", ");
      } else if (meta.artist_name) {
        artist = meta.artist_name;
      }
      var uri = item.uri || "";
      var durationMs = (Spicetify.Player.getDuration && Spicetify.Player.getDuration()) || item.duration || (meta.duration ? Number(meta.duration) : 0) || 0;
      return { title: title, artist: artist, uri: uri, durationMs: Math.round(durationMs) };
    } catch (e) {
      return { title: "", artist: "", uri: "", durationMs: 0 };
    }
  }

  function getContainer() {
    var page = document.querySelector(SELECTORS.page);
    var scope = page || document;
    return scope.querySelector(SELECTORS.container);
  }

  // The ordered line elements, newest render.
  function lineElements(container) {
    if (!container) return [];
    return Array.prototype.slice.call(container.querySelectorAll(SELECTORS.line));
  }

  function lineText(el) {
    return (el.textContent || "").replace(/\s+/g, " ").trim();
  }

  function lineIndex(el) {
    var di = el.getAttribute("data-index");
    var n = di == null ? NaN : parseInt(di, 10);
    return isNaN(n) ? null : n;
  }

  // Read the whole current lyric list from the DOM.
  function snapshotLyrics(container) {
    if (!container) return null;
    var kind = container.getAttribute("data-lyrics-type") || "Unknown";
    var els = lineElements(container);
    if (!els.length) return null;
    var lines = els.map(function (el, i) {
      var idx = lineIndex(el);
      return { index: idx == null ? i : idx, text: lineText(el) };
    });
    return { uri: (state.track && state.track.uri) || "", kind: kind, lineCount: lines.length, lines: lines };
  }

  function hasClass(el, cls) {
    return el && el.classList && el.classList.contains(cls);
  }

  // The active line element (and, within it, the active word span if any).
  function findActive(container) {
    if (!container) return { line: null, word: null };
    var activeLine = null;
    var els = lineElements(container);
    for (var i = 0; i < els.length; i++) {
      if (hasClass(els[i], SELECTORS.activeClass)) { activeLine = els[i]; break; }
    }
    var word = null;
    if (activeLine) {
      // The deepest descendant still marked Active is the current word/syllable.
      var actives = activeLine.querySelectorAll("." + SELECTORS.activeClass);
      if (actives.length) word = actives[actives.length - 1];
    }
    return { line: activeLine, word: word };
  }

  // ---- change tracking -------------------------------------------------

  function onTrackChange() {
    var t = readTrack();
    if (state.track && state.track.uri === t.uri) return;
    state.track = t;
    state.lyrics = null;
    state.currentLine = null;
    state.currentWord = null;
    state.event = "track";
    emit({ event: "track", title: t.title, artist: t.artist, uri: t.uri, durationMs: t.durationMs });
    // The lyrics DOM may lag the song change; snapshot it shortly after.
    setTimeout(refreshLyricsSnapshot, 600);
    setTimeout(refreshLyricsSnapshot, 1800);
  }

  function refreshLyricsSnapshot() {
    var container = getContainer();
    var open = !!container && lineElements(container).length > 0;
    if (open !== state.viewOpen) {
      state.viewOpen = open;
      emit({ event: "view", open: open });
    }
    if (!open) return;
    var snap = snapshotLyrics(container);
    if (!snap) {
      if (!state.lyrics) emit({ event: "nolyrics", uri: (state.track && state.track.uri) || "" });
      return;
    }
    var changed = !state.lyrics || state.lyrics.lineCount !== snap.lineCount || state.lyrics.kind !== snap.kind;
    state.lyrics = snap;
    if (changed) emit({ event: "lyrics", uri: snap.uri, kind: snap.kind, lineCount: snap.lineCount, lines: snap.lines });
  }

  function onActiveChange() {
    var container = getContainer();
    if (!container) return;
    var a = findActive(container);

    var lineObj = null;
    if (a.line) {
      var idx = lineIndex(a.line);
      lineObj = { index: idx, text: lineText(a.line) };
    }
    var prev = state.currentLine;
    if ((lineObj && (!prev || prev.index !== lineObj.index || prev.text !== lineObj.text)) || (!lineObj && prev)) {
      state.currentLine = lineObj;
      state.currentWord = null;
      if (lineObj) emit({ event: "line", index: lineObj.index, text: lineObj.text, positionMs: progressMs() });
    }

    if (a.word) {
      var wtext = lineText(a.word);
      if (!state.currentWord || state.currentWord.text !== wtext) {
        state.currentWord = { text: wtext };
        emit({
          event: "word",
          lineIndex: state.currentLine ? state.currentLine.index : null,
          text: wtext,
          positionMs: progressMs(),
        });
      }
    }
  }

  // ---- wiring ----------------------------------------------------------

  var observer = new MutationObserver(function () {
    // Class flips (Active/Sung) and re-renders both land here; throttle to a frame.
    if (observer._pending) return;
    observer._pending = true;
    requestAnimationFrame(function () {
      observer._pending = false;
      onActiveChange();
    });
  });

  var observedRoot = null;
  function ensureObserving() {
    var page = document.querySelector(SELECTORS.page) || document.body;
    if (page && page !== observedRoot) {
      try { observer.disconnect(); } catch (e) {}
      observer.observe(page, { subtree: true, attributes: true, attributeFilter: ["class"], childList: true });
      observedRoot = page;
      refreshLyricsSnapshot();
    }
  }

  try {
    Spicetify.Player.addEventListener("songchange", onTrackChange);
  } catch (e) {}

  onTrackChange();
  ensureObserving();

  // Re-check the DOM root and snapshot periodically (the lyrics page mounts and
  // unmounts as the user navigates); also catches the view opening/closing.
  setInterval(function () {
    ensureObserving();
    refreshLyricsSnapshot();
  }, 1500);

  emit({ event: "ready" });
  console.log("[spicy-feed] running — window.SpicyFeed, 'SPICYFEED' console lines, and the 'spicyfeed' window event are live.");
})();
