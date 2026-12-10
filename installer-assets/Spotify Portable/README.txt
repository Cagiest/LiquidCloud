SPOTIFY PORTABLE  (Spotify + Spicetify + Spicy Lyrics, with a lyrics feed)
==========================================================================

FIRST TIME
  1. Double-click Setup.cmd (not as administrator).
     It downloads the official Spotify client and Spicetify into App\,
     installs Spicy Lyrics plus the Spicy Feed companion, and patches only
     the copy in this folder. Spotify opens once by itself and closes
     again; that's expected.
  2. Start Spotify with "Spotify Portable.exe". Pin that to Start/taskbar.
  3. Play a song and open the lyrics view (microphone button).
     Spicy Lyrics asks you to accept its terms the first time.

WHAT'S IN THE FOLDER
  Spotify Portable.exe  tiny launcher (exits once Spotify is running)
  launcher.ini          launcher options (portable data, memory flags)
  Setup.cmd             install / repair / re-apply Spicetify
  Update.cmd            get the newest Spotify + Spicetify and re-apply
  Spicetify.cmd         Spicetify prompt that uses this folder's config
  spicy-feed.js         companion that hands out the lyrics (see below)
  App\Spotify           the official Spotify desktop client
  App\Spicetify         Spicetify CLI
  Data\                 login, settings, cache, Spicetify config

HOW THE LYRICS GET TO YOUR SIDE
  Spotify runs normally and the real Spicy Lyrics extension fetches the
  synced lyrics as itself, on your own account. Nothing is forged and no
  key is needed. Two ways to pick the lyrics up:

  A) Spicy's own cache. Fetched lyrics are cached by the client under
     Data\Local\Spotify (CEF localStorage / IndexedDB). This lives inside
     this folder because the launcher keeps data portable. Note: Spicy
     stores fetched lyrics in its own packed format, so raw-reading those
     entries may need decoding on your end.

  B) The companion, spicy-feed.js. It reads the lyrics Spicy has rendered
     and hands them off already-decoded, three ways:
       1. window.SpicyFeed            latest state, read any time
       2. console.log "SPICYFEED {…}" one JSON line per change
       3. window event "spicyfeed"    CustomEvent(detail) for an in-page script
     Events: track, lyrics {lines:[{index,text}]}, line, word, nolyrics, view.

  Either way, Spicy only fetches when it has a reason to. To be sure every
  song's lyrics are fetched even while the window is minimized, keep the
  lyrics view active (open the lyrics page, or enable Popup/Compact lyrics)
  so each track triggers a fetch.

OPTIMIZING RAM
  It's the real Spotify (Chromium), so it won't drop to tens of MB, but you
  can shave it down:
  - launcher.ini -> LiteFlags already sets conservative memory flags
    (--renderer-process-limit=1, --disable-gpu-shader-disk-cache). The file
    lists more aggressive ones to try one at a time (--in-process-gpu,
    --disable-gpu, --js-flags). Watch Task Manager and drop any that misbehave.
  - In Spicy Lyrics' settings, use a static/simple background instead of the
    animated one, and keep the lyrics view closed when you're not watching it.
  - Setup already removes unused language packs, caps the song cache at 1 GB,
    strips crash telemetry and UI logging, and turns off start-with-Windows.
  A "minimize-trim" helper (pages Spotify's memory out while it's minimized,
  so the Task Manager number drops while it plays in the background) is
  possible but would make the launcher stay resident instead of exiting.
  Ask if you want it.

MOVING THE CACHE
  By default the cache sits in .\Data inside this folder. To move it (e.g. to
  another drive), set LocalDir in launcher.ini to an absolute path - that's
  LOCALAPPDATA, where the bulk of the cache and the lyrics store live. Your
  login stays wherever RoamingDir points (default .\Data\Roaming), so you can
  move just the cache and stay logged in. CacheDir moves only the Chromium/HTTP
  cache root. The launcher creates the folders for you. Note: the audio/song
  cache's "Offline storage location" can also be set inside Spotify's own
  Settings -> Storage, which some versions use instead of --cache-path - so
  after moving, check which folder actually grows.

WHY IT'S LIGHTER THAN A NORMAL SPICETIFY SETUP
  - No Marketplace, no theme, no custom apps: only Spicy Lyrics + the feed.
  - Spicetify strips Sentry crash telemetry and UI event logging.
  - Self-updates blocked, so Spotify can't reinstall itself into AppData and
    silently drop Spicetify. Run Update.cmd for a new version.

NOTES
  - Don't start App\Spotify\Spotify.exe directly; it would use the normal
    AppData folders and you'd look logged out.
  - In Spicetify.cmd, commands get -n added so Spicetify never restarts
    Spotify outside the launcher. Start Spotify again with the launcher.
  - Moving the folder is fine; run Setup.cmd once after moving it.
  - Ads on a free account are untouched.
  - The companion's DOM hooks match Spicy Lyrics as of now; if a future
    Spicy update renames them, the SELECTORS block in spicy-feed.js is the
    one place to adjust.
  - If you show these lyrics anywhere public, Spicy Lyrics asks for credit
    to them and the sync's uploader/maker.
