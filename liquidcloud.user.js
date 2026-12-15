// ==UserScript==
// @name         LiquidCloud
// @namespace    http://tampermonkey.net/
// @version      8.71
// @homepageURL  https://github.com/Cagiest/LiquidCloud
// @supportURL   https://github.com/Cagiest/LiquidCloud/issues
// @updateURL    https://raw.githubusercontent.com/Cagiest/LiquidCloud/main/liquidcloud.user.js
// @downloadURL  https://raw.githubusercontent.com/Cagiest/LiquidCloud/main/liquidcloud.user.js
// @description  LiquidCloud: a new look for SoundCloud. Floating player bar with the progress under the controls, SF Pro font, a background coloured by the cover, and synced lyrics
// @match        https://soundcloud.com/*
// @match        https://open.spotify.com/*
// @grant        GM_addStyle
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM.addStyle
// @grant        GM.xmlHttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM.getValue
// @grant        GM.setValue
// @connect      genius.com
// @connect      127.0.0.1
// @noframes
// @run-at       document-start
// ==/UserScript==

(function() {
    'use strict';

    // The regular Tampermonkey install and the development loader can coexist.
    // Keep the page singleton so a loader refresh never creates duplicate panels,
    // observers, timers, or player controls.
    const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const devForce = (typeof __LIQUIDCLOUD_DEV_FORCE__ !== 'undefined' && __LIQUIDCLOUD_DEV_FORCE__ === true) || pageWindow.__LIQUIDCLOUD_DEV_FORCE__ === true;
    // The dev loader is the single source of truth while iterating locally.
    // A normal installed build must yield when the loader has already mounted
    // its local source, while the loader-forced eval may replace a stale build.
    if (pageWindow.__LIQUIDCLOUD_ACTIVE__ && !devForce) return;
    pageWindow.__LIQUIDCLOUD_ACTIVE__ = true;
    if (devForce) pageWindow.__LIQUIDCLOUD_DEV_FORCE__ = false;

    /* On Spotify's web player LiquidCloud does one thing only: it tells Pretzel's Lyrics Overlay on this computer
       which track is playing. Windows only gets the song's name from the browser, and finding the Spotify track
       from a name can fail (a new release no lookup service knows yet), so the overlay couldn't ask Spicy Lyrics
       for its word-by-word lyrics. Nothing on the page changes. */
    if (location.hostname === 'open.spotify.com') {
        const post = (data) => {
            const details = { method: 'POST', url: 'http://127.0.0.1:8766/spotify', headers: { 'Content-Type': 'application/json' }, data: JSON.stringify(data), timeout: 3000 };
            try {
                if (typeof GM_xmlhttpRequest === 'function') GM_xmlhttpRequest(details);
                else if (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function') GM.xmlHttpRequest(details);
            } catch (e) {}
        };
        const playing = () => {
            const widget = document.querySelector('[data-testid="now-playing-widget"]') || document.querySelector('footer, [data-testid="now-playing-bar"]');
            if (!widget) return null;
            for (const a of widget.querySelectorAll('a[href]')) {
                const href = decodeURIComponent(a.getAttribute('href') || '');
                const m = href.match(/spotify:track:([A-Za-z0-9]{22})/) || href.match(/\/track\/([A-Za-z0-9]{22})/);
                if (!m) continue;
                const label = widget.getAttribute('aria-label') || ''; // "Now playing: Title by Artist"
                const named = label.match(/:\s*(.+?)\s+by\s+(.+)$/i);
                const title = (widget.querySelector('[data-testid="context-item-info-title"]') || a).textContent.trim() || (named ? named[1] : '');
                const artist = (widget.querySelector('[data-testid="context-item-info-subtitles"]') || {}).textContent || (named ? named[2] : '');
                return { id: m[1], title, artist: String(artist).trim() };
            }
            return null;
        };
        let sent = '', sentAt = 0;
        const check = () => {
            const now = playing();
            if (!now) return;
            // when the track changes, and every 20 s (the overlay may have started later)
            if (now.id !== sent || Date.now() - sentAt > 20000) { sent = now.id; sentAt = Date.now(); post(now); }
        };
        const begin = () => {
            check();
            // page changes call it straight away (a background tab's timers are slowed; these aren't)
            new MutationObserver(check).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['href', 'aria-label'] });
            setInterval(check, 2000);
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', begin, { once: true });
        else begin();
        return;
    }

    // SoundCloud keeps its audio element detached from the document and has
    // already connected it to Web Audio. Insert the mixer into that existing
    // connection when the player builds it; creating a second media source
    // for the element throws InvalidStateError and can silence playback.
    const mixerDefaults = { bass: 0, wet: 0, speed: 1, boosted: false, preservePitch: true };
    let mixerValues = { ...mixerDefaults };
    try { mixerValues = { ...mixerValues, ...JSON.parse(localStorage.getItem('lc-mixer') || '{}') }; } catch (e) {}
    // Typed values are not capped by the slider range. Speed must stay positive,
    // and a negative wet mix has no meaning for this reverb control.
    mixerValues.bass = Number.isFinite(Number(mixerValues.bass)) ? Number(mixerValues.bass) : 0;
    mixerValues.wet = Number.isFinite(Number(mixerValues.wet)) ? Math.max(0, Number(mixerValues.wet)) : 0;
    mixerValues.speed = Number.isFinite(Number(mixerValues.speed)) && Number(mixerValues.speed) > 0 ? Number(mixerValues.speed) : 1;
    mixerValues.boosted = mixerValues.boosted === true;
    mixerValues.preservePitch = mixerValues.preservePitch !== false;
    // Avoid retaining a graph (including its reverb buffer) for every song played.
    const mixerGraphs = new WeakMap();
    let mixerGraph = null;
    let mixerMedia = null;
    const applyMixerMedia = media => {
        if (!media) return;
        try {
            if (media.playbackRate !== mixerValues.speed) media.playbackRate = mixerValues.speed;
            if ('preservesPitch' in media) media.preservesPitch = mixerValues.preservePitch;
            else if ('webkitPreservesPitch' in media) media.webkitPreservesPitch = mixerValues.preservePitch;
            else if ('mozPreservesPitch' in media) media.mozPreservesPitch = mixerValues.preservePitch;
        } catch (e) { /* Never interrupt SoundCloud playback for a mixer setting. */ }
    };
    const nativeConnect = pageWindow.AudioNode?.prototype.connect;
    const nativeDisconnect = pageWindow.AudioNode?.prototype.disconnect;
    if (nativeConnect && pageWindow.MediaElementAudioSourceNode) {
        pageWindow.AudioNode.prototype.connect = function(destination, ...args) {
            if (!(this instanceof pageWindow.MediaElementAudioSourceNode) ||
                !(destination instanceof pageWindow.AudioNode) ||
                !(this.mediaElement instanceof pageWindow.HTMLAudioElement)) {
                return nativeConnect.call(this, destination, ...args);
            }
            try {
                const existing = mixerGraphs.get(this);
                if (existing && existing.destination === destination) {
                    nativeConnect.call(this, existing.bass, ...args);
                    mixerGraph = existing;
                    mixerMedia = this.mediaElement;
                    applyMixerMedia(mixerMedia);
                    return destination;
                }
                const context = this.context;
                const bass = context.createBiquadFilter();
                bass.type = 'lowshelf';
                bass.frequency.value = 180;
                bass.gain.value = mixerValues.bass;
                const dry = context.createGain();
                const wet = context.createGain();
                const mix = context.createGain();
                const bypass = context.createGain();
                const drive = context.createGain();
                const output = context.createGain();
                const compressor = context.createDynamicsCompressor();
                compressor.threshold.value = -18;
                compressor.knee.value = 12;
                compressor.ratio.value = 5;
                compressor.attack.value = 0.012;
                compressor.release.value = 0.18;
                bypass.gain.value = mixerValues.boosted ? 0 : 1;
                drive.gain.value = 2;
                output.gain.value = mixerValues.boosted ? 0.42 : 0;
                wet.gain.value = mixerValues.wet / 100 * 0.65;
                const reverb = context.createConvolver();
                const length = Math.round(context.sampleRate * 1.5);
                const impulse = context.createBuffer(2, length, context.sampleRate);
                for (let channel = 0; channel < 2; channel++) {
                    const data = impulse.getChannelData(channel);
                    for (let i = 0; i < length; i++) {
                        const decay = Math.pow(1 - i / length, 2.4);
                        data[i] = (Math.random() * 2 - 1) * decay;
                    }
                }
                reverb.buffer = impulse;
                nativeConnect.call(bass, dry);
                nativeConnect.call(dry, mix);
                nativeConnect.call(bass, reverb);
                nativeConnect.call(reverb, wet);
                nativeConnect.call(wet, mix);
                nativeConnect.call(mix, bypass);
                nativeConnect.call(bypass, destination);
                nativeConnect.call(mix, drive);
                nativeConnect.call(drive, compressor);
                nativeConnect.call(compressor, output);
                nativeConnect.call(output, destination);
                // Connect the source only after the downstream graph is complete.
                // On failure the original SoundCloud connection remains untouched.
                nativeConnect.call(this, bass, ...args);
                const graph = { bass, wet, bypass, output, destination };
                mixerGraphs.set(this, graph);
                mixerGraph = graph;
                mixerMedia = this.mediaElement;
                applyMixerMedia(mixerMedia);
                return destination;
            } catch (e) {
                // If SoundCloud changes its graph, preserve its original audio.
                return nativeConnect.call(this, destination, ...args);
            }
        };
    }
    if (nativeDisconnect && pageWindow.MediaElementAudioSourceNode) {
        pageWindow.AudioNode.prototype.disconnect = function(...args) {
            const graph = this instanceof pageWindow.MediaElementAudioSourceNode ? mixerGraphs.get(this) : null;
            if (!graph) return nativeDisconnect.apply(this, args);
            // SoundCloud disconnects the destination it originally passed to
            // connect(). Our source is connected to the inserted bass node.
            const routed = args[0] === graph.destination ? [graph.bass, ...args.slice(1)] : args;
            const result = nativeDisconnect.apply(this, routed);
            if (!args.length || typeof args[0] === 'number' || args[0] === graph.destination || args[0] === graph.bass) {
                mixerGraphs.delete(this);
                if (mixerGraph === graph) mixerGraph = null;
                try { nativeDisconnect.call(graph.bypass); } catch (e) {}
                try { nativeDisconnect.call(graph.output); } catch (e) {}
            }
            return result;
        };
    }
    const nativePlay = pageWindow.HTMLMediaElement?.prototype.play;
    if (nativePlay) pageWindow.HTMLMediaElement.prototype.play = function(...args) {
        if (this instanceof pageWindow.HTMLAudioElement) {
            mixerMedia = this;
            applyMixerMedia(this);
        }
        return nativePlay.apply(this, args);
    };

    const saveMixer = () => {
        try { localStorage.setItem('lc-mixer', JSON.stringify(mixerValues)); } catch (e) {}
        if (mixerGraph) {
            const graph = mixerGraph;
            try {
                graph.bass.gain.setTargetAtTime(mixerValues.bass, graph.bass.context.currentTime, 0.03);
                graph.wet.gain.setTargetAtTime(mixerValues.wet / 100 * 0.65, graph.wet.context.currentTime, 0.03);
                graph.bypass.gain.setTargetAtTime(mixerValues.boosted ? 0 : 1, graph.bypass.context.currentTime, 0.015);
                graph.output.gain.setTargetAtTime(mixerValues.boosted ? 0.42 : 0, graph.output.context.currentTime, 0.015);
            } catch (e) { /* An unsupported extreme value must not stop playback. */ }
        }
        applyMixerMedia(mixerMedia);
    };

    // Settings saved under the script's old name (before 7.3) move to the LiquidCloud names once
    try {
        [['sc-spotify-lyrics-keys', 'sc-lc-lyrics-keys'], ['sc-spotify-track-ids', 'sc-lc-track-ids'],
         ['sc-spotify-lyrics-full', 'sc-lc-settings'], ['sc-spotify-lyrics-timing', 'sc-lc-lyrics-timing']].forEach(([from, to]) => {
            const old = localStorage.getItem(from);
            if (old !== null && localStorage.getItem(to) === null) localStorage.setItem(to, old);
            localStorage.removeItem(from);
        });
    } catch (e) {}

    /* The script starts before the page is read (document-start) for one thing only: Safari's "Open in the
       SoundCloud app" banner on iPhone comes from <meta name="apple-itunes-app">, and removing it only works
       before Safari reaches it. Everything else waits for the page (main, below). */
    const stripAppBanner = () => document.querySelectorAll('meta[name="apple-itunes-app"]').forEach(m => m.remove());
    stripAppBanner();
    const bannerWatch = new MutationObserver(stripAppBanner);
    bannerWatch.observe(document.documentElement || document, { childList: true, subtree: true });
    const start = () => { stripAppBanner(); bannerWatch.disconnect(); main(); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();

    function main() {

    // Page-context window (needed to read SoundCloud's __sc_hydration from the sandbox)
    const W = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;

    /* ---------- Tampermonkey or the Userscripts app (Safari) ----------
       Tampermonkey has GM_addStyle, GM_xmlhttpRequest and unsafeWindow. The Userscripts app for Safari has the
       newer GM.addStyle / GM.xmlHttpRequest and no unsafeWindow, so the script uses these stand-ins. */
    const addStyle = (css) => {
        if (typeof GM_addStyle === 'function') return GM_addStyle(css);
        const style = document.createElement('style');
        style.textContent = css;
        (document.head || document.documentElement).appendChild(style);
        return style;
    };
    // GM_xmlhttpRequest's way: { method, url, headers, data, timeout, onload, onerror, ontimeout }, onload gets
    // { status, responseText }. Without either, a plain fetch (enough for sites that allow it, like LRCLIB).
    const gmRequest = (details) => {
        if (typeof GM_xmlhttpRequest === 'function') { GM_xmlhttpRequest(details); return; }
        let done = false;
        const once = (fn) => (value) => { if (done) return; done = true; if (fn) fn(value); };
        const onload = once(details.onload), onerror = once(details.onerror), ontimeout = once(details.ontimeout || details.onerror);
        if (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function') {
            const result = GM.xmlHttpRequest({ ...details, onload, onerror, ontimeout });
            if (result && typeof result.then === 'function') result.then((r) => { if (r && 'status' in r) onload(r); }, onerror);
            return;
        }
        const ctrl = new AbortController();
        const timer = details.timeout ? setTimeout(() => { ctrl.abort(); ontimeout(new Error('timeout')); }, details.timeout) : null;
        fetch(details.url, { method: details.method || 'GET', headers: details.headers, body: details.data, signal: ctrl.signal })
            .then(async (res) => { clearTimeout(timer); onload({ status: res.status, responseText: await res.text(), finalUrl: res.url }); })
            .catch((e) => { clearTimeout(timer); onerror(e); });
    };
    // SoundCloud's page data (who is signed in, the API client id). Without unsafeWindow it is read from the
    // page's own <script> that sets it, once it is there.
    let hydrationCopy = null;
    const pageHydration = () => {
        if (Array.isArray(W.__sc_hydration)) return W.__sc_hydration;
        if (hydrationCopy) return hydrationCopy;
        for (const script of document.querySelectorAll('script:not([src])')) {
            const text = script.textContent;
            const at = text.indexOf('__sc_hydration');
            if (at < 0) continue;
            const start = text.indexOf('[', at);
            const end = text.lastIndexOf(']');
            try { hydrationCopy = JSON.parse(text.slice(start, end + 1)); } catch (e) {}
            break;
        }
        return hydrationCopy;
    };

    /* ---------- Phone layout ----------
       On a phone (Safari's "Request Desktop Website" with the Userscripts app) the desktop layout's three panels
       do not fit, so the page is laid out like Spotify's app instead: full-width pages, a mini player above a
       Home / Search / Your Library / Lyrics tab bar, the library as its own screen, and the fullscreen lyrics as
       Now Playing (see setupPhone). localStorage 'sc-phone' = '1' / '0' forces it on / off. */
    const PHONE = (() => {
        let force = null;
        try { force = localStorage.getItem('sc-phone'); } catch (e) {}
        if (force === '1') return true;
        if (force === '0') return false;
        return navigator.maxTouchPoints > 1 && Math.min(screen.width, screen.height) < 600;
    })();
    if (PHONE) {
        document.documentElement.classList.add('sc-phone');
        // the desktop site would otherwise be drawn at desktop width and shrunk
        let meta = document.querySelector('meta[name="viewport"]');
        if (!meta) { meta = document.createElement('meta'); meta.name = 'viewport'; (document.head || document.documentElement).appendChild(meta); }
        meta.content = 'width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover';
        // Safari tints its own bars with this colour, so they blend into the page
        let tint = document.querySelector('meta[name="theme-color"]');
        if (!tint) { tint = document.createElement('meta'); tint.name = 'theme-color'; (document.head || document.documentElement).appendChild(tint); }
        tint.content = '#121212';
    }

    addStyle(`@import url('https://fonts.googleapis.com/css2?family=Inter:wght@500;600;700;800&display=swap');`);

    addStyle(`
        :root {
            --sc-accent: #e8344e; /* fallback; replaced by the playing song's colour (updateAccent) */
            --sc-title-1: #ff9cbb;
            --sc-title-2: #b9b5ff;
            --sc-title-3: #ffe0a3;
        }

        /* registering the variable as a colour lets it fade instead of snapping when the song changes */
        @property --sc-accent {
            syntax: '<color>';
            inherits: true;
            initial-value: #e8344e;
        }
        @property --sc-title-1 { syntax: '<color>'; inherits: true; initial-value: #ff9cbb; }
        @property --sc-title-2 { syntax: '<color>'; inherits: true; initial-value: #b9b5ff; }
        @property --sc-title-3 { syntax: '<color>'; inherits: true; initial-value: #ffe0a3; }

        html {
            transition: --sc-accent 1.4s ease, --sc-title-1 1.4s ease, --sc-title-2 1.4s ease, --sc-title-3 1.4s ease;
        }

        /* Global SF Pro Normal Override */
        *, body, button, input, textarea, a, span, div {
            font-family: SpotifyMixUI, CircularSp-Arab, CircularSp-Hebr, CircularSp-Cyrl, CircularSp-Grek, CircularSp-Deva, Inter, "Helvetica Neue", Helvetica, Arial, sans-serif !important;
            font-weight: 400 !important;
        }

        /* 1. Nuke clutter and glitchy tooltips */
        header[role="banner"].header,
        .banner.m-promotion,
        .l-product-banners,
        .announcements,
        .profileHeaderWrapper__stickyHeader,
        .dropbar,
        .l-sidebar-right,
        .userMain__header,
        .profileHeaderWrapper,
        .profileHeaderBackground,
        .backgroundGradient,
        .profileHeader__chooserWrapper,
        .headerImageEditChooser,
        .bannerLinksButton,
        .l-about-left,
        .listen__sidebar,
        .sidebarHeader,
        .heroPlayContext,
        .visualMain__wrapper,
        .playControls__bg,
        .playControls_bg,
        .playControls__bgWrapper,
        .playControls__panel,
        .playControlsPanel,
        .playControls__castControl,
        .sc-visuallyhidden {
            display: none !important;
            height: 0 !important;
            width: 0 !important;
            margin: 0 !important;
            padding: 0 !important;
            background: transparent !important;
            border: none !important;
            opacity: 0 !important;
            visibility: hidden !important;
        }

        /* Artist Pro upsells / insights (class names are best guesses, delete if something legit disappears) */
        [class*="artistPro" i],
        [class*="upsell" i],
        [class*="insights" i] {
            display: none !important;
        }

        /* 2. Transparent roots */
        html {
            background: #0b0b0b !important;
        }

        body, #app, .l-fluid-fixed, .l-content {
            background: transparent !important;
            color: #f1f1f1 !important;
        }

        /* Play / pause glyphs: SoundCloud leaves the svg in the top-left of its wrappers */
        .sc-button-play > div,
        .sc-button-play > div > div {
            display: flex !important;
            align-items: center !important;
            justify-content: center !important;
            width: 100% !important;
            height: 100% !important;
        }

        /* Page offset lives on #app (ONE place) so nested containers never stack margins */
        /* Three floating panels, like Spotify: library (left), main (#app), lyrics (right).
           #app is the scroll area for the page; see setupScrollArea() for why scroll events are forwarded. */
        body {
            --sc-left: 96px;
            --sc-right: 440px;
        }

        /* the top bar's height; the panels start 16px below it. The LiquidCloud app makes it slimmer (see 41) */
        html {
            --sc-bar-h: 64px;
        }

        body.sc-sidebar-is-expanded {
            --sc-left: 324px;
        }

        html, body {
            overflow: hidden !important;
            height: 100% !important;
        }

        #app {
            position: fixed !important;
            top: calc(var(--sc-bar-h) + 16px) !important;
            left: var(--sc-left) !important;
            right: var(--sc-right) !important;
            bottom: 12px !important;
            box-sizing: border-box !important;
            padding: 0 !important;
            overflow-x: hidden !important;
            overflow-y: auto !important;
            border-radius: 16px !important;
            scrollbar-width: thin;
            scrollbar-color: rgba(255, 255, 255, 0.25) transparent;
            transition: left 0.3s cubic-bezier(0.4, 0, 0.2, 1) !important;
            /* a fixed box is its own layer, so the player bar inside it can only be as high as #app itself:
               keep #app above the library (999) and lyrics (998) panels, below the top bar (9999) */
            z-index: 1000 !important;
        }

        /* SoundCloud's own menus and popovers are added to <body> on its overlay layer (900): keep them over #app */
        .g-z-index-overlay {
            z-index: 1002 !important;
        }

        /* 3. Sticky Edge-to-Edge Top Nav Bar */
        #lc-top-bar {
            position: fixed !important;
            top: 0 !important;
            left: 0 !important;
            width: 100vw !important;
            height: var(--sc-bar-h) !important;
            background: rgba(12, 12, 12, 0.85) !important;
            border-bottom: 1px solid rgba(255, 255, 255, 0.08) !important;
            backdrop-filter: blur(30px) !important;
            -webkit-backdrop-filter: blur(30px) !important;
            display: flex !important;
            align-items: center !important;
            justify-content: space-between !important;
            padding: 0 24px !important;
            z-index: 9999 !important;
            box-sizing: border-box !important;
            box-shadow: 0 4px 20px rgba(0,0,0,0.5) !important;
        }

        .sc-top-profile-btn, .sc-top-profile-btn:visited, .sc-top-profile-btn:active, .sc-top-profile-btn:hover {
            display: flex !important;
            align-items: center !important;
            gap: 8px !important;
            text-decoration: none !important;
            color: #ffffff !important;
            padding: 4px 8px !important;
            border-radius: 20px !important;
            transition: background 0.2s ease !important;
            border: none !important;
            outline: none !important;
        }

        .sc-top-profile-btn:hover {
            background: rgba(255, 255, 255, 0.1) !important;
        }

        .sc-top-profile-btn img {
            width: 28px !important;
            height: 28px !important;
            border-radius: 50% !important;
            object-fit: cover !important;
            background: rgba(255, 255, 255, 0.1) !important;
            border: none !important;
        }

        .sc-top-profile-name {
            font-size: 13px !important;
            font-weight: 500 !important;
            color: #ffffff !important;
            text-decoration: none !important;
            background: transparent !important;
        }

        .sc-top-search-wrap {
            display: flex;
            align-items: center;
            background: rgba(255, 255, 255, 0.08);
            border: 1px solid rgba(255, 255, 255, 0.1);
            border-radius: 50px;
            padding: 6px 14px;
            width: 360px;
            transition: background 0.2s ease, border-color 0.2s ease;
        }

        .sc-top-search-wrap:focus-within {
            background: rgba(255, 255, 255, 0.14);
            border-color: rgba(255, 255, 255, 0.3);
        }

        .sc-top-search-wrap input {
            background: transparent;
            border: none;
            outline: none;
            color: #fff;
            font-size: 13px;
            margin-left: 8px;
            width: 100%;
        }

        .sc-top-nav-right {
            display: flex;
            align-items: center;
            gap: 16px;
            margin-right: 8px;
        }

        .sc-top-nav-right a {
            color: #b3b3b3;
            text-decoration: none;
            font-size: 13px;
            transition: color 0.2s ease;
        }

        .sc-top-nav-right a:hover {
            color: #fff;
        }

        /* 4. Left Sidebar with Dynamic Expansion */
        #lc-left-bar {
            position: fixed !important;
            top: calc(var(--sc-bar-h) + 16px) !important;
            left: 12px !important;
            width: 72px;
            bottom: 12px !important;
            height: auto !important;
            background: rgba(18, 18, 18, 0.85);
            border: 1px solid rgba(255, 255, 255, 0.08);
            backdrop-filter: blur(30px);
            border-radius: 16px;
            display: flex;
            flex-direction: column;
            align-items: flex-start;
            padding: 8px 0;
            gap: 4px;
            z-index: 999;
            box-shadow: 0 10px 30px rgba(0,0,0,0.5);
            overflow-y: auto;
            overflow-x: hidden;
            scrollbar-width: none;
            transition: width 0.3s cubic-bezier(0.4, 0, 0.2, 1);
        }

        #lc-left-bar::-webkit-scrollbar {
            display: none;
        }

        #lc-left-bar.expanded {
            width: 300px;
        }

        .sc-sidebar-row {
            display: flex;
            align-items: center;
            width: calc(100% - 16px); /* 56px when collapsed; grows with the panel, no margin change to animate */
            height: 56px;
            margin: 0 8px;
            border-radius: 12px;
            cursor: pointer;
            transition: background 0.2s ease;
            text-decoration: none;
            color: #b3b3b3;
            flex-shrink: 0;
            box-sizing: border-box;
            overflow: hidden;
        }

        #lc-left-bar.expanded .sc-sidebar-row {
            width: calc(100% - 16px);
            margin: 0 8px;
        }

        .sc-sidebar-row:hover {
            background: rgba(255, 255, 255, 0.08);
            color: #ffffff;
        }

        .sc-sidebar-icon-box {
            width: 56px;
            height: 56px;
            display: flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
        }

        .sc-sidebar-text-wrap {
            display: flex;
            flex-direction: column;
            overflow: hidden;
            opacity: 0;
            transition: opacity 0.2s ease;
            white-space: nowrap;
            pointer-events: none;
            padding-right: 8px;
        }

        #lc-left-bar.expanded .sc-sidebar-text-wrap {
            opacity: 1;
            pointer-events: auto;
        }

        .sc-sidebar-title {
            font-size: 13px;
            color: #ffffff;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .sc-sidebar-item-sub {
            font-size: 11px;
            color: #888;
        }

        .sc-sidebar-divider {
            width: 48px;
            height: 1px;
            background: rgba(255, 255, 255, 0.08);
            margin: 4px auto;
            flex-shrink: 0;
            transition: width 0.3s cubic-bezier(0.4, 0, 0.2, 1);
        }

        #lc-left-bar.expanded .sc-sidebar-divider {
            width: calc(100% - 32px);
            margin: 4px 16px;
        }

        .sc-sidebar-liked-box {
            width: 44px;
            height: 44px;
            border-radius: 10px;
            background: linear-gradient(135deg, #450af5, #c4efd9);
            display: flex;
            align-items: center;
            justify-content: center;
            color: #ffffff;
            flex-shrink: 0;
        }

        .sc-sidebar-thumb {
            width: 44px;
            height: 44px;
            border-radius: 10px;
            object-fit: cover;
            flex-shrink: 0;
            background: rgba(255, 255, 255, 0.05);
        }

        .sc-sidebar-thumb.circle {
            border-radius: 50%;
        }

        #sc-sidebar-dynamic-container {
            display: flex;
            flex-direction: column;
            width: 100%;
        }

        /* 5. Main Glass Panel Container
           (The playbar wrapper also carries .l-container, so it is excluded.) */
        .l-container:not(.playControls__wrapper) {
            width: 100% !important;
            max-width: none !important;
            margin: 0 !important;
            padding: 24px 24px 130px 24px !important; /* bottom room so the floating player never covers content */
            min-height: 100% !important;
            box-sizing: border-box !important;
            float: none !important;
            display: block !important;
            background: rgba(18, 18, 18, 0.75) !important;
            border-radius: 16px !important;
            border: 1px solid rgba(255, 255, 255, 0.08) !important;
            backdrop-filter: blur(30px);
            box-shadow: 0 10px 30px rgba(0,0,0,0.5);
        }

        /* Inner wrappers: no extra margins / boxes, so nothing stacks or squeezes */
        .l-fluid-fixed .l-main, .l-main-column, .g-box-full, .listen__content, .l-about-row, .l-about-main,
        .l-container:not(.playControls__wrapper) .l-container:not(.playControls__wrapper) {
            width: 100% !important;
            max-width: none !important;
            margin: 0 !important;
            padding-left: 0 !important;
            padding-right: 0 !important;
            box-sizing: border-box !important;
            float: none !important;
        }

        .l-container:not(.playControls__wrapper) .l-container:not(.playControls__wrapper) {
            background: transparent !important;
            border: none !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            padding-top: 0 !important;
            padding-bottom: 0 !important;
        }

        /* Profile header: no banner, no label boxes behind the name (class names are best guesses) */
        .profileHeader,
        .profileHeaderInfo,
        .profileHeaderInfo__userName,
        .profileHeaderInfo__userName *,
        .profileHeaderInfo__additional {
            background: transparent !important;
            background-color: transparent !important;
            box-shadow: none !important;
        }

        .profileHeader {
            height: auto !important;
            min-height: 0 !important;
        }

        /* 6. Spotify-style hero on playlist / track pages
              Real structure: .l-listen-hero > .fullHero > .fullHero__foreground
                .fullHero__foreground = [ __artwork , __title (.soundTitle) , __info , __tracksSummary , __playerArea ]
              SoundCloud positions all of those absolutely, so the hero collapsed to 0x0 once the banner was hidden.
              .fullHero__foreground becomes the grid; the title wrappers are flattened with display:contents.
              Grid: [art] | label / TITLE / artist . tracks . date     then a row with the play button      */
        .l-listen-hero {
            display: block !important;
            width: 100% !important;
            height: auto !important;
            min-height: 0 !important;
            margin: 0 !important;
            padding: 0 !important;
            background: transparent !important;
        }

        .fullHero {
            --sc-hero-art: 232px;
            display: block !important;
            position: relative !important;
            width: 100% !important;
            height: auto !important;
            min-height: 0 !important;
            margin: 0 !important;
            padding: 0 !important;
            overflow: visible !important;
            background: transparent !important;
            border: none !important;
            box-shadow: none !important;
        }

        .fullHero__foreground {
            position: static !important;
            display: grid !important;
            grid-template-columns: var(--sc-hero-art) 24px auto auto auto 1fr !important;
            grid-template-rows: 1fr auto auto 80px !important;
            align-items: center !important;
            width: 100% !important;
            height: auto !important;
            margin: 0 !important;
            padding: 8px 0 0 0 !important;
            box-sizing: border-box !important;
            background: transparent !important;
        }

        .fullHero__title,
        .fullHero .soundTitle,
        .fullHero .soundTitle__titleContainer,
        .fullHero .soundTitle__usernameTitleContainer,
        .fullHero .soundTitle__titleHeroContainer,
        .fullHero .soundTitle__usernameHeroContainer,
        .fullHero .soundTitle__additionalContainer {
            display: contents !important;
        }

        .fullHero__foreground::before {
            content: 'Track';
            grid-column: 3 / -1;
            grid-row: 1;
            align-self: end;
            font-size: 13px;
            font-weight: 600 !important;
            color: #ffffff;
        }

        .fullHero__foreground:has(.playlistTrackCount)::before {
            content: 'Playlist';
        }

        .fullHero__artwork {
            grid-column: 1;
            grid-row: 1 / 4;
            position: static !important;
            width: var(--sc-hero-art) !important;
            height: var(--sc-hero-art) !important;
            margin: 0 !important;
            border-radius: 8px !important;
            overflow: hidden !important;
            box-shadow: 0 8px 24px rgba(0,0,0,0.5) !important;
        }

        .fullHero__artwork .listenArtworkWrapper,
        .fullHero__artwork .listenArtworkWrapper__artwork,
        .fullHero__artwork .image,
        .fullHero__artwork span.sc-artwork {
            display: block !important;
            width: 100% !important;
            height: 100% !important;
            border-radius: 8px !important;
        }

        .fullHero .soundTitle__title {
            grid-column: 3 / -1;
            grid-row: 2;
            display: block !important;
            margin: 4px 0 10px 0 !important;
            padding: 0 !important;
            background: transparent !important;
            min-width: 0 !important;
        }

        .fullHero .soundTitle__title,
        .fullHero .soundTitle__title span {
            font-size: clamp(40px, 4.6vw, 72px) !important;
            font-weight: 800 !important;
            line-height: 1.05 !important;
            letter-spacing: -0.04em !important;
            color: #ffffff !important;
            background: transparent !important;
            overflow-wrap: anywhere !important;
        }

        /* SoundCloud paints a solid "label" bar behind hero text with pseudo-elements */
        .fullHero .soundTitle__title::before,
        .fullHero .soundTitle__title::after,
        .fullHero .soundTitle__username::before,
        .fullHero .soundTitle__username::after {
            display: none !important;
        }

        .fullHero .soundTitle__username {
            grid-column: 3;
            grid-row: 3;
            margin: 0 !important;
            padding: 0 !important;
            white-space: nowrap !important;
            background: transparent !important;
        }

        .fullHero .soundTitle__username,
        .fullHero .soundTitle__username * {
            font-size: 13px !important;
            font-weight: 600 !important;
            line-height: 1.4 !important;
            color: var(--sc-accent) !important;
            text-decoration: none !important;
            background: transparent !important;
        }

        .fullHero .soundTitle__username a:hover * {
            text-decoration: underline !important;
        }

        .fullHero__tracksSummary {
            grid-column: 4;
            grid-row: 3;
            position: static !important;
            display: block !important;
            width: auto !important;
            height: auto !important;
            margin: 0 !important;
            padding: 0 !important;
            background: transparent !important;
        }

        .fullHero__tracksSummary .genericTrackCount {
            display: flex !important;
            align-items: baseline !important;
            gap: 4px !important;
            position: static !important;
            width: auto !important;
            height: auto !important;
            margin: 0 !important;
            padding: 0 !important;
            background: transparent !important;
            border: none !important;
            border-radius: 0 !important;
        }

        .fullHero__tracksSummary .genericTrackCount::before {
            content: '\\2022';
            margin: 0 4px 0 8px;
            color: #b3b3b3;
        }

        .fullHero__tracksSummary .genericTrackCount > div {
            font-size: 13px !important;
            line-height: 1.4 !important;
            color: #b3b3b3 !important;
            margin: 0 !important;
            padding: 0 !important;
            text-transform: lowercase !important;
        }

        .fullHero__tracksSummary .genericTrackCount > div:empty {
            display: none !important;
        }

        .fullHero__tracksSummary .genericTrackCount__duration::before {
            content: '\\2022';
            margin: 0 6px 0 4px;
        }

        .fullHero__info {
            grid-column: 5;
            grid-row: 3;
            position: static !important;
            display: block !important;
            width: auto !important;
            height: auto !important;
            margin: 0 !important;
            padding: 0 !important;
            background: transparent !important;
            white-space: nowrap !important;
        }

        .fullHero__info > * {
            display: inline !important;
            margin: 0 !important;
            padding: 0 !important;
            background: transparent !important;
        }

        .fullHero__info,
        .fullHero__info time,
        .fullHero__info span,
        .fullHero__info a {
            font-size: 13px !important;
            line-height: 1.4 !important;
            color: #b3b3b3 !important;
        }

        .fullHero__info .sc-tag {
            vertical-align: baseline !important;
            border: none !important;
            border-radius: 0 !important;
        }

        .fullHero__info .sc-tag span {
            display: inline !important;
            overflow: visible !important;
        }

        .fullHero__info .sc-tag::before {
            content: '\\2022' !important;
            display: inline !important;
            position: static !important;
            width: auto !important;
            height: auto !important;
            margin: 0 8px !important;
            background: none !important;
            color: #b3b3b3 !important;
        }

        .fullHero__info::before {
            content: '\\2022';
            margin: 0 8px;
            color: #b3b3b3;
        }

        .fullHero__playerArea {
            display: none !important;
        }

        /* round accent play button, on its own row under the artwork */
        .fullHero .soundTitle__playButton {
            grid-column: 1;
            grid-row: 4;
            align-self: end;
            justify-self: start;
            position: static !important;
            float: none !important;
            width: 56px !important;
            height: 56px !important;
            margin: 0 !important;
            padding: 0 !important;
        }

        .fullHero .soundTitle__playButton .sc-button-play {
            width: 56px !important;
            height: 56px !important;
            min-width: 56px !important;
            padding: 0 !important;
            margin: 0 !important;
            border: none !important;
            border-radius: 50% !important;
            background: var(--sc-accent) !important;
            color: #ffffff !important;
            display: block !important;
            transition: transform 0.1s ease !important;
        }

        .fullHero .soundTitle__playButton .sc-button-play:hover {
            transform: scale(1.06);
        }

        .fullHero .soundTitle__playButton svg {
            width: 26px !important;
            height: 26px !important;
        }

        /* like / repost / share ... sit on the same line as the hero play button */
        .l-listen-wrapper,
        .l-about-top,
        .listenEngagement {
            margin-top: 0 !important;
            padding-top: 0 !important;
            border: none !important;
            background: transparent !important;
        }

        /* track pages put the comment box first; the action row has to stay directly under the hero */
        .listenEngagement {
            display: flex !important;
            flex-direction: column !important;
        }

        .listenEngagement::before,
        .listenEngagement::after {
            display: none !important;
        }

        .listenEngagement__footer {
            order: -1 !important;
            display: flex !important;
            align-items: center !important;
            justify-content: space-between !important;
            height: 56px !important;
            margin: -56px 0 24px 72px !important;
            padding: 0 !important;
            border: none !important;
            position: relative !important;
        }

        .listenEngagement__footer .soundStats {
            display: flex !important;
            align-items: center !important;
            gap: 14px !important;
            margin: 0 !important;
            padding: 0 !important;
            float: none !important;
        }

        .listenEngagement__footer .soundActions .sc-button-group {
            display: flex !important;
            align-items: center !important;
            gap: 4px !important;
        }

        .listenEngagement__footer .soundActions .sc-button {
            width: 40px !important;
            height: 40px !important;
            min-width: 40px !important;
            padding: 0 !important;
            margin: 0 !important;
            border-radius: 50% !important;
            background: transparent !important;
            border: none !important;
            box-shadow: none !important;
            color: #b3b3b3 !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
            transition: color 0.2s ease, background 0.2s ease !important;
        }

        .listenEngagement__footer .soundActions .sc-button:hover {
            color: #ffffff !important;
            background: rgba(255, 255, 255, 0.08) !important;
        }

        .listenEngagement__footer .soundActions .sc-button.sc-button-selected {
            color: var(--sc-accent) !important;
        }

        .listenEngagement__footer .soundActions .sc-button svg {
            width: 20px !important;
            height: 20px !important;
        }

        .listenEngagement__footer .soundActions .sc-button-label,
        body:not(.sc-tiles) .soundList__item .soundActions .sc-button-label {
            display: none !important;
        }

        .listenEngagement__footer .soundStats * {
            font-size: 12px !important;
            color: #b3b3b3 !important;
        }

        .trackList, .systemPlaylistTrackList, .soundList {
            width: 100% !important;
            max-width: 100% !important;
            margin: 0 !important;
            padding: 0 !important;
        }

        /* 7. Spotify-Style Floating Pill Player
              Row 1: shuffle | prev | play | next | repeat | [art + title/artist] | volume
              Row 2: 0:00 ========o======== 2:57                                           */
        div.playControls,
        div.playControls.g-z-index-control-bar {
            background: transparent !important;
            background-color: transparent !important;
            border: none !important;
            box-shadow: none !important;
            position: fixed !important;
            bottom: 20px !important;
            left: 0 !important;
            width: 100vw !important;
            height: 84px !important;
            z-index: 999999 !important;
            pointer-events: none !important;
        }

        section.playControls__inner {
            pointer-events: auto !important;
            position: absolute !important;
            top: 0 !important;
            left: 50% !important;
            transform: translateX(-50%) !important;
            width: 92% !important;
            max-width: 820px !important;
            height: 84px !important;
            background: rgba(18, 18, 18, 0.92) !important;
            backdrop-filter: blur(30px) !important;
            -webkit-backdrop-filter: blur(30px) !important;
            border: 1px solid rgba(255, 255, 255, 0.08) !important;
            border-radius: 42px !important;
            box-shadow: 0 16px 40px rgba(0,0,0,0.7) !important;
            padding: 0 32px !important;
            box-sizing: border-box !important;
            margin: 0 !important;
            display: flex !important;
            align-items: center !important;
        }

        /* This element is ALSO .l-container, so neutralise every inherited box style */
        .playControls__wrapper {
            background: transparent !important;
            border: none !important;
            border-radius: 0 !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            max-width: none !important;
            width: 100% !important;
            height: 100% !important;
            padding: 0 !important;
            margin: 0 !important;
            display: flex !important;
            align-items: center !important;
        }

        .playControls__elements {
            display: grid !important;
            grid-template-columns: auto auto auto auto auto auto minmax(0, 1fr) auto auto auto !important;
            grid-template-rows: 48px 16px !important;
            align-content: center !important;
            align-items: center !important;
            column-gap: 8px !important;
            row-gap: 2px !important;
            position: relative !important;
            width: 100% !important;
            height: auto !important;
            margin: 0 !important;
            padding: 0 !important;
            background: transparent !important;
        }

        /* SoundCloud's spacing utility classes (sc-mr-2x, sc-ml-3x...) must not push the grid around */
        .playControls__elements > * {
            margin: 0 !important;
            min-width: 0;
        }

        /* The badge wrappers are flattened so artwork / title / like / queue are grid items themselves */
        .playControls__soundBadge,
        .playbackSoundBadge,
        .playbackSoundBadge__actions {
            display: contents !important;
        }

        .playControls__shuffle { grid-column: 1; grid-row: 1; }
        .playControls__prev    { grid-column: 2; grid-row: 1; }
        .playControls__play    { grid-column: 3; grid-row: 1; }
        .playControls__next    { grid-column: 4; grid-row: 1; }
        .playControls__repeat  { grid-column: 5; grid-row: 1; margin-right: 6px !important; }
        .playbackSoundBadge__avatar                { grid-column: 6; grid-row: 1; }
        .playbackSoundBadge__titleContextContainer { grid-column: 7; grid-row: 1; }
        .playbackSoundBadge__like                  { grid-column: 8; grid-row: 1; }
        .playbackSoundBadge__showQueue             { grid-column: 9; grid-row: 1; }
        .playControls__volume  { grid-column: 10; grid-row: 1; display: flex !important; align-items: center !important; position: relative !important; }
        .playControls__timeline { grid-column: 1 / -1; grid-row: 2; }

        /* Rounded box behind artwork + title + like (Spotify's now-playing chip) */
        .playControls__elements::before {
            content: '';
            grid-column: 6 / 9;
            grid-row: 1;
            align-self: stretch;
            background: rgba(255, 255, 255, 0.06);
            border-radius: 10px;
            pointer-events: none;
        }

        .playControls__elements:not(:has(.playbackSoundBadge__avatar))::before {
            display: none;
        }

        /* Icon buttons */
        .playControls .sc-button-icon {
            width: 32px !important;
            height: 32px !important;
            min-width: 32px !important;
            padding: 0 !important;
            margin: 0 !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
        }

        .playControls .sc-button-icon svg {
            width: 16px !important;
            height: 16px !important;
        }

        .playControls button, .playControls a[role="button"], .playControls .sc-button {
            background: transparent !important;
            border: none !important;
            box-shadow: none !important;
            color: #b3b3b3 !important;
            cursor: pointer !important;
            transition: color 0.2s ease, transform 0.1s ease !important;
        }

        .playControls button:hover, .playControls a[role="button"]:hover, .playControls .sc-button:hover {
            color: #ffffff !important;
        }

        /* Play button: needs higher specificity than ".playControls button" or it goes transparent */
        .playControls .playControls__play.playControl {
            background: #ffffff !important;
            color: #000000 !important;
            border-radius: 50% !important;
            width: 36px !important;
            height: 36px !important;
            min-width: 36px !important;
            padding: 0 !important;
            display: flex !important;
            align-items: center !important;
            justify-content: center !important;
        }

        .playControls .playControls__play.playControl:hover {
            background: #ffffff !important;
            color: #000000 !important;
            transform: scale(1.06);
        }

        .playControls .playControls__play.playControl svg {
            width: 20px !important;
            height: 20px !important;
        }

        .playControls .playControls__play .sc-button-label {
            display: none !important;
        }

        /* Active shuffle / repeat in accent colour (class names are best guesses) */
        .playControls__shuffle .sc-button-selected,
        .playControls__shuffle .m-shuffling,
        .playControls__repeat .sc-button-selected,
        .playControls__repeat .m-one,
        .playControls__repeat .m-all {
            color: var(--sc-accent) !important;
        }

        /* Now playing chip */
        .playbackSoundBadge__avatar {
            position: relative !important;
            width: 40px !important;
            height: 40px !important;
            border-radius: 6px !important;
            overflow: hidden !important;
            margin: 0 0 0 4px !important;
        }

        .playbackSoundBadge__avatar .image,
        .playbackSoundBadge__avatar span.sc-artwork {
            width: 40px !important;
            height: 40px !important;
            border-radius: 6px !important;
        }

        /* Title on top, artist below (SoundCloud's DOM has artist first, so reverse).
           SoundCloud gives this container width:0, which is why the text used to vanish. */
        .playbackSoundBadge__titleContextContainer {
            position: relative !important;
            display: flex !important;
            flex-direction: column-reverse !important;
            justify-content: center !important;
            align-items: center !important;
            width: auto !important;
            min-width: 0 !important;
            max-width: none !important;
            margin: 0 !important;
            padding: 0 4px !important;
            text-align: center !important;
            overflow: hidden !important;
        }

        .playbackSoundBadge__title {
            display: block !important;
            width: 100% !important;
            max-width: 100% !important;
            min-width: 0 !important;
        }

        .playbackSoundBadge__titleLink {
            display: block !important;
            width: 100% !important;
            font-size: 13px !important;
            line-height: 1.3 !important;
            color: #ffffff !important;
            font-weight: 500 !important;
            text-decoration: none !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
        }

        .playbackSoundBadge__titleLink span {
            font-weight: 500 !important;
        }

        .playbackSoundBadge__lightLink {
            display: block !important;
            width: 100% !important;
            max-width: 100% !important;
            font-size: 11px !important;
            line-height: 1.3 !important;
            color: #b3b3b3 !important;
            text-decoration: none !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
        }

        .playbackSoundBadge__titleLink:hover,
        .playbackSoundBadge__lightLink:hover {
            text-decoration: underline !important;
        }

        /* Follow is dropped. Needs .playControls in front to beat ".playControls .sc-button-icon",
           which is why this button used to stay visible. */
        .playControls .playbackSoundBadge__follow,
        .playControls .playbackSoundBadge__queueCircle {
            display: none !important;
        }

        .playControls .playbackSoundBadge__like {
            position: relative !important;
            margin: 0 4px 0 0 !important;
        }

        .playControls .playbackSoundBadge__like.sc-button-selected,
        .playControls .playbackSoundBadge__showQueue.m-active {
            color: var(--sc-accent) !important;
        }

        /* Timeline (row 2, full width of the pill) */
        .playbackTimeline {
            width: 100% !important;
            height: 16px !important;
            display: flex !important;
            align-items: center !important;
            gap: 10px !important;
            font-size: 11px !important;
            color: #b3b3b3 !important;
        }

        .playbackTimeline__timePassed,
        .playbackTimeline__duration {
            flex: 0 0 auto !important;
            width: auto !important;
            min-width: 32px !important;
            height: 16px !important;
            margin: 0 !important;
            padding: 0 !important;
            text-align: center !important;
        }

        .playbackTimeline__timePassed,
        .playbackTimeline__timePassed span,
        .playbackTimeline__duration,
        .playbackTimeline__duration span {
            font-size: 11px !important;
            line-height: 16px !important;
            color: #b3b3b3 !important;
        }

        /* SoundCloud pads this wrapper to 28px tall, which turned the fill into a thick block */
        .playbackTimeline__progressWrapper {
            flex: 1 1 auto !important;
            width: auto !important;
            min-width: 60px !important;
            height: 4px !important;
            margin: 0 !important;
            padding: 0 !important;
            box-sizing: border-box !important;
            border-radius: 2px !important;
            position: relative !important;
            cursor: pointer !important;
            background: transparent !important;
        }

        /* Bigger invisible hit area so the 4px bar is easy to grab */
        .playbackTimeline__progressWrapper::before {
            content: '';
            position: absolute;
            left: 0;
            right: 0;
            top: -8px;
            bottom: -8px;
        }

        .playbackTimeline__progressBackground {
            display: block !important;
            position: absolute !important;
            left: 0 !important;
            top: 0 !important;
            width: 100% !important;
            height: 4px !important;
            margin: 0 !important;
            background: rgba(255, 255, 255, 0.15) !important;
            border-radius: 2px !important;
        }

        .playbackTimeline__progressBar {
            position: absolute !important;
            left: 0 !important;
            top: 0 !important;
            height: 4px !important;
            margin: 0 !important;
            background: var(--sc-accent) !important;
            border-radius: 2px !important;
        }

        .playbackTimeline__progressHandle {
            width: 12px !important;
            height: 12px !important;
            margin: 0 !important;
            border: none !important;
            background: #ffffff !important;
            background-image: none !important;
            border-radius: 50% !important;
            position: absolute !important;
            top: 50% !important;
            transform: translate(-50%, -50%) !important;
            box-shadow: 0 2px 6px rgba(0,0,0,0.5) !important;
            opacity: 0 !important;
            transition: opacity 0.15s ease;
        }

        .playbackTimeline__progressWrapper:hover .playbackTimeline__progressHandle,
        .playbackTimeline.is-dragging .playbackTimeline__progressHandle {
            opacity: 1 !important;
        }

        /* Queue ("Next up"): floating glass panel above the pill, toggled by the queue button */
        .playControls .playControls__queue {
            position: absolute !important;
            left: 50% !important;
            right: auto !important;
            bottom: 96px !important;
            width: min(420px, 92vw) !important;
            height: min(520px, calc(100vh - 220px)) !important;
            margin: 0 0 0 calc(min(410px, 46vw) - min(420px, 92vw)) !important;
            padding: 0 !important;
            opacity: 0 !important;
            visibility: hidden !important;
            pointer-events: none !important;
            transform: translateY(8px) !important;
            transition: opacity 0.2s ease, transform 0.2s ease, visibility 0.2s !important;
        }

        .playControls.m-queueVisible .playControls__queue {
            opacity: 1 !important;
            visibility: visible !important;
            pointer-events: auto !important;
            transform: none !important;
        }

        .playControls .queue {
            width: 100% !important;
            height: 100% !important;
            margin: 0 !important;
            background: rgba(18, 18, 18, 0.96) !important;
            backdrop-filter: blur(30px) !important;
            -webkit-backdrop-filter: blur(30px) !important;
            border: 1px solid rgba(255, 255, 255, 0.08) !important;
            border-radius: 16px !important;
            box-shadow: 0 16px 40px rgba(0,0,0,0.7) !important;
            overflow: hidden !important;
            transform: none !important;
            opacity: 1 !important;
        }

        .playControls .queue__panel {
            background: transparent !important;
            border: none !important;
        }

        .playControls .queue__title {
            font-size: 16px !important;
            font-weight: 700 !important;
            color: #ffffff !important;
        }

        .playControls .queueItemView {
            background: transparent !important;
            border: none !important;
        }

        .playControls .queueItemView:hover {
            background: rgba(255, 255, 255, 0.06) !important;
        }

        .playControls.m-queueVisible .playbackSoundBadge__showQueue {
            color: var(--sc-accent) !important;
        }

        /* SoundCloud's own dialogs (Add to playlist, Share...) */
        .modal__modal {
            border-radius: 16px !important;
            overflow: hidden !important;
            border: 1px solid rgba(255, 255, 255, 0.08) !important;
            box-shadow: 0 16px 40px rgba(0,0,0,0.7) !important;
        }

        /* Volume popup */
        .volume__sliderWrapper {
            background: rgba(18, 18, 18, 0.95) !important;
            border: 1px solid rgba(255, 255, 255, 0.08) !important;
            border-radius: 8px !important;
        }

        /* 6b. Spotify-style sound cards in lists (profile Recent / Tracks / etc.)
               Applies to profile lists (.soundList__item) and search results (.searchList__item).
               Real structure: li.soundList__item > .userStreamItem > .sound > .sound__body
                 .sound__body = [ .sound__artwork , .sound__content ]
               .sound__body becomes the grid; every wrapper below it is flattened with display:contents.
               Grid: [art] | label / TITLE / artist . date . tag . stats / (space) / [play] [actions]   */
        body:not(.sc-tiles) .soundList__item {
            --sc-card-art: 190px;
            margin-bottom: 36px !important;
            border: none !important;
        }

        body:not(.sc-tiles) .soundList__item .userStreamItem,
        body:not(.sc-tiles) .soundList__item .sound {
            background: transparent !important;
            border: none !important;
            padding: 0 !important;
            margin: 0 !important;
            box-shadow: none !important;
        }

        body:not(.sc-tiles) .soundList__item .sound__body {
            display: grid !important;
            grid-template-columns: var(--sc-card-art) 24px auto auto auto 1fr !important;
            grid-template-rows: auto auto auto 1fr auto auto !important;
            align-items: center !important;
            min-height: var(--sc-card-art) !important;
            margin: 0 !important;
            padding: 0 !important;
            background: transparent !important;
            border: none !important;
        }

        /* flatten the wrappers so their children become grid items of .sound__body */
        body:not(.sc-tiles) .soundList__item .sound__content,
        body:not(.sc-tiles) .soundList__item .visualSound__wrapper,
        body:not(.sc-tiles) .soundList__item .sound__header,
        body:not(.sc-tiles) .soundList__item .sound__footer,
        body:not(.sc-tiles) .soundList__item .sound__soundActions,
        body:not(.sc-tiles) .soundList__item .sound__footerRight,
        body:not(.sc-tiles) .soundList__item .soundTitle,
        body:not(.sc-tiles) .soundList__item .soundTitle__titleContainer,
        body:not(.sc-tiles) .soundList__item .soundTitle__usernameTitleContainer,
        body:not(.sc-tiles) .soundList__item .soundTitle__secondary,
        body:not(.sc-tiles) .soundList__item .soundTitle__additionalContainer {
            display: contents !important;
        }

        /* small type label above the title (Spotify's "EP" / "Album") */
        body:not(.sc-tiles) .soundList__item .sound__body::before {
            content: 'Track';
            grid-column: 3 / -1;
            grid-row: 1;
            align-self: end;
            font-size: 12px;
            font-weight: 700 !important;
            color: #ffffff;
        }

        body:not(.sc-tiles) .soundList__item .sound.playlist .sound__body::before {
            content: 'Playlist';
        }

        /* artwork */
        body:not(.sc-tiles) .soundList__item .sound__artwork {
            grid-column: 1;
            grid-row: 1 / 6;
            align-self: start;
            width: var(--sc-card-art) !important;
            height: var(--sc-card-art) !important;
            margin: 0 !important;
            float: none !important;
            border-radius: 8px !important;
            overflow: hidden !important;
            box-shadow: 0 8px 24px rgba(0,0,0,0.5) !important;
        }

        body:not(.sc-tiles) .soundList__item .sound__coverArt,
        body:not(.sc-tiles) .soundList__item .sound__coverArt .image,
        body:not(.sc-tiles) .soundList__item .sound__coverArt span.sc-artwork {
            display: block !important;
            width: 100% !important;
            height: 100% !important;
            border-radius: 8px !important;
        }

        /* big title */
        body:not(.sc-tiles) .soundList__item .soundTitle__title,
        body:not(.sc-tiles) .soundList__item .soundTitle__title span {
            font-size: 44px !important;
            font-weight: 800 !important;
            line-height: 1.1 !important;
            color: #ffffff !important;
            letter-spacing: -0.02em !important;
            overflow-wrap: anywhere !important;
        }

        body:not(.sc-tiles) .soundList__item .soundTitle__title {
            grid-column: 3 / -1;
            grid-row: 2;
            display: block !important;
            margin: 6px 0 12px 0 !important;
            padding: 0 !important;
        }

        /* meta row: artist (accent) . date . tag . stats */
        body:not(.sc-tiles) .soundList__item .soundTitle__username,
        body:not(.sc-tiles) .soundList__item .soundTitle__username * {
            font-size: 13px !important;
            font-weight: 600 !important;
            color: var(--sc-accent) !important;
            text-decoration: none !important;
            background: transparent !important;
        }

        body:not(.sc-tiles) .soundList__item .soundTitle__username {
            grid-column: 3;
            grid-row: 3;
            margin: 0 !important;
            padding: 0 !important;
            white-space: nowrap !important;
        }

        body:not(.sc-tiles) .soundList__item .soundTitle__username:hover * {
            text-decoration: underline !important;
        }

        body:not(.sc-tiles) .soundList__item .soundTitle__uploadTime {
            grid-column: 4;
            grid-row: 3;
            margin: 0 !important;
            padding: 0 !important;
            white-space: nowrap !important;
        }

        body:not(.sc-tiles) .soundList__item .soundTitle__uploadTime time,
        body:not(.sc-tiles) .soundList__item .soundTitle__uploadTime span {
            font-size: 13px !important;
            color: #b3b3b3 !important;
        }

        body:not(.sc-tiles) .soundList__item .soundTitle__uploadTime::before {
            content: '\\2022';
            margin: 0 8px;
            color: #b3b3b3;
        }

        body:not(.sc-tiles) .soundList__item .soundTitle__tagContainer {
            grid-column: 5;
            grid-row: 3;
            margin: 0 0 0 12px !important;
            padding: 0 !important;
        }

        body:not(.sc-tiles) .soundList__item .sound__soundStats {
            grid-column: 6;
            grid-row: 3;
            justify-self: start;
            display: flex !important;
            align-items: center !important;
            margin: 0 0 0 12px !important;
            color: #b3b3b3 !important;
        }

        body:not(.sc-tiles) .soundList__item .sound__soundStats::before {
            content: '\\2022';
            margin-right: 10px;
            color: #b3b3b3;
        }

        body:not(.sc-tiles) .soundList__item .soundStats {
            display: flex !important;
            align-items: center !important;
            gap: 14px !important;
            margin: 0 !important;
            padding: 0 !important;
            list-style: none !important;
        }

        body:not(.sc-tiles) .soundList__item .soundStats * {
            font-size: 12px !important;
            color: #b3b3b3 !important;
        }

        /* playlist cards: the preview track list gets its own full-width row under the header */
        body:not(.sc-tiles) .soundList__item .sound__trackList {
            grid-column: 1 / -1;
            grid-row: 6;
            margin: 20px 0 0 0 !important;
            min-width: 0;
        }

        body:not(.sc-tiles) .soundList__item .compactTrackList,
        body:not(.sc-tiles) .soundList__item .compactTrackList__listWrapper,
        body:not(.sc-tiles) .soundList__item .compactTrackList__listContainer {
            width: 100% !important;
            max-width: none !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
            background: transparent !important;
        }

        body:not(.sc-tiles) .soundList__item .compactTrackList ul {
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
        }

        body:not(.sc-tiles) .soundList__item .compactTrackList__moreLink {
            display: block !important;
            padding: 14px 12px 0 !important;
            border: none !important;
            font-size: 13px !important;
            color: #b3b3b3 !important;
            text-align: left !important;
        }

        body:not(.sc-tiles) .soundList__item .compactTrackList__moreLink:hover {
            color: #ffffff !important;
        }

        /* no trailing bullet when a card has no stats (playlists) */
        body:not(.sc-tiles) .soundList__item .sound__soundStats:not(:has(li))::before {
            display: none;
        }

        /* things a Spotify header doesn't have */
        body:not(.sc-tiles) .soundList__item .releaseDateCompact,
        body:not(.sc-tiles) .soundList__item .sound__waveform,
        body:not(.sc-tiles) .soundList__item .commentForm,
        body:not(.sc-tiles) .soundList__item .amplifyTrackButton,
        body:not(.sc-tiles) .soundList__item .sc-button-upload,
        body:not(.sc-tiles) .soundList__item .purchaseLink__container {
            display: none !important;
        }

        /* round accent play button */
        body:not(.sc-tiles) .soundList__item .soundTitle__playButton {
            grid-column: 3;
            grid-row: 5;
            align-self: center;
            position: static !important;
            float: none !important;
            width: auto !important;
            height: auto !important;
            margin: 0 !important;
            padding: 0 !important;
        }

        body:not(.sc-tiles) .soundList__item .soundTitle__playButton .sc-button-play,
        body:not(.sc-tiles) .soundList__item .soundTitle__playButton a {
            width: 52px !important;
            height: 52px !important;
            min-width: 52px !important;
            padding: 0 !important;
            margin: 0 !important;
            border-radius: 50% !important;
            background: var(--sc-accent) !important;
            color: #ffffff !important;
            display: flex !important;
            align-items: center !important;
            justify-content: center !important;
            transition: transform 0.1s ease !important;
        }

        body:not(.sc-tiles) .soundList__item .soundTitle__playButton .sc-button-play:hover,
        body:not(.sc-tiles) .soundList__item .soundTitle__playButton a:hover {
            transform: scale(1.06);
            background: var(--sc-accent) !important;
            color: #ffffff !important;
        }

        body:not(.sc-tiles) .soundList__item .soundTitle__playButton svg {
            width: 24px !important;
            height: 24px !important;
        }

        /* ghost circular action buttons */
        body:not(.sc-tiles) .soundList__item .soundActions {
            grid-column: 4 / -1;
            grid-row: 5;
            align-self: center;
            margin: 0 0 0 12px !important;
            padding: 0 !important;
        }

        body:not(.sc-tiles) .soundList__item .soundActions .sc-button-group {
            display: flex !important;
            align-items: center !important;
            gap: 4px !important;
        }

        body:not(.sc-tiles) .soundList__item .soundActions .sc-button {
            width: 40px !important;
            height: 40px !important;
            min-width: 40px !important;
            padding: 0 !important;
            margin: 0 !important;
            border-radius: 50% !important;
            background: transparent !important;
            border: none !important;
            box-shadow: none !important;
            color: #b3b3b3 !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
            transition: color 0.2s ease, background 0.2s ease !important;
        }

        body:not(.sc-tiles) .soundList__item .soundActions .sc-button:hover {
            color: #ffffff !important;
            background: rgba(255, 255, 255, 0.08) !important;
        }

        body:not(.sc-tiles) .soundList__item .soundActions .sc-button svg {
            width: 18px !important;
            height: 18px !important;
        }

        /* 6c. Search page: SoundCloud sizes the title bar and filter column for its own full-width
               layout, which made them stick out of the glass panel and added a horizontal scrollbar */
        .l-search .l-fixed-top,
        .l-search .searchTitle {
            width: 100% !important;
            max-width: 100% !important;
            box-sizing: border-box !important;
            background: transparent !important;
        }

        .l-search .l-fixed-left,
        .l-search .searchOptions {
            width: 200px !important;
            overflow: hidden !important;
        }

        .l-search .l-main {
            margin-left: 224px !important;
        }

        /* 8. Track rows. One format everywhere: playlists, playlist previews and the song page.
               Columns: # | cover | title over artist | [hover actions] plays, like, length
               SoundCloud row:  .trackItem = [ __image , __numberWrapper , __content , __additional ]
               Our own row:     .sc-tp-row / .sc-tp-head (song page, and the header above playlists)        */
        .trackItem,
        .sc-tp-head,
        .sc-tp-row {
            display: grid !important;
            grid-template-columns: 24px 34px minmax(0, 1fr) auto !important;
            align-items: center !important;
            gap: 16px !important;
            width: 100% !important;
            margin: 0 !important;
            padding: 10px 12px !important;
            box-sizing: border-box !important;
        }

        .trackItem,
        .sc-tp-row {
            border-bottom: 1px solid rgba(255, 255, 255, 0.08) !important;
            border-radius: 8px;
            font-size: 13px;
            color: #a7a7a7;
            cursor: pointer;
        }

        .trackItem:hover,
        .trackItem.active,
        .sc-tp-row:hover,
        .sc-tp-row.sc-playing {
            background: rgba(255, 255, 255, 0.07) !important;
        }

        .sc-tp-head {
            padding-top: 0 !important;
            padding-bottom: 0 !important;
            height: 36px;
            border-bottom: 1px solid rgba(255, 255, 255, 0.08);
            font-size: 12px;
            letter-spacing: 0.06em;
            text-transform: uppercase;
            color: #a7a7a7;
        }

        .sc-tp-head > span:nth-child(2) {
            grid-column: 2 / 4;
        }

        .trackItem__numberWrapper,
        .trackItem__number,
        .sc-tp-num {
            grid-column: 1;
            grid-row: 1;
            width: 24px !important;
            margin: 0 !important;
            padding: 0 !important;
            text-align: center !important;
            font-size: 13px !important;
            font-weight: 400 !important;
            color: #a7a7a7 !important;
            font-variant-numeric: tabular-nums;
        }

        .trackItem__number {
            display: block !important;
        }

        .trackItem__number .trackItem__separator {
            margin: 0 !important;
            color: inherit !important;
        }

        .trackItem__image {
            grid-column: 2;
            grid-row: 1;
            position: relative !important;
            width: 34px !important;
            height: 34px !important;
            margin: 0 !important;
            padding: 0 !important;
        }

        .trackItem__image img,
        .trackItem__image .image,
        .trackItem__image span.sc-artwork,
        .sc-tp-row > img {
            width: 34px !important;
            height: 34px !important;
            border-radius: 4px !important;
            object-fit: cover !important;
        }

        /* title on top, artist below. align-items:flex-start keeps each link only as wide as its text,
           so clicking empty space in the row plays the track instead of opening the artist */
        .trackItem__content {
            grid-column: 3;
            grid-row: 1;
            display: flex !important;
            flex-direction: column !important;
            align-items: flex-start !important;
            justify-content: center !important;
            gap: 2px !important;
            min-width: 0 !important;
            margin: 0 !important;
            padding: 0 !important;
            overflow: hidden !important;
        }

        .trackItem__trackTitle,
        .sc-tp-row-title {
            order: 1 !important;
            display: block !important;
            max-width: 100% !important;
            font-size: 13px !important;
            font-weight: 400 !important;
            line-height: 1.2 !important;
            color: #ffffff !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
            text-decoration: none !important;
        }

        .trackItem__username,
        .sc-tp-row-artist {
            order: 2 !important;
            display: block !important;
            max-width: 100% !important;
            margin: 0 !important;
            font-size: 11px !important;
            font-weight: 400 !important;
            line-height: 1.2 !important;
            color: #a7a7a7 !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
            text-decoration: none !important;
        }

        .sc-tp-row-artist {
            margin-top: 2px !important;
        }

        .trackItem__trackTitle:hover,
        .trackItem__username:hover {
            text-decoration: underline !important;
        }

        .trackItem__username:hover {
            color: #ffffff !important;
        }

        .trackItem.active .trackItem__trackTitle,
        .trackItem.active .trackItem__number,
        .sc-tp-row.sc-playing .sc-tp-row-title,
        .sc-tp-row.sc-playing .sc-tp-num {
            color: var(--sc-accent) !important;
        }

        .trackItem__content .sc-text-secondary {
            display: none !important;
        }

        /* right-hand group */
        .trackItem__additional,
        .sc-row-right {
            grid-column: 4;
            grid-row: 1;
            display: flex !important;
            align-items: center !important;
            gap: 16px !important;
            margin: 0 !important;
            padding: 0 !important;
            font-size: 13px !important;
            color: #a7a7a7 !important;
        }

        .trackItem__actions,
        .trackItem__actions .soundActions,
        .trackItem__actions .sc-button-group {
            display: contents !important;
        }

        .trackItem__tierIndicator {
            display: none !important;
        }

        .trackItem__playCount,
        .sc-row-plays {
            order: 2;
            width: 110px !important;
            margin: 0 !important;
            padding: 0 !important;
            text-align: right !important;
            font-size: 13px !important;
            color: #a7a7a7 !important;
            font-variant-numeric: tabular-nums;
        }

        .trackItem__playCount {
            display: block !important; /* SoundCloud hides it on the hovered / playing row */
        }

        .trackItem__playCount > div {
            display: none !important;
        }

        .sc-track-dur,
        .sc-row-dur {
            order: 4;
            width: 48px;
            text-align: right;
            font-size: 13px;
            color: #a7a7a7;
            font-variant-numeric: tabular-nums;
        }

        .sc-row-dur svg {
            width: 16px;
            height: 16px;
            vertical-align: middle;
        }

        .sc-row-like-slot {
            order: 3;
            width: 32px;
        }

        .trackItem__additional .sc-button,
        .sc-row-right .sc-tp-btn {
            order: 1;
            width: 32px !important;
            height: 32px !important;
            min-width: 32px !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
            border-radius: 50% !important;
            background: transparent !important;
            box-shadow: none !important;
            color: #b3b3b3 !important;
            display: none !important;
            align-items: center !important;
            justify-content: center !important;
        }

        .trackItem:hover .trackItem__additional .sc-button {
            display: inline-flex !important;
        }

        .trackItem__additional .sc-button:hover {
            color: #ffffff !important;
            background: rgba(255, 255, 255, 0.08) !important;
        }

        .trackItem__additional .sc-button svg,
        .sc-row-right .sc-tp-btn svg {
            width: 16px !important;
            height: 16px !important;
        }

        /* like keeps its own column: invisible until hover, always shown once liked */
        .trackItem__additional .sc-button-like,
        .sc-row-right .sc-tp-btn {
            order: 3;
            display: inline-flex !important;
            visibility: hidden;
        }

        .trackItem:hover .trackItem__additional .sc-button-like,
        .trackItem__additional .sc-button-like.sc-button-selected,
        .sc-tp-row:hover .sc-row-right .sc-tp-btn,
        .sc-row-right .sc-tp-btn.sc-on {
            visibility: visible;
        }

        .trackItem__additional .sc-button-like.sc-button-selected {
            color: var(--sc-accent) !important;
        }

        /* playlist pages: track list uses the full width */
        .l-about-right,
        .listenDetails,
        .listenDetails__trackList {
            width: 100% !important;
            max-width: none !important;
            margin: 0 !important;
            padding: 0 !important;
            float: none !important;
            box-sizing: border-box !important;
        }

        /* 9. Artist page (any profile). Classes on <body> are set by updateArtistPage():
               sc-artist       a profile page is showing
               sc-artist-home  its "All" tab (gets the Popular + Fans also like sections)
               sc-tiles        lists render as Spotify discography tiles instead of big cards
              Order on screen: blurred header, play / follow row, Popular, Discography pills, tile grid */

        /* --- blurred profile picture fading down the panel --- */
        body.sc-artist .l-container.l-content {
            position: relative !important;
            overflow: hidden !important;
        }

        body.sc-artist .l-container.l-content::before {
            content: '';
            display: block !important; /* SoundCloud's clearfix makes this display:table, which collapses it to 0 wide */
            position: absolute;
            top: -120px;
            left: -120px;
            right: -120px;
            height: 900px;
            background-image: var(--sc-artist-img, none);
            background-size: cover;
            background-position: center 30%;
            filter: blur(70px) saturate(1.25);
            opacity: 0.75;
            -webkit-mask-image: linear-gradient(to bottom, #000 0%, rgba(0,0,0,0.75) 35%, rgba(0,0,0,0.25) 70%, transparent 100%);
            mask-image: linear-gradient(to bottom, #000 0%, rgba(0,0,0,0.75) 35%, rgba(0,0,0,0.25) 70%, transparent 100%);
            pointer-events: none;
            z-index: 0;
        }

        body.sc-artist .l-container.l-content > * {
            position: relative;
            z-index: 1;
        }

        /* --- header: avatar, big name, followers line --- */
        body.sc-artist .l-user-hero {
            margin: 0 !important;
            padding: 72px 24px 20px 24px !important;
            background: transparent !important;
        }

        body.sc-artist .profileHeader,
        body.sc-artist .profileHeader__info {
            position: static !important;
            height: auto !important;
            min-height: 0 !important;
            margin: 0 !important;
            padding: 0 !important;
            background: transparent !important;
        }

        body.sc-artist .profileHeaderInfo {
            display: flex !important;
            align-items: flex-end !important;
            gap: 28px !important;
            margin: 0 !important;
            padding: 0 !important;
        }

        body.sc-artist .profileHeaderInfo__avatar {
            flex: 0 0 auto !important;
            width: 200px !important;
            height: 200px !important;
            margin: 0 !important;
            float: none !important;
            border-radius: 50% !important;
            box-shadow: 0 12px 40px rgba(0,0,0,0.55) !important;
        }

        body.sc-artist .profileHeaderInfo__avatar .image,
        body.sc-artist .profileHeaderInfo__avatar span.sc-artwork {
            width: 200px !important;
            height: 200px !important;
            border-radius: 50% !important;
        }

        body.sc-artist .profileHeaderInfo__content {
            flex: 1 1 auto !important;
            min-width: 0 !important;
            margin: 0 !important;
            padding: 0 0 6px 0 !important;
            overflow: visible !important;
        }

        body.sc-artist .profileHeaderInfo__userName::before,
        body.sc-artist .profileHeaderInfo__userName::after {
            display: none !important;
        }

        body.sc-artist .profileHeaderInfo__userName {
            display: block !important;
            margin: 0 !important;
            padding: 0 !important;
            font-size: clamp(48px, 5.6vw, 96px) !important;
            font-weight: 900 !important;
            line-height: 1.05 !important;
            letter-spacing: -0.04em !important;
            color: #ffffff !important;
            text-shadow: 0 2px 24px rgba(0,0,0,0.35);
            overflow-wrap: anywhere !important;
        }

        body.sc-artist .profileHeaderInfo__userName > div {
            font-size: inherit !important;
            font-weight: 900 !important;
            line-height: inherit !important;
            letter-spacing: inherit !important;
            color: inherit !important;
        }

        body.sc-artist .profileHeaderInfo__verifiedBadge svg {
            width: 24px !important;
            height: 24px !important;
        }

        body.sc-artist .profileHeaderInfo__additional {
            display: none !important;
        }

        #sc-artist-stats {
            margin-top: 10px;
            font-size: 15px;
            color: #ffffff;
            opacity: 0.9;
        }

        /* --- action row + tabs. .userInfoBar = [ __tabs , __buttons ] (+ our Popular section) --- */
        body.sc-artist .l-vertical-bar {
            height: auto !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
            background: transparent !important;
            position: static !important;
        }

        body.sc-artist .userInfoBar {
            display: flex !important;
            flex-direction: column !important;
            align-items: stretch !important;
            height: auto !important;
            margin: 0 !important;
            padding: 8px 24px 0 24px !important;
            border: none !important;
            background: transparent !important;
        }

        body.sc-artist .userInfoBar__buttons {
            order: 1;
            display: flex !important;
            align-items: center !important;
            gap: 16px !important;
            float: none !important;
            margin: 0 0 28px 0 !important;
            padding: 0 !important;
        }

        body.sc-artist .userInfoBar__buttons .sc-button-group {
            display: flex !important;
            align-items: center !important;
            gap: 8px !important;
        }

        #sc-artist-popular { order: 2; }

        body.sc-artist .userInfoBar__tabs {
            order: 3;
            float: none !important;
            width: 100% !important;
            margin: 0 0 20px 0 !important;
            padding: 0 !important;
        }

        body.sc-artist .userInfoBar__tabs::before {
            content: 'Discography';
            display: block;
            margin: 0 0 14px 0;
            font-size: 24px;
            font-weight: 800 !important;
            letter-spacing: -0.02em;
            color: #ffffff;
        }

        .sc-artist-play {
            width: 56px;
            height: 56px;
            flex: 0 0 auto;
            border: none;
            border-radius: 50%;
            background: var(--sc-accent);
            color: #ffffff;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: transform 0.1s ease;
        }

        .sc-artist-play:hover {
            transform: scale(1.06);
        }

        .sc-artist-play svg {
            width: 26px;
            height: 26px;
        }

        /* Follow = outlined pill; station / share / more = plain icon circles */
        body.sc-artist .userInfoBar__buttons .sc-button {
            height: 34px !important;
            min-width: 34px !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
            border-radius: 50% !important;
            background: transparent !important;
            box-shadow: none !important;
            color: #b3b3b3 !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
            transition: color 0.2s ease, border-color 0.2s ease, transform 0.1s ease !important;
        }

        body.sc-artist .userInfoBar__buttons .sc-button:hover {
            color: #ffffff !important;
        }

        body.sc-artist .userInfoBar__buttons .sc-button svg {
            width: 20px !important;
            height: 20px !important;
        }

        body.sc-artist .userInfoBar__buttons .sc-button .sc-button-label {
            display: none !important;
        }

        body.sc-artist .userInfoBar__buttons .sc-button-follow,
        body.sc-artist .userInfoBar__buttons .sc-button-edit {
            order: -1;
            padding: 0 16px !important;
            border: 1px solid rgba(255, 255, 255, 0.45) !important;
            border-radius: 18px !important;
            color: #ffffff !important;
        }

        body.sc-artist .userInfoBar__buttons .sc-button-follow:hover,
        body.sc-artist .userInfoBar__buttons .sc-button-edit:hover {
            border-color: #ffffff !important;
            transform: scale(1.03);
        }

        body.sc-artist .userInfoBar__buttons .sc-button-follow > div,
        body.sc-artist .userInfoBar__buttons .sc-button-edit > div {
            display: none !important;
        }

        body.sc-artist .userInfoBar__buttons .sc-button-follow .sc-button-label,
        body.sc-artist .userInfoBar__buttons .sc-button-edit .sc-button-label {
            display: inline !important;
            font-size: 13px !important;
            font-weight: 700 !important;
            color: #ffffff !important;
        }

        /* tabs as Spotify filter pills */
        body.sc-artist .profileTabs {
            display: flex !important;
            flex-wrap: wrap !important;
            gap: 8px !important;
            height: auto !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
        }

        body.sc-artist .profileTabs .g-tabs-item {
            margin: 0 !important;
            padding: 0 !important;
            float: none !important;
        }

        body.sc-artist .profileTabs .g-tabs-link {
            display: block !important;
            height: auto !important;
            margin: 0 !important;
            padding: 7px 14px !important;
            border: none !important;
            border-radius: 16px !important;
            background: rgba(255, 255, 255, 0.08) !important;
            font-size: 13px !important;
            line-height: 1.3 !important;
            color: #ffffff !important;
            text-decoration: none !important;
            transition: background 0.2s ease !important;
        }

        body.sc-artist .profileTabs .g-tabs-link:hover {
            background: rgba(255, 255, 255, 0.14) !important;
        }

        body.sc-artist .profileTabs .g-tabs-link.active {
            background: var(--sc-accent) !important;
            color: #ffffff !important;
        }

        body.sc-artist .profileTabs .g-tabs-link::after,
        body.sc-artist .profileTabs .g-tabs-link::before {
            display: none !important;
        }

        /* --- Popular (left) + Fans also like (right) --- */
        #sc-artist-popular {
            display: none;
            grid-template-columns: minmax(0, 1.7fr) minmax(0, 1fr);
            gap: 48px;
            margin: 0 0 40px 0;
        }

        body.sc-artist-home #sc-artist-popular {
            display: grid;
        }

        #sc-artist-popular h2 {
            margin: 0 0 14px 0;
            font-size: 24px;
            font-weight: 800 !important;
            letter-spacing: -0.02em;
            color: #ffffff;
        }

        .sc-pop-row {
            display: grid;
            grid-template-columns: 28px 40px minmax(0, 1fr) 120px 56px;
            align-items: center;
            gap: 14px;
            padding: 8px 12px;
            border-bottom: 1px solid rgba(255, 255, 255, 0.08);
            border-radius: 6px;
            cursor: pointer;
            color: #b3b3b3;
            font-size: 13px;
        }

        .sc-pop-row:hover {
            background: rgba(255, 255, 255, 0.07);
        }

        .sc-pop-row.sc-pop-extra {
            display: none;
        }

        #sc-artist-popular.sc-pop-open .sc-pop-row.sc-pop-extra {
            display: grid;
        }

        .sc-pop-num {
            text-align: center;
        }

        .sc-pop-row img {
            width: 40px;
            height: 40px;
            border-radius: 4px;
            object-fit: cover;
            background: rgba(255, 255, 255, 0.05);
        }

        .sc-pop-title {
            color: #ffffff;
            font-size: 14px;
            font-weight: 500 !important;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .sc-pop-plays {
            text-align: right;
            font-variant-numeric: tabular-nums;
        }

        .sc-pop-time {
            text-align: right;
            font-variant-numeric: tabular-nums;
        }

        .sc-pop-more {
            margin: 12px 0 0 12px;
            padding: 0;
            border: none;
            background: none;
            color: #b3b3b3;
            font-size: 13px;
            font-weight: 700 !important;
            cursor: pointer;
        }

        .sc-pop-more:hover {
            color: #ffffff;
        }

        .sc-fan-row {
            display: flex;
            align-items: center;
            gap: 14px;
            padding: 8px 10px;
            border-radius: 8px;
            color: #ffffff;
            text-decoration: none;
        }

        .sc-fan-row:hover {
            background: rgba(255, 255, 255, 0.07);
        }

        .sc-fan-row img {
            width: 52px;
            height: 52px;
            flex: 0 0 auto;
            border-radius: 50%;
            object-fit: cover;
            background: rgba(255, 255, 255, 0.05);
        }

        .sc-fan-name {
            font-size: 14px;
            font-weight: 600 !important;
            color: #ffffff;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .sc-fan-sub {
            font-size: 12px;
            color: #b3b3b3;
        }

        /* --- discography tiles: cover on top, name, then year ---
               li.soundList__item > (.userStreamItem >) .sound > .sound__body = [ .sound__artwork , .sound__content ] */
        /* Tracks with a "visual" (a banner the artist uploaded) come as .sound.visualSound, whose title sits in
           .visualSound__wrapper instead of .sound__content, with the banner, a progress line and a comment box.
           In lists and tiles they get the same card as every other track. */
        .soundList__item .visualSound .visuals,
        .soundList__item .visualSound .visualSound__progress,
        .soundList__item .visualSound .commentForm {
            display: none !important;
        }
        .soundList__item .sound.visualSound {
            height: auto !important;
            min-height: 0 !important;
        }
        .soundList__item .visualSound .soundTitle.m-visualSound * {
            text-shadow: none !important;
        }

        body.sc-artist .l-user-main {
            padding: 0 24px !important;
            border: none !important;
            box-sizing: border-box !important;
        }

        /* On a first visit the artist API is still loading after SoundCloud mounts
           its native Spotlight. Keep that interim layout out of view. */
        body.sc-artist.sc-artist-loading .l-user-main {
            visibility: hidden !important;
        }

        body.sc-tiles .userMain__content ul.soundList,
        body.sc-tiles .userMain__content .soundList > ul {
            display: grid !important;
            grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)) !important;
            gap: 28px 20px !important;
        }

        body.sc-tiles .soundList__item {
            position: relative !important;
            min-width: 0 !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
        }

        body.sc-tiles .soundList__item:not(:has(.sound)) {
            display: none !important;
        }

        body.sc-tiles .soundList__item .userStreamItem,
        body.sc-tiles .soundList__item .sound,
        body.sc-tiles .soundList__item .sound__body,
        body.sc-tiles .soundList__item .sound__content,
        body.sc-tiles .soundList__item .visualSound__wrapper,
        body.sc-tiles .soundList__item .sound__header,
        body.sc-tiles .soundList__item .soundTitle,
        body.sc-tiles .soundList__item .soundTitle__titleContainer,
        body.sc-tiles .soundList__item .soundTitle__usernameTitleContainer,
        body.sc-tiles .soundList__item .soundTitle__additionalContainer {
            display: block !important;
            position: static !important;
            width: auto !important;
            height: auto !important;
            min-height: 0 !important;
            margin: 0 !important;
            padding: 0 !important;
            float: none !important;
            background: transparent !important;
            border: none !important;
            box-shadow: none !important;
        }

        body.sc-tiles .soundList__item .sound__artwork {
            display: block !important;
            width: 100% !important;
            height: auto !important;
            aspect-ratio: 1 / 1;
            margin: 0 0 10px 0 !important;
            float: none !important;
            border-radius: 8px !important;
            overflow: hidden !important;
            box-shadow: 0 8px 24px rgba(0,0,0,0.45) !important;
        }

        body.sc-tiles .soundList__item .sound__coverArt,
        body.sc-tiles .soundList__item .sound__coverArt .image,
        body.sc-tiles .soundList__item .sound__coverArt span.sc-artwork {
            display: block !important;
            width: 100% !important;
            height: 100% !important;
            border-radius: 8px !important;
        }

        body.sc-tiles .soundList__item .soundTitle__title {
            display: block !important;
            margin: 0 !important;
            padding: 0 !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
            text-decoration: none !important;
        }

        body.sc-tiles .soundList__item .soundTitle__title,
        body.sc-tiles .soundList__item .soundTitle__title span {
            font-size: 14px !important;
            font-weight: 600 !important;
            line-height: 1.4 !important;
            letter-spacing: 0 !important;
            color: #ffffff !important;
        }

        body.sc-tiles .soundList__item .soundTitle__title:hover span {
            text-decoration: underline !important;
        }

        /* year comes from data-sc-year, written by markReleaseYears() */
        body.sc-tiles .soundList__item .soundTitle__uploadTime {
            display: block !important;
            float: none !important;
            text-align: left !important;
            margin: 2px 0 0 0 !important;
            padding: 0 !important;
            font-size: 13px !important;
            line-height: 1.4 !important;
            color: #b3b3b3 !important;
        }

        body.sc-tiles .soundList__item .soundTitle__uploadTime > * {
            display: none !important;
        }

        body.sc-tiles .soundList__item .soundTitle__uploadTime::before {
            content: attr(data-sc-year) ' \\2022  Track';
        }

        body.sc-tiles .soundList__item .sound.playlist .soundTitle__uploadTime::before {
            content: attr(data-sc-year) ' \\2022  Playlist';
        }

        body.sc-tiles .soundList__item .soundTitle__secondary,
        body.sc-tiles .soundList__item .soundTitle__tagContainer,
        body.sc-tiles .soundList__item .releaseDateCompact,
        body.sc-tiles .soundList__item .sound__waveform,
        body.sc-tiles .soundList__item .sound__footer,
        body.sc-tiles .soundList__item .soundContext,
        body.sc-tiles .soundList__item .sound__body::before {
            display: none !important;
        }

        /* play button floats over the cover's bottom-right corner on hover */
        body.sc-tiles .soundList__item .soundTitle__playButton {
            position: absolute !important;
            top: 0 !important;
            left: 0 !important;
            width: 100% !important;
            height: auto !important;
            aspect-ratio: 1 / 1;
            margin: 0 !important;
            padding: 8px !important;
            box-sizing: border-box !important;
            display: flex !important;
            align-items: flex-end !important;
            justify-content: flex-end !important;
            pointer-events: none !important;
            opacity: 0;
            transform: translateY(6px);
            transition: opacity 0.2s ease, transform 0.2s ease;
        }

        body.sc-tiles .soundList__item:hover .soundTitle__playButton,
        body.sc-tiles .soundList__item .sound.playing .soundTitle__playButton {
            opacity: 1;
            transform: none;
        }

        body.sc-tiles .soundList__item .soundTitle__playButton .sc-button-play {
            pointer-events: auto !important;
            width: 44px !important;
            height: 44px !important;
            min-width: 44px !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
            border-radius: 50% !important;
            background: var(--sc-accent) !important;
            color: #ffffff !important;
            box-shadow: 0 6px 16px rgba(0,0,0,0.5) !important;
            display: block !important;
        }

        body.sc-tiles .soundList__item .soundTitle__playButton svg {
            width: 22px !important;
            height: 22px !important;
        }

        /* section headings inside the list ("Spotlight", "Recent") */
        body.sc-artist .spotlightTitle,
        body.sc-artist .userstream__header {
            margin: 0 0 14px 0 !important;
            padding: 0 !important;
            border: none !important;
            background: transparent !important;
            font-size: 16px !important;
            font-weight: 700 !important;
            color: #b3b3b3 !important;
        }

        body.sc-artist .spotlight {
            margin: 0 0 32px 0 !important;
            padding: 0 !important;
            border: none !important;
        }

        body.sc-artist .spotlight > span.g-box-full {
            display: none !important;
        }

        /* 10. Song page.
               Logged-in SoundCloud renders track pages inside a same-origin iframe (iframe.webiIframe, a separate
               app with generated class names), so it cannot be restyled with CSS. Instead updateTrackPage() builds
               #sc-track-page from SoundCloud's API and forwards play / like / add-to-playlist to the real buttons
               inside the hidden iframe. Classes on <body>:
               sc-webi   the iframe is the active page
               sc-track  our own song page is showing (iframe hidden, only its dialogs are let through)      */

        /* iframe shown as-is ("Comments & details" view, or any page we don't rebuild): fit it into the layout */
        body.sc-webi .webiIframe {
            position: fixed !important;
            border: 0 !important;
            margin: 0 !important;
        }

        body.sc-webi:not(.sc-track) .webiIframe {
            top: calc(var(--sc-bar-h) + 16px) !important;
            left: var(--sc-left) !important;
            width: calc(100vw - var(--sc-left) - var(--sc-right)) !important;
            height: calc(100vh - var(--sc-bar-h) - 28px) !important;
            border-radius: 16px !important;
            z-index: 1001 !important; /* over #app (1000), whose page is hidden in this view */
        }

        body.sc-webi:not(.sc-track) .l-container.l-content {
            display: none !important;
        }

        /* iframe hidden behind our page; it is only revealed (full screen, transparent) while one of its
           dialogs or menus is open, e.g. Add to playlist */
        body.sc-track .webiIframe {
            top: 0 !important;
            left: 0 !important;
            width: 100vw !important;
            height: 100vh !important;
            background: transparent !important;
            visibility: hidden !important;
            pointer-events: none !important;
            z-index: 1000000 !important;
        }

        body.sc-track .webiIframe.sc-modal-open {
            visibility: visible !important;
            pointer-events: auto !important;
        }

        body.sc-track #content {
            display: none !important;
        }

        #sc-track-page {
            display: none;
        }

        body.sc-track #sc-track-page {
            display: block;
            padding: 24px;
        }

        /* artwork tint fading down the panel, same idea as the artist page */
        body.sc-track .l-container.l-content {
            position: relative !important;
            overflow: hidden !important;
            min-height: calc(100vh - 100px);
        }

        body.sc-track .l-container.l-content::before {
            content: '';
            display: block !important; /* SoundCloud's clearfix makes this display:table, which collapses it to 0 wide */
            position: absolute;
            top: -120px;
            left: -120px;
            right: -120px;
            height: 760px;
            background-image: var(--sc-track-img, none);
            background-size: cover;
            background-position: center;
            filter: blur(80px) saturate(1.4);
            opacity: 0.8;
            -webkit-mask-image: linear-gradient(to bottom, #000 0%, rgba(0,0,0,0.6) 45%, transparent 100%);
            mask-image: linear-gradient(to bottom, #000 0%, rgba(0,0,0,0.6) 45%, transparent 100%);
            pointer-events: none;
            z-index: 0;
        }

        body.sc-track .l-container.l-content > * {
            position: relative;
            z-index: 1;
        }

        .sc-tp-hero {
            display: flex;
            align-items: flex-end;
            gap: 24px;
            padding-top: 48px;
        }

        .sc-tp-art {
            width: 232px;
            height: 232px;
            flex: 0 0 auto;
            border-radius: 8px;
            object-fit: cover;
            background: rgba(255, 255, 255, 0.05);
            box-shadow: 0 8px 24px rgba(0,0,0,0.5);
        }

        .sc-tp-info {
            min-width: 0;
        }

        .sc-tp-type {
            font-size: 13px;
            font-weight: 600 !important;
            color: #ffffff;
        }

        .sc-tp-title {
            margin: 4px 0 10px 0;
            font-size: clamp(40px, 4.6vw, 72px);
            font-weight: 800 !important;
            line-height: 1.05;
            letter-spacing: -0.04em;
            color: #ffffff;
            overflow-wrap: anywhere;
        }

        .sc-tp-meta {
            display: flex;
            align-items: center;
            flex-wrap: wrap;
            gap: 6px;
            font-size: 13px;
            color: #b3b3b3;
        }

        .sc-tp-artist,
        .sc-tp-artist:visited {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            color: var(--sc-accent) !important;
            font-weight: 600 !important;
            text-decoration: none;
        }

        .sc-tp-artist span {
            font-weight: 600 !important;
        }

        .sc-tp-artist:hover span {
            text-decoration: underline;
        }

        .sc-tp-artist img {
            width: 24px;
            height: 24px;
            border-radius: 50%;
            object-fit: cover;
        }

        .sc-tp-actions {
            display: flex;
            align-items: center;
            gap: 10px;
            margin: 28px 0 22px 0;
        }

        .sc-tp-btn {
            width: 40px;
            height: 40px;
            padding: 0;
            border: none;
            border-radius: 50%;
            background: transparent;
            color: #b3b3b3;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: color 0.2s ease, background 0.2s ease, transform 0.1s ease;
        }

        .sc-tp-btn:hover {
            color: #ffffff;
            background: rgba(255, 255, 255, 0.08);
        }

        .sc-tp-btn.sc-on {
            color: var(--sc-accent);
        }

        .sc-tp-btn.sc-on svg.sc-fillable {
            fill: currentColor;
        }

        .sc-tp-btn svg {
            width: 24px;
            height: 24px;
        }

        .sc-tp-native {
            margin-left: auto;
            padding: 8px 14px;
            border: none;
            border-radius: 16px;
            background: rgba(255, 255, 255, 0.08);
            color: #ffffff;
            font-size: 13px;
            cursor: pointer;
            transition: background 0.2s ease;
        }

        .sc-tp-native:hover {
            background: rgba(255, 255, 255, 0.14);
        }

        .sc-tp-foot {
            margin: 28px 0 0 0;
            font-size: 12px;
            line-height: 1.6;
            color: #a7a7a7;
        }

        .sc-tp-foot div:first-child {
            font-size: 13px;
        }

        .sc-tp-more-head {
            display: flex;
            align-items: baseline;
            justify-content: space-between;
            margin: 56px 0 16px 0;
        }

        .sc-tp-more-head h2 {
            margin: 0;
            font-size: 24px;
            font-weight: 800 !important;
            letter-spacing: -0.02em;
            color: #ffffff;
        }

        .sc-tp-more-head a {
            font-size: 13px;
            font-weight: 700 !important;
            color: #b3b3b3;
            text-decoration: none;
        }

        .sc-tp-more-head a:hover {
            color: #ffffff;
            text-decoration: underline;
        }

        .sc-tp-more {
            display: grid;
            grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
            gap: 28px 20px;
        }

        .sc-tile {
            display: block;
            min-width: 0;
            text-decoration: none;
        }

        .sc-tile img {
            display: block;
            width: 100%;
            aspect-ratio: 1 / 1;
            margin-bottom: 10px;
            border-radius: 8px;
            object-fit: cover;
            background: rgba(255, 255, 255, 0.05);
            box-shadow: 0 8px 24px rgba(0,0,0,0.45);
        }

        .sc-tile-title {
            font-size: 14px;
            font-weight: 600 !important;
            line-height: 1.4;
            color: #ffffff;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .sc-tile:hover .sc-tile-title {
            text-decoration: underline;
        }

        .sc-tile-sub {
            margin-top: 2px;
            font-size: 13px;
            color: #b3b3b3;
        }

        #sc-track-back {
            display: none;
            position: fixed;
            top: calc(var(--sc-bar-h) + 28px);
            right: calc(var(--sc-right) + 24px);
            z-index: 1001; /* over #app (1000) */
            padding: 8px 14px;
            border: 1px solid rgba(255, 255, 255, 0.12);
            border-radius: 18px;
            background: rgba(18, 18, 18, 0.92);
            color: #ffffff;
            font-size: 13px;
            cursor: pointer;
            box-shadow: 0 6px 20px rgba(0,0,0,0.5);
        }

        body.sc-webi.sc-track-native #sc-track-back {
            display: block;
        }

        /* 11. Library panel (expanded state mirrors Spotify: header with Create, filter chips, typed rows) */
        .sc-lib-head {
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 4px;
            width: 100%;
            flex-shrink: 0;
        }

        .sc-lib-toggle,
        .sc-lib-create {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 10px;
            width: 56px;
            height: 56px;
            padding: 0;
            border: none;
            border-radius: 12px;
            background: transparent;
            color: #b3b3b3;
            cursor: pointer;
            text-decoration: none;
            flex-shrink: 0;
            transition: background 0.2s ease, color 0.2s ease;
        }

        .sc-lib-create:visited {
            color: #b3b3b3;
        }

        .sc-lib-toggle:hover,
        .sc-lib-create:hover {
            background: rgba(255, 255, 255, 0.08);
            color: #ffffff;
        }

        .sc-lib-toggle span,
        .sc-lib-create span {
            display: none;
            white-space: nowrap;
        }

        #lc-left-bar.expanded .sc-lib-head {
            flex-direction: row;
            justify-content: space-between;
            padding: 6px 12px 6px 8px;
            box-sizing: border-box;
        }

        #lc-left-bar.expanded .sc-lib-toggle {
            width: auto;
            height: 44px;
            padding: 0 10px;
            color: #ffffff;
        }

        #lc-left-bar.expanded .sc-lib-toggle span {
            display: inline;
            font-size: 18px;
            font-weight: 700 !important;
            letter-spacing: -0.01em;
            color: #ffffff;
        }

        #lc-left-bar.expanded .sc-lib-create {
            width: auto;
            height: 32px;
            padding: 0 14px 0 10px;
            gap: 6px;
            border-radius: 16px;
            background: rgba(255, 255, 255, 0.08);
            color: #ffffff;
        }

        #lc-left-bar.expanded .sc-lib-create:hover {
            background: rgba(255, 255, 255, 0.14);
        }

        #lc-left-bar.expanded .sc-lib-create span {
            display: inline;
            font-size: 13px;
            font-weight: 700 !important;
            color: #ffffff;
        }

        #lc-left-bar.expanded .sc-lib-create svg {
            width: 18px;
            height: 18px;
        }

        .sc-lib-chips {
            display: none;
            gap: 8px;
            padding: 4px 16px 10px 16px;
            flex-shrink: 0;
        }

        #lc-left-bar.expanded .sc-lib-chips {
            display: flex;
        }

        .sc-lib-chips button {
            padding: 6px 12px;
            border: none;
            border-radius: 16px;
            background: rgba(255, 255, 255, 0.08);
            color: #ffffff;
            font-size: 13px;
            cursor: pointer;
            transition: background 0.2s ease;
        }

        .sc-lib-chips button:hover {
            background: rgba(255, 255, 255, 0.14);
        }

        #lc-left-bar[data-filter="playlist"] .sc-lib-chips button[data-filter="playlist"],
        #lc-left-bar[data-filter="artist"] .sc-lib-chips button[data-filter="artist"] {
            background: var(--sc-accent);
        }

        #lc-left-bar[data-filter="playlist"] .sc-sidebar-row[data-type="artist"],
        #lc-left-bar[data-filter="artist"] .sc-sidebar-row[data-type="playlist"] {
            display: none;
        }

        /* another lyrics userscript's widgets sat in the space our lyrics panel now uses */
        #scl-panel, #scl-fab-wrap, #scl-artist-pill, #scl-artist-panel, #scl-upgrade-prompt {
            display: none !important;
        }

        /* 12. Lyrics panel (right column). Lines come from LRCLIB; the active line follows playback. */
        #sc-lyrics {
            position: fixed;
            top: calc(var(--sc-bar-h) + 16px);
            right: 12px;
            bottom: 12px;
            width: calc(var(--sc-right) - 24px);
            background: rgba(18, 18, 18, 0.75);
            border: 1px solid rgba(255, 255, 255, 0.08);
            border-radius: 16px;
            backdrop-filter: blur(30px);
            -webkit-backdrop-filter: blur(30px);
            box-shadow: 0 10px 30px rgba(0,0,0,0.5);
            overflow: hidden;
            z-index: 998;
        }

        .sc-ly-scroll {
            position: absolute;
            inset: 0;
            padding: 40vh 28px 45vh 28px;
            overflow-y: auto;
            scrollbar-width: none;
            -webkit-mask-image: linear-gradient(to bottom, transparent 0%, #000 14%, #000 80%, transparent 100%);
            mask-image: linear-gradient(to bottom, transparent 0%, #000 14%, #000 80%, transparent 100%);
        }

        .sc-ly-scroll::-webkit-scrollbar {
            display: none;
        }

        .sc-ly-line {
            margin: 0 0 14px 0;
            font-size: 26px;
            font-weight: 700 !important;
            line-height: 1.25;
            letter-spacing: -0.02em;
            color: rgba(255, 255, 255, 0.32);
            cursor: pointer;
            transition: color 0.25s ease, filter 0.25s ease;
            overflow-wrap: anywhere;
        }

        .sc-ly-line:hover {
            color: rgba(255, 255, 255, 0.75);
        }

        .sc-ly-line.sc-past {
            color: rgba(255, 255, 255, 0.5);
        }

        .sc-ly-line.sc-active {
            color: #ffffff;
            text-shadow: 0 0 24px rgba(255, 255, 255, 0.25);
        }

        #sc-lyrics.sc-ly-plain .sc-ly-scroll {
            padding-top: 32px;
            padding-bottom: 140px;
        }

        #sc-lyrics.sc-ly-plain .sc-ly-line {
            font-size: 20px;
            color: rgba(255, 255, 255, 0.85);
            cursor: default;
        }

        .sc-ly-note {
            margin-top: 28px;
            font-size: 11px;
            color: rgba(255, 255, 255, 0.35);
        }

        .sc-ly-empty {
            position: absolute;
            inset: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 32px;
            text-align: center;
            font-size: 15px;
            color: rgba(255, 255, 255, 0.45);
        }

        /* 13. Playlist header details + things nobody uses */
        .autoTagger {
            display: none !important;
        }

        /* The cover must sit flush with the bottom of the creator line. A grid item spanning the text rows
           inflates them, so the cover's own box is 0 tall and the picture hangs upward from its bottom edge;
           min-height + align-content keep room for it above. */
        .fullHero__foreground {
            grid-template-rows: auto auto auto 80px !important;
            align-content: end !important;
            min-height: calc(var(--sc-hero-art) + 88px) !important;
        }

        .fullHero__artwork {
            position: relative !important;
            inset: auto !important; /* SoundCloud's own top/right offsets would shift it */
            align-self: end !important;
            height: 0 !important;
            overflow: visible !important;
            border-radius: 0 !important;
            box-shadow: none !important;
        }

        .fullHero__artwork > .listenArtworkWrapper {
            position: absolute !important;
            left: 0 !important;
            bottom: 0 !important;
            width: var(--sc-hero-art) !important;
            height: var(--sc-hero-art) !important;
            border-radius: 8px !important;
            overflow: hidden !important;
            box-shadow: 0 8px 24px rgba(0,0,0,0.5) !important;
        }

        /* your own playlists wrap the cover in an image editor, which collapsed it to 0 height */
        .fullHero__artwork .editImage,
        .fullHero__artwork .editImage__select {
            display: block !important;
            position: static !important;
            width: 100% !important;
            height: 100% !important;
        }

        .fullHero__artwork .imageChooser,
        .fullHero__artwork .editImage__Overlay,
        .fullHero__artwork .editImage__cropper,
        .fullHero__artwork .editImage__error {
            display: none !important;
        }

        /* creator . tracks . length . updated: one centred line */
        .fullHero .soundTitle__username,
        .fullHero__tracksSummary {
            align-self: center !important;
            display: flex !important;
            align-items: center !important;
            height: 24px !important;
            line-height: 24px !important;
        }

        .fullHero__info {
            align-self: center !important;
            display: block !important;
            height: 24px !important;
            line-height: 24px !important;
            white-space: nowrap !important;
        }

        .fullHero__info *,
        .fullHero__info b,
        .fullHero__info strong {
            font-weight: 400 !important;
        }

        .fullHero .soundTitle__username *,
        .fullHero__tracksSummary .genericTrackCount > div,
        .fullHero__info,
        .fullHero__info time,
        .fullHero__info span,
        .fullHero__info a {
            line-height: 24px !important;
        }

        .fullHero__tracksSummary .genericTrackCount {
            align-items: center !important;
        }

        .fullHero .soundTitle__username a {
            display: inline-flex !important;
            align-items: center !important;
            gap: 6px !important;
        }

        .sc-hero-avatar {
            width: 24px;
            height: 24px;
            border-radius: 50%;
            object-fit: cover;
            flex: 0 0 auto;
        }
        .lc-hero-plus {
            width:24px !important;
            height:24px !important;
            flex:0 0 24px !important;
            display:inline-flex !important;
            align-items:center !important;
            justify-content:center !important;
            border-radius:50% !important;
            background:rgba(255,255,255,.10) !important;
            color:#fff !important;
            font-size:19px !important;
            line-height:24px !important;
            font-weight:400 !important;
        }

        /* tabs with nothing behind them (set by updateArtistPage) */
        .profileTabs .g-tabs-item.sc-tab-empty {
            display: none !important;
        }

        /* 13b. SoundCloud's own playlists (/discover/sets/...: "Your Playback", "Made for you", genre charts) use
           another header: no .soundTitle, the cover in a plain div, title and "Made for ..." in
           .fullHero__titleText. Laid out on the same grid as other playlists. */
        .systemPlaylistHero .fullHero__foreground::before {
            content: 'Playlist';
        }

        .systemPlaylistHero .fullHero__artwork > div {
            position: absolute !important;
            left: 0 !important;
            bottom: 0 !important;
            width: var(--sc-hero-art) !important;
            height: var(--sc-hero-art) !important;
            border-radius: 8px !important;
            overflow: hidden !important;
            box-shadow: 0 8px 24px rgba(0,0,0,0.5) !important;
        }

        .systemPlaylistHero .fullHero__titleText,
        .systemPlaylistHero .fullHero__titleText > div,
        .systemPlaylistHero div.fullHero__titleTextLine,
        .systemPlaylistHero div.fullHero__titleTextLine > div {
            display: contents !important;
        }

        .systemPlaylistHero .fullHero__titleTextLineBig {
            grid-column: 3 / -1;
            grid-row: 2;
            display: block !important;
            margin: 4px 0 10px 0 !important;
            padding: 0 !important;
            min-width: 0 !important;
            background: transparent !important;
        }

        .systemPlaylistHero .fullHero__titleTextLineBig,
        .systemPlaylistHero .fullHero__titleTextLineBig .fullHero__titleTextTitle,
        .systemPlaylistHero .fullHero__titleTextText {
            display: inline !important;
            font-size: clamp(40px, 4.6vw, 72px) !important;
            font-weight: 800 !important;
            line-height: 1.05 !important;
            letter-spacing: -0.04em !important;
            color: #ffffff !important;
            background: transparent !important;
            padding: 0 !important;
            overflow-wrap: anywhere !important;
            white-space: normal !important;
        }

        .systemPlaylistHero .fullHero__titleTextLineBig {
            display: block !important;
        }

        /* the "Private" tag and anything else beside the title stays small */
        .systemPlaylistHero .fullHero__titleTextLineBig > :not(.fullHero__titleTextTitle),
        .systemPlaylistHero .fullHero__titleTextTitle > :not(.fullHero__titleTextText) {
            display: inline-block !important;
            font-size: 11px !important;
            letter-spacing: 0.05em !important;
            line-height: 1 !important;
            vertical-align: middle !important;
            margin-left: 12px !important;
        }

        .systemPlaylistHero .fullHero__titleTextLineBig::before,
        .systemPlaylistHero .fullHero__titleTextLineBig::after,
        .systemPlaylistHero .fullHero__titleTextLineSmall::before,
        .systemPlaylistHero .fullHero__titleTextLineSmall::after {
            display: none !important;
        }

        .systemPlaylistHero .fullHero__titleTextLineSmall {
            grid-column: 3;
            grid-row: 3;
            align-self: center !important;
            display: flex !important;
            align-items: center !important;
            gap: 4px !important;
            height: 24px !important;
            margin: 0 !important;
            padding: 0 !important;
            white-space: nowrap !important;
            background: transparent !important;
        }

        .systemPlaylistHero .fullHero__titleTextLineSmall,
        .systemPlaylistHero .fullHero__titleTextLineSmall * {
            font-size: 13px !important;
            font-weight: 600 !important;
            line-height: 24px !important;
            color: var(--sc-accent) !important;
            text-decoration: none !important;
            background: transparent !important;
            padding: 0 !important;
        }

        .systemPlaylistHero .fullHero__titleTextLineSmall a:hover {
            text-decoration: underline !important;
        }

        .systemPlaylistHero .fullHero__titleButton {
            grid-column: 1;
            grid-row: 4;
            align-self: end;
            justify-self: start;
            position: static !important;
            float: none !important;
            width: 56px !important;
            height: 56px !important;
            margin: 0 !important;
            padding: 0 !important;
        }

        .systemPlaylistHero .fullHero__titleButton .sc-button-play {
            width: 56px !important;
            height: 56px !important;
            min-width: 56px !important;
            padding: 0 !important;
            margin: 0 !important;
            border: none !important;
            border-radius: 50% !important;
            background: var(--sc-accent) !important;
            color: #ffffff !important;
            display: flex !important;
            align-items: center !important;
            justify-content: center !important;
            transition: transform 0.1s ease !important;
        }

        .systemPlaylistHero .fullHero__titleButton .sc-button-play:hover {
            transform: scale(1.06);
        }

        .systemPlaylistHero .fullHero__titleButton svg {
            width: 26px !important;
            height: 26px !important;
        }

        /* no "updated" date here: no stray dot either */
        .systemPlaylistHero .fullHero__info:not(:has(*)) {
            display: none !important;
        }

        /* 14. Song page: about + comments */
        .sc-tp-about {
            margin-top: 40px;
            max-width: 900px;
        }

        .sc-tp-about h2,
        .sc-tp-comments h2 {
            margin: 0 0 14px 0;
            font-size: 24px;
            font-weight: 800 !important;
            letter-spacing: -0.02em;
            color: #ffffff;
        }

        .sc-tp-about-text {
            font-size: 14px;
            line-height: 1.6;
            color: #b3b3b3;
            white-space: pre-wrap;
            overflow-wrap: anywhere;
            display: -webkit-box;
            -webkit-box-orient: vertical;
            -webkit-line-clamp: 5;
            overflow: hidden;
        }

        .sc-tp-about.sc-open .sc-tp-about-text {
            display: block;
        }

        .sc-tp-textbtn {
            margin-top: 10px;
            padding: 0;
            border: none;
            background: none;
            color: #ffffff;
            font-size: 13px;
            font-weight: 700 !important;
            cursor: pointer;
        }

        .sc-tp-textbtn:hover {
            text-decoration: underline;
        }

        .sc-tp-comments {
            margin-top: 56px;
            max-width: 900px;
        }

        .sc-tp-comments h2 span {
            margin-left: 8px;
            font-size: 14px;
            font-weight: 400 !important;
            letter-spacing: 0;
            color: #a7a7a7;
        }

        .sc-comment {
            display: grid;
            grid-template-columns: 40px minmax(0, 1fr);
            gap: 12px;
            padding: 12px 0;
            border-bottom: 1px solid rgba(255, 255, 255, 0.06);
        }

        .sc-comment img {
            width: 40px;
            height: 40px;
            border-radius: 50%;
            object-fit: cover;
            background: rgba(255, 255, 255, 0.05);
        }

        .sc-comment-head {
            font-size: 12px;
            color: #a7a7a7;
        }

        .sc-comment-head a {
            font-size: 13px;
            font-weight: 600 !important;
            color: #ffffff;
            text-decoration: none;
        }

        .sc-comment-head a:hover {
            text-decoration: underline;
        }

        .sc-comment-time {
            padding: 1px 6px;
            border: none;
            border-radius: 8px;
            background: rgba(255, 255, 255, 0.1);
            color: #ffffff;
            font-size: 11px;
            cursor: pointer;
        }

        .sc-comment-body {
            margin-top: 4px;
            font-size: 14px;
            line-height: 1.45;
            color: #e6e6e6;
            overflow-wrap: anywhere;
        }

        /* 15. Row details: fixed right-hand columns + play button in the number slot */

        /* Right-hand group is a grid with fixed columns, so plays / like / length never shift when
           SoundCloud re-renders a row (it only creates the like button on hover, and rebuilds the row on play).
           cols: repost | share | copy | more | plays | like | length */
        .trackItem__additional,
        .sc-row-right {
            display: grid !important;
            grid-template-columns: auto auto auto auto 110px 48px 64px !important;
            align-items: center !important;
            gap: 0 !important;
        }

        .trackItem__additional > *,
        .trackItem__additional .sc-button,
        .sc-row-right > * {
            grid-row: 1;
        }

        .trackItem__additional .sc-button-repost   { grid-column: 1; }
        .trackItem__additional .sc-button-share    { grid-column: 2; }
        .trackItem__additional .sc-button-copylink { grid-column: 3; }
        .trackItem__additional .sc-button-more     { grid-column: 4; }
        .trackItem__additional .sc-button-queue    { grid-column: 4; }

        .trackItem__playCount,
        .sc-row-plays {
            grid-column: 5;
        }

        .trackItem__additional .sc-button-like,
        .sc-row-right .sc-tp-btn,
        .sc-row-like-slot {
            grid-column: 6;
            justify-self: end;
        }

        .sc-track-dur,
        .sc-row-dur {
            grid-column: 7;
            justify-self: end;
        }

        /* playlists: "Date added" (kept by LiquidCloud) between plays and the like button */
        .listenDetails__trackList .trackItem__additional,
        .listenDetails__trackList .sc-row-right {
            grid-template-columns: auto auto auto auto 110px 128px 48px 64px !important;
        }

        .listenDetails__trackList .sc-track-added,
        .listenDetails__trackList .sc-row-added {
            grid-column: 6;
            justify-self: start;
            padding-left: 24px;
            font-size: 13px;
            color: #a7a7a7;
            white-space: nowrap;
        }

        .listenDetails__trackList .trackItem__additional .sc-button-like,
        .listenDetails__trackList .sc-row-right .sc-tp-btn,
        .listenDetails__trackList .sc-row-like-slot {
            grid-column: 7;
        }

        .listenDetails__trackList .sc-track-dur,
        .listenDetails__trackList .sc-row-dur {
            grid-column: 8;
        }

        html.sc-phone .listenDetails__trackList .trackItem__additional,
        html.sc-phone .listenDetails__trackList .sc-row-right {
            grid-template-columns: 0 0 0 0 0 0 0 44px !important;
        }

        html.sc-phone .listenDetails__trackList .sc-track-added,
        html.sc-phone .listenDetails__trackList .sc-row-added {
            display: none !important;
        }

        /* Settings > Listening */
        .sc-listen-split {
            margin: 0 0 6px;
            font-size: 12px;
            color: rgba(255, 255, 255, 0.55);
        }

        .sc-listen-summary {
            margin: 6px 0 4px;
            font-size: 15px;
            font-weight: 700;
            color: #ffffff;
        }

        .sc-listen-row {
            display: grid;
            grid-template-columns: 22px minmax(0, 1fr) auto;
            align-items: center;
            gap: 8px;
            padding: 5px 0;
            font-size: 12px;
            color: #a7a7a7;
        }

        .sc-listen-num {
            text-align: right;
            font-variant-numeric: tabular-nums;
        }

        .sc-listen-name {
            min-width: 0;
        }

        .sc-listen-name > * {
            display: block;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .sc-listen-name a {
            font-size: 13px;
            color: #ffffff;
            text-decoration: none;
        }

        .sc-listen-name a:hover {
            text-decoration: underline;
        }

        .sc-listen-count {
            white-space: nowrap;
            font-variant-numeric: tabular-nums;
        }

        .sc-listen-buttons {
            margin-top: 10px;
        }

        /* play / pause lives where the track number is (Spotify style), not on the cover */
        .trackItem {
            position: relative !important;
        }

        .trackItem__image {
            position: static !important;
        }

        .trackItem__play {
            position: absolute !important;
            left: 12px !important;
            top: 50% !important;
            width: 24px !important;
            height: 24px !important;
            margin: 0 !important;
            transform: translateY(-50%) !important;
            display: none !important;
            align-items: center !important;
            justify-content: center !important;
            background: transparent !important;
            opacity: 1 !important;
        }

        .trackItem:hover .trackItem__play,
        .trackItem.active .trackItem__play {
            display: flex !important;
        }

        .trackItem:hover .trackItem__number,
        .trackItem.active .trackItem__number {
            visibility: hidden !important;
        }

        .trackItem__play .sc-button-play {
            width: 24px !important;
            height: 24px !important;
            min-width: 24px !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
            border-radius: 0 !important;
            background: transparent !important;
            box-shadow: none !important;
            color: #ffffff !important;
        }

        .trackItem.active .trackItem__play .sc-button-play {
            color: var(--sc-accent) !important;
        }

        .trackItem__play .sc-button-play svg {
            width: 16px !important;
            height: 16px !important;
        }

        .sc-tp-row .sc-tp-num {
            position: relative;
        }

        .sc-num-icon {
            display: none;
            color: #ffffff;
        }

        .sc-num-icon svg {
            width: 16px;
            height: 16px;
            vertical-align: middle;
        }

        .sc-tp-row:hover .sc-num-icon,
        .sc-tp-row.sc-playing .sc-num-icon {
            display: inline;
        }

        .sc-tp-row:hover .sc-num-text,
        .sc-tp-row.sc-playing .sc-num-text {
            display: none;
        }

        .sc-tp-row.sc-playing .sc-num-icon {
            color: var(--sc-accent);
        }

        /* 16. Player bar: queue button alignment + inline volume slider */
        .playControls .playbackSoundBadge__like,
        .playControls .playbackSoundBadge__avatar,
        .playControls .playbackSoundBadge__titleContextContainer {
            align-self: center !important;
        }

        .playControls .playbackSoundBadge__showQueue {
            align-self: center !important;
            position: relative !important;
            top: 0 !important;
            margin: 0 !important;
            vertical-align: middle !important;
        }

        .playControls__volume {
            gap: 6px;
        }

        .playControls .volume {
            position: static !important;
            display: flex !important;
            align-items: center !important;
            width: auto !important;
            height: auto !important;
        }

        /* SoundCloud's vertical pop-up stays in the page (our slider drives it) but is never shown */
        .playControls .volume__sliderWrapper {
            display: block !important;
            position: absolute !important;
            left: 0 !important;
            bottom: 40px !important;
            top: auto !important;
            width: 20px !important;
            height: 100px !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
            opacity: 0 !important;
            transform: none !important;
            pointer-events: none !important;
        }

        .sc-vol {
            width: 84px;
            height: 24px;
            display: flex;
            align-items: center;
            cursor: pointer;
            touch-action: none;
        }

        .sc-vol-track {
            position: relative;
            width: 100%;
            height: 4px;
            border-radius: 2px;
            background: rgba(255, 255, 255, 0.15);
        }

        .sc-vol-fill {
            position: absolute;
            left: 0;
            top: 0;
            height: 100%;
            border-radius: 2px;
            background: var(--sc-accent);
        }

        .sc-vol-knob {
            position: absolute;
            top: 50%;
            width: 12px;
            height: 12px;
            border-radius: 50%;
            background: #ffffff;
            transform: translate(-50%, -50%);
            box-shadow: 0 2px 6px rgba(0,0,0,0.5);
            opacity: 0;
            transition: opacity 0.15s ease;
        }

        .sc-vol:hover .sc-vol-knob,
        .sc-vol.sc-dragging .sc-vol-knob {
            opacity: 1;
        }

        /* 17. Your own profile: SoundCloud's edit layers */
        /* a transparent "edit header image" layer covers the whole page and swallows every click under it */
        .profileHeader__edit {
            display: none !important;
        }

        /* the avatar editor draws a square tinted overlay behind the round picture */
        body.sc-artist .profileHeaderInfo__avatar .editImage,
        body.sc-artist .profileHeaderInfo__avatar .editImage__select {
            display: block !important;
            width: 100% !important;
            height: 100% !important;
            border-radius: 50% !important;
            overflow: hidden !important;
            background: transparent !important;
        }

        body.sc-artist .profileHeaderInfo__avatar .editImage__Overlay,
        body.sc-artist .profileHeaderInfo__avatar .editImage__cropper,
        body.sc-artist .profileHeaderInfo__avatar .editImage__error,
        body.sc-artist .profileHeaderInfo__avatar .imageChooser,
        body.sc-artist .profileHeaderInfo__avatar .imageEditDropdownButton,
        body.sc-artist .profileHeaderInfo__avatar .editImage__button {
            display: none !important;
        }

        body.sc-artist .profileHeaderInfo__avatar .image {
            background: transparent !important;
        }

        .profileTabs .g-tabs-item:has(> a[href$="/vinyl-store"]) {
            display: none !important;
        }

        /* 18. Tile shelves (Discover, Library): horizontal rows of 180px tiles with title + subtitle */
        .modularHomeHeading__title {
            margin: 0 0 8px 0 !important;
            padding: 0 !important;
            border: none !important;
            font-size: 32px !important;
            font-weight: 800 !important;
            letter-spacing: -0.03em !important;
            color: #ffffff !important;
        }

        .mixedSelectionModule__title,
        .mixedSelectionModule__titleText {
            margin: 0 !important;
            padding: 0 !important;
            font-size: 22px !important;
            font-weight: 800 !important;
            letter-spacing: -0.02em !important;
            color: #ffffff !important;
        }

        .mixedSelectionModule {
            margin: 0 0 36px 0 !important;
            padding: 0 !important;
            border: none !important;
        }

        .mixedSelectionModule__title {
            margin-bottom: 14px !important;
        }

        .mixedModularHome__item {
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
        }

        .tileGallery {
            position: relative !important;
            width: 100% !important;
            height: auto !important;
            margin: 0 !important;
            padding: 0 !important;
        }

        .tileGallery,
        .tileGallery__slider,
        .tileGallery__sliderPanelSlide {
            max-height: none !important;
            min-height: 0 !important;
        }

        .tileGallery__slider {
            width: 100% !important;
            height: auto !important;
            margin: 0 !important;
            padding: 0 !important;
            overflow-x: auto !important;
            overflow-y: hidden !important;
            scrollbar-width: none;
            scroll-behavior: smooth;
        }

        .tileGallery__slider::-webkit-scrollbar {
            display: none;
        }

        .tileGallery__sliderPeekContainer,
        .tileGallery__sliderPanel {
            width: max-content !important;
            height: auto !important;
            margin: 0 !important;
            padding: 0 !important;
            transform: none !important;
        }

        .tileGallery__sliderPanel {
            display: flex !important;
            gap: 20px !important;
        }

        .tileGallery__sliderPanelSlide {
            flex: 0 0 180px !important;
            width: 180px !important;
            height: auto !important;
            margin: 0 !important;
            padding: 0 !important;
        }

        .tileGallery .playableTile {
            display: block !important;
            width: 180px !important;
            height: auto !important;
            margin: 0 !important;
            padding: 0 !important;
        }

        .tileGallery .playableTile__artwork {
            position: relative !important;
            width: 180px !important;
            height: 180px !important;
            margin: 0 !important;
            padding: 0 !important; /* SoundCloud makes it square with padding-bottom:100%, doubling the height */
            box-sizing: border-box !important;
            border-radius: 8px !important;
            overflow: hidden !important;
            box-shadow: 0 8px 24px rgba(0,0,0,0.45) !important;
        }

        .tileGallery .playableTile__imageOverlay {
            display: none !important;
        }

        .tileGallery .playableTile__artworkLink,
        .tileGallery .playableTile__image,
        .tileGallery .playableTile__image .image,
        .tileGallery .playableTile__image span.sc-artwork {
            display: block !important;
            width: 100% !important;
            height: 100% !important;
            border-radius: 8px !important;
        }

        .tileGallery .playableTile__description {
            display: block !important;
            width: 100% !important;
            margin: 10px 0 0 0 !important;
            padding: 0 !important;
        }

        .tileGallery .playableTile__mainHeading,
        .tileGallery .playableTile__heading {
            display: block !important;
            font-size: 14px !important;
            font-weight: 600 !important;
            line-height: 1.4 !important;
            color: #ffffff !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
        }

        .tileGallery .playableTile__usernameHeadingContainer,
        .tileGallery .playableTile__usernameHeading,
        .tileGallery .playableTile__releaseData {
            font-size: 13px !important;
            line-height: 1.4 !important;
            color: #b3b3b3 !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
        }

        .tileGallery .playableTile__usernameHeadingContainer {
            display: block !important;
            margin: 2px 0 0 0 !important;
        }

        .tileGallery .playableTile__actions {
            display: none !important;
        }

        /* accent play button in the cover's corner on hover */
        .tileGallery .playableTile__playButton {
            position: absolute !important;
            inset: auto 8px 8px auto !important;
            width: 44px !important;
            height: 44px !important;
            margin: 0 !important;
            transform: translateY(6px) !important;
            opacity: 0 !important;
            transition: opacity 0.2s ease, transform 0.2s ease !important;
        }

        .tileGallery .playableTile:hover .playableTile__playButton,
        .tileGallery .playableTile.m-playing .playableTile__playButton {
            opacity: 1 !important;
            transform: none !important;
        }

        .tileGallery .playableTile__playButton .sc-button-play {
            display: block !important;
            width: 44px !important;
            height: 44px !important;
            min-width: 44px !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
            border-radius: 50% !important;
            background: var(--sc-accent) !important;
            color: #ffffff !important;
            box-shadow: 0 6px 16px rgba(0,0,0,0.5) !important;
        }

        .tileGallery .playableTile__playButton svg {
            width: 22px !important;
            height: 22px !important;
        }

        /* shelf arrows: shown on hover, scroll the row (see setupShelfArrows) */
        .tileGallery__sliderPeek {
            position: absolute !important;
            top: 68px !important;
            width: 44px !important;
            height: 44px !important;
            margin: 0 !important;
            padding: 0 !important;
            background: none !important;
            opacity: 0;
            transition: opacity 0.2s ease;
            z-index: 2;
        }

        .tileGallery:hover .tileGallery__sliderPeek {
            opacity: 1;
        }

        .tileGallery__sliderPeekForward  { right: 4px !important; left: auto !important; }
        .tileGallery__sliderPeekBackward { left: 4px !important; right: auto !important; }

        .tileGallery__sliderButton {
            display: flex !important;
            align-items: center !important;
            justify-content: center !important;
            width: 44px !important;
            height: 44px !important;
            margin: 0 !important;
            padding: 0 !important;
            border: 1px solid rgba(255, 255, 255, 0.1) !important;
            border-radius: 50% !important;
            background: rgba(18, 18, 18, 0.9) !important;
            color: #ffffff !important;
            box-shadow: 0 6px 16px rgba(0,0,0,0.5) !important;
            visibility: visible !important;
            opacity: 1 !important;
        }

        /* 19. Search: title, filter pills, then results as a two-column grid of compact cards */
        .l-search {
            display: flex !important;
            flex-direction: column !important;
            padding: 16px 8px 0 8px !important;
        }

        .l-search .l-fixed-top,
        .l-search .l-fixed-left,
        .l-search .l-main {
            position: static !important;
            width: 100% !important;
            height: auto !important;
            margin: 0 !important;
            padding: 0 !important;
            float: none !important;
            overflow: visible !important;
            background: transparent !important;
            border: none !important;
        }

        .l-search .searchTitle,
        .l-search .searchTitle__text {
            position: static !important;
            width: 100% !important;
            margin: 0 !important;
            padding: 0 !important;
            background: transparent !important;
            border: none !important;
        }

        .l-search .searchTitle__text,
        .l-search .searchTitle__textContent {
            font-size: 36px !important;
            font-weight: 800 !important;
            line-height: 1.1 !important;
            letter-spacing: -0.03em !important;
            color: #ffffff !important;
        }

        .l-search .searchOptions,
        .l-search .searchOptions__scrollable,
        .l-search .searchOptions__scrollableInner,
        .l-search .searchOptions__container {
            position: static !important;
            width: 100% !important;
            height: auto !important;
            margin: 0 !important;
            padding: 0 !important;
            overflow: visible !important;
            background: transparent !important;
            border: none !important;
        }

        .l-search .searchOptions__navigation {
            display: flex !important;
            flex-wrap: wrap !important;
            gap: 8px !important;
            margin: 18px 0 28px 0 !important;
            padding: 0 !important;
        }

        .l-search .searchOptions__navigationItem {
            flex: 0 0 auto !important;
            width: auto !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
            background: transparent !important;
        }

        .l-search .searchOptions__navigation-high_tier {
            display: none !important;
        }

        .l-search .searchOptions__navigationLink {
            display: block !important;
            padding: 7px 16px !important;
            border-radius: 16px !important;
            background: rgba(255, 255, 255, 0.08) !important;
            font-size: 13px !important;
            line-height: 1.3 !important;
            color: #ffffff !important;
            text-decoration: none !important;
            transition: background 0.2s ease !important;
        }

        .l-search .searchOptions__navigationLink:hover {
            background: rgba(255, 255, 255, 0.14) !important;
        }

        .l-search .searchOptions__navigationItem.active .searchOptions__navigationLink {
            background: var(--sc-accent) !important;
            color: #ffffff !important;
        }

        /* legal links: moved under the results by moveSearchFooter(); hidden until then */
        .l-search .searchOptions__footer {
            display: none !important;
        }

        .sc-search-footer {
            margin: 48px 0 0 0;
            padding: 16px 0 0 0;
            border-top: 1px solid rgba(255, 255, 255, 0.08);
            font-size: 11px;
            line-height: 1.8;
            color: rgba(255, 255, 255, 0.35);
        }

        .sc-search-footer a {
            color: rgba(255, 255, 255, 0.45) !important;
            text-decoration: none !important;
        }

        .sc-search-footer a:hover {
            color: #ffffff !important;
        }

        .sc-search-footer .localeSelector,
        .sc-search-footer [class*="locale" i],
        .sc-search-footer [class*="language" i] {
            display: none !important;
        }

        .l-search .searchList .lazyLoadingList__list {
            display: grid !important;
            grid-template-columns: repeat(auto-fill, minmax(420px, 1fr)) !important;
            gap: 12px !important;
            margin: 0 !important;
            padding: 0 !important;
        }

        /* "Found 500+ playlists, ..." line: its own full-width row above the cards */
        .l-search .searchList .lazyLoadingList__list > :not(.searchList__item) {
            grid-column: 1 / -1 !important;
            margin: 0 !important;
            padding: 0 !important;
            text-align: left !important;
            font-size: 13px !important;
            color: #a7a7a7 !important;
        }

        .l-search .searchList__item {
            min-width: 0 !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
        }

        .l-search .searchList__item:not(:has(.sound, .userItem)) {
            display: none !important;
        }

        .l-search .searchItem {
            height: 100%;
        }

        /* one card: [cover 72] [label / title / meta] [play or follow] */
        .l-search .searchItem .sound,
        .l-search .searchItem .userItem {
            position: relative !important;
            display: block !important;
            height: 100% !important;
            min-height: 96px !important;
            margin: 0 !important;
            padding: 12px !important;
            box-sizing: border-box !important;
            border: 1px solid rgba(255, 255, 255, 0.06) !important;
            border-radius: 14px !important;
            background: rgba(255, 255, 255, 0.04) !important;
            transition: background 0.2s ease, border-color 0.2s ease !important;
        }

        .l-search .searchItem .sound:hover,
        .l-search .searchItem .userItem:hover {
            background: rgba(255, 255, 255, 0.09) !important;
            border-color: rgba(255, 255, 255, 0.12) !important;
        }

        .l-search .searchItem .sound__body {
            display: grid !important;
            grid-template-columns: 72px minmax(0, 1fr) 44px !important;
            grid-template-rows: auto auto auto !important;
            column-gap: 14px !important;
            align-items: center !important;
            align-content: center !important;
            min-height: 72px !important;
            margin: 0 !important;
            padding: 0 !important;
        }

        .l-search .searchItem .sound__body::before {
            content: 'Track';
            grid-column: 2;
            grid-row: 1;
            align-self: end;
            font-size: 11px;
            font-weight: 600 !important;
            letter-spacing: 0.06em;
            text-transform: uppercase;
            color: var(--sc-accent);
        }

        .l-search .searchItem .sound.playlist .sound__body::before {
            content: 'Playlist';
        }

        .l-search .searchItem .sound__artwork {
            grid-column: 1;
            grid-row: 1 / 4;
            align-self: center;
            width: 72px !important;
            height: 72px !important;
            margin: 0 !important;
            border-radius: 8px !important;
            overflow: hidden !important;
            box-shadow: 0 4px 14px rgba(0,0,0,0.4) !important;
        }

        .l-search .searchItem .soundTitle__title {
            grid-column: 2;
            grid-row: 2;
            display: block !important;
            margin: 2px 0 !important;
            white-space: nowrap !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
        }

        .l-search .searchItem .soundTitle__title,
        .l-search .searchItem .soundTitle__title span {
            font-size: 16px !important;
            font-weight: 700 !important;
            line-height: 1.3 !important;
            letter-spacing: -0.01em !important;
            color: #ffffff !important;
        }

        .l-search .searchItem .soundTitle__username {
            grid-column: 2;
            grid-row: 3;
            align-self: start;
            min-width: 0 !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
        }

        .l-search .searchItem .soundTitle__username,
        .l-search .searchItem .soundTitle__username * {
            font-size: 13px !important;
            font-weight: 400 !important;
            color: #b3b3b3 !important;
        }

        .l-search .searchItem .soundTitle__uploadTime,
        .l-search .searchItem .soundTitle__tagContainer,
        .l-search .searchItem .sound__soundStats,
        .l-search .searchItem .sound__trackList,
        .l-search .searchItem .soundActions,
        .l-search .searchItem .sound__footer > *:not(.sound__soundActions):not(.sound__footerRight) {
            display: none !important;
        }

        .l-search .searchItem .soundTitle__playButton {
            grid-column: 3;
            grid-row: 1 / 4;
            align-self: center;
            justify-self: end;
            opacity: 0;
            transition: opacity 0.2s ease;
        }

        .l-search .searchItem .sound:hover .soundTitle__playButton,
        .l-search .searchItem .sound.playing .soundTitle__playButton {
            opacity: 1;
        }

        .l-search .searchItem .soundTitle__playButton .sc-button-play,
        .l-search .searchItem .soundTitle__playButton a {
            width: 44px !important;
            height: 44px !important;
            min-width: 44px !important;
        }

        .l-search .searchItem .soundTitle__playButton svg {
            width: 20px !important;
            height: 20px !important;
        }

        /* people */
        .l-search .searchItem .userItem {
            display: grid !important;
            grid-template-columns: 72px minmax(0, 1fr) auto !important;
            column-gap: 14px !important;
            align-items: center !important;
        }

        .l-search .userItem__coverArt,
        .l-search .userItem__coverArt .image,
        .l-search .userItem__coverArt span.sc-artwork {
            width: 72px !important;
            height: 72px !important;
            margin: 0 !important;
            border-radius: 50% !important;
        }

        .l-search .userItem .sc-media-content {
            min-width: 0 !important;
            margin: 0 !important;
            padding: 0 !important;
        }

        .l-search .userItem .sc-media-content::before {
            content: 'Artist';
            display: block;
            font-size: 11px;
            font-weight: 600 !important;
            letter-spacing: 0.06em;
            text-transform: uppercase;
            color: var(--sc-accent);
        }

        .l-search .userItem__title,
        .l-search .userItem__title a {
            margin: 2px 0 !important;
            font-size: 16px !important;
            font-weight: 700 !important;
            color: #ffffff !important;
        }

        .l-search .userItem__details {
            display: none !important;
        }

        .l-search .userItem__stats,
        .l-search .userItem__stats * {
            margin: 0 !important;
            font-size: 13px !important;
            color: #b3b3b3 !important;
        }

        .l-search .userItem__actions .sc-button {
            height: 32px !important;
            padding: 0 16px !important;
            border: 1px solid rgba(255, 255, 255, 0.45) !important;
            border-radius: 16px !important;
            background: transparent !important;
            color: #ffffff !important;
            font-size: 13px !important;
        }

        .l-search .userItem__actions .sc-button > div {
            display: none !important;
        }

        .l-search .userItem__actions .sc-button .sc-button-label {
            font-weight: 700 !important;
            color: #ffffff !important;
        }

        /* 20. Fullscreen lyrics. Options are data-* attributes and CSS variables on #sc-ly-full,
               written by applyLyfSettings() from the settings panel. */
        .sc-ly-body {
            position: absolute;
            inset: 0;
        }

        .sc-ly-fs-btn {
            position: absolute;
            right: 12px;
            bottom: 12px;
            width: 36px;
            height: 36px;
            padding: 0;
            border: none;
            border-radius: 50%;
            background: rgba(255, 255, 255, 0.08);
            color: #ffffff;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            z-index: 2;
            transition: background 0.2s ease;
        }

        .sc-ly-fs-btn:hover {
            background: rgba(255, 255, 255, 0.18);
        }

        .sc-ly-fs-btn svg {
            width: 18px;
            height: 18px;
        }

        #sc-ly-full {
            --lyf-brightness: 0.45;
            --lyf-art: 1;
            --lyf-lyric: 1;
            --lyf-text: 1;
            --lyf-spin: 60s;
            /* drawn at (viewport x zoom) and scaled back by 1/zoom, so nothing in here changes with page zoom.
               --lyf-vh / --lyf-vw are the zoom-independent replacements for vh / vw used throughout. */
            --lyf-zoom: 1;
            --lyf-vh: calc(1vh * var(--lyf-zoom));
            --lyf-vw: calc(1vw * var(--lyf-zoom));
            position: fixed;
            top: 0;
            left: 0;
            width: calc(100vw * var(--lyf-zoom));
            height: calc(100vh * var(--lyf-zoom));
            transform: scale(calc(1 / var(--lyf-zoom)));
            transform-origin: 0 0;
            z-index: 999990; /* under the lifted player bar, over everything else */
            display: none;
            background: #050505;
            overflow: hidden;
        }

        #sc-ly-full.sc-open {
            display: block;
        }

        /* keep the player bar usable on top of the fullscreen view: it lives inside #app, so lift #app
           above the overlay and hide everything in it except the bar */
        body.sc-lyf-open #app {
            z-index: 999995 !important;
            pointer-events: none !important;
            overflow: visible !important;
        }

        body.sc-lyf-open #app > *:not(.playControls) {
            opacity: 0 !important; /* not display:none, so the page keeps its scroll position */
        }

        /* player bar: always / on hover / off */
        body.sc-lyf-open[data-lyf-bar="off"] #app div.playControls {
            display: none !important;
        }

        /* background: a square big enough to still cover the screen while it rotates */
        .sc-lyf-bg {
            position: absolute;
            left: 50%;
            top: 50%;
            width: max(calc(var(--lyf-vw) * 170), calc(var(--lyf-vh) * 170));
            height: max(calc(var(--lyf-vw) * 170), calc(var(--lyf-vh) * 170));
            margin: calc(max(calc(var(--lyf-vw) * 170), calc(var(--lyf-vh) * 170)) / -2) 0 0 calc(max(calc(var(--lyf-vw) * 170), calc(var(--lyf-vh) * 170)) / -2);
            background-size: cover;
            background-position: center;
            filter: blur(70px) saturate(1.3) brightness(var(--lyf-brightness));
            transition: background-image 0.6s ease;
        }

        @keyframes sc-lyf-spin {
            to { transform: rotate(360deg); }
        }

        #sc-ly-full[data-rotate="on"] .sc-lyf-bg {
            animation: sc-lyf-spin var(--lyf-spin) linear infinite;
            animation-play-state: paused;
        }

        #sc-ly-full[data-rotate="on"].sc-playing .sc-lyf-bg {
            animation-play-state: running;
        }

        .sc-lyf-stage {
            position: absolute;
            inset: 0 0 120px 0;
            display: grid;
            grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
            align-items: center;
            gap: calc(var(--lyf-vw) * 6);
            padding: calc(var(--lyf-vh) * 8) calc(var(--lyf-vw) * 8) 0 calc(var(--lyf-vw) * 8);
            box-sizing: border-box;
        }

        body[data-lyf-bar="off"] .sc-lyf-stage,
        body[data-lyf-bar="hover"] .sc-lyf-stage {
            inset: 0;
            padding-bottom: calc(var(--lyf-vh) * 8);
        }

        .sc-lyf-art {
            justify-self: end;
            width: calc(min(calc(var(--lyf-vh) * 46), 520px) * var(--lyf-art));
            max-width: 100%;
        }

        .sc-lyf-cover {
            position: relative;
        }

        .sc-lyf-cover img {
            display: block;
            width: 100%;
            aspect-ratio: 1 / 1;
            border-radius: 14px;
            object-fit: cover;
            box-shadow: 0 30px 80px rgba(0,0,0,0.6);
        }

        .sc-lyf-title {
            margin-top: 22px;
            font-size: calc(28px * var(--lyf-text));
            font-weight: 800 !important;
            line-height: 1.15;
            letter-spacing: -0.02em;
            color: #ffffff;
            overflow-wrap: anywhere;
        }

        .sc-lyf-artist {
            margin-top: 4px;
            font-size: calc(16px * var(--lyf-text));
            color: rgba(255, 255, 255, 0.7);
        }

        #sc-ly-full[data-show-title="off"] .sc-lyf-title,
        #sc-ly-full[data-show-artist="off"] .sc-lyf-artist {
            display: none;
        }

        #sc-ly-full[data-show-title="off"] .sc-lyf-artist {
            margin-top: 22px;
        }

        #sc-ly-full[data-text-align="left"] .sc-lyf-title,
        #sc-ly-full[data-text-align="left"] .sc-lyf-artist { text-align: left; }
        #sc-ly-full[data-text-align="center"] .sc-lyf-title,
        #sc-ly-full[data-text-align="center"] .sc-lyf-artist { text-align: center; }
        #sc-ly-full[data-text-align="right"] .sc-lyf-title,
        #sc-ly-full[data-text-align="right"] .sc-lyf-artist { text-align: right; }

        .sc-lyf-lyrics {
            position: relative;
            height: 100%;
            min-height: 0;
        }

        .sc-lyf-lyrics .sc-ly-scroll {
            padding: calc(var(--lyf-vh) * 36) 0 calc(var(--lyf-vh) * 40) 0;
        }

        .sc-lyf-lyrics .sc-ly-line {
            font-size: calc(clamp(26px, calc(var(--lyf-vw) * 2.6), 44px) * var(--lyf-lyric));
            margin-bottom: 20px;
        }

        .sc-lyf-lyrics.sc-ly-plain .sc-ly-scroll {
            padding: calc(var(--lyf-vh) * 8) 0 calc(var(--lyf-vh) * 20) 0;
        }

        .sc-lyf-lyrics.sc-ly-plain .sc-ly-line {
            font-size: calc(22px * var(--lyf-lyric));
            color: rgba(255, 255, 255, 0.85);
            cursor: default;
        }

        /* lyrics position */
        #sc-ly-full[data-layout="left"] .sc-lyf-art { order: 2; justify-self: start; }
        #sc-ly-full[data-layout="left"] .sc-lyf-lyrics { order: 1; }

        #sc-ly-full[data-layout="below"] .sc-lyf-stage {
            grid-template-columns: minmax(0, 1fr);
            grid-template-rows: auto minmax(0, 1fr);
            justify-items: center;
            gap: calc(var(--lyf-vh) * 3);
            padding-top: calc(var(--lyf-vh) * 6);
        }

        #sc-ly-full[data-layout="below"] .sc-lyf-art {
            justify-self: center;
            width: calc(min(calc(var(--lyf-vh) * 30), 340px) * var(--lyf-art));
        }

        #sc-ly-full[data-layout="below"] .sc-lyf-lyrics {
            width: min(900px, 100%);
            text-align: center;
        }

        #sc-ly-full[data-layout="below"] .sc-lyf-lyrics .sc-ly-scroll {
            padding-top: calc(var(--lyf-vh) * 12);
        }

        /* one half hidden (by choice, or because no lyrics were found): the other is centred */
        #sc-ly-full[data-art="off"] .sc-lyf-art,
        #sc-ly-full[data-lyrics="off"] .sc-lyf-lyrics,
        #sc-ly-full[data-nolyrics="on"] .sc-lyf-lyrics {
            display: none;
        }

        #sc-ly-full[data-art="off"] .sc-lyf-stage,
        #sc-ly-full[data-lyrics="off"] .sc-lyf-stage,
        #sc-ly-full[data-nolyrics="on"] .sc-lyf-stage {
            grid-template-columns: minmax(0, 1fr);
            grid-template-rows: minmax(0, 1fr);
            justify-items: center;
        }

        #sc-ly-full[data-art="off"] .sc-lyf-lyrics {
            width: min(1000px, 100%);
        }

        #sc-ly-full[data-lyrics="off"] .sc-lyf-art,
        #sc-ly-full[data-nolyrics="on"] .sc-lyf-art {
            justify-self: center;
            width: calc(min(calc(var(--lyf-vh) * 56), 640px) * var(--lyf-art));
        }

        /* volume bar (vertical). Placed next to the cover or at a screen edge by placeLyfVolume() */
        .sc-lyf-vol {
            position: absolute;
            top: 50%;
            width: 36px;
            height: min(260px, calc(var(--lyf-vh) * 40));
            transform: translateY(-50%);
            display: flex;
            justify-content: center;
            cursor: pointer;
            touch-action: none;
            z-index: 2;
            transition: opacity 0.25s ease;
        }

        .sc-lyf-vol[data-pos="cover-left"]   { left: -52px; }
        .sc-lyf-vol[data-pos="cover-right"]  { right: -52px; }
        .sc-lyf-vol[data-pos="screen-left"]  { left: 28px; }
        .sc-lyf-vol[data-pos="screen-right"] { right: 28px; }

        .sc-lyf-vol-track {
            position: relative;
            width: 5px;
            height: 100%;
            border-radius: 3px;
            background: rgba(255, 255, 255, 0.2);
        }

        .sc-lyf-vol-fill {
            position: absolute;
            left: 0;
            bottom: 0;
            width: 100%;
            border-radius: 3px;
            background: var(--sc-accent);
        }

        .sc-lyf-vol-knob {
            position: absolute;
            left: 50%;
            width: 14px;
            height: 14px;
            border-radius: 50%;
            background: #ffffff;
            transform: translate(-50%, 50%);
            box-shadow: 0 2px 6px rgba(0,0,0,0.5);
        }

        #sc-ly-full[data-vol="off"] .sc-lyf-vol {
            display: none;
        }

        #sc-ly-full[data-vol="hover"] .sc-lyf-vol {
            opacity: 0;
        }

        #sc-ly-full[data-vol="hover"] .sc-lyf-vol:hover,
        #sc-ly-full[data-vol="hover"] .sc-lyf-vol.sc-dragging {
            opacity: 1;
        }

        .sc-lyf-top {
            position: absolute;
            top: 20px;
            right: 24px;
            display: flex;
            gap: 10px;
            z-index: 4;
        }

        .sc-lyf-top button {
            width: 40px;
            height: 40px;
            padding: 0;
            border: none;
            border-radius: 50%;
            background: rgba(255, 255, 255, 0.1);
            color: #ffffff;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: background 0.2s ease;
        }

        .sc-lyf-top button:hover {
            background: rgba(255, 255, 255, 0.2);
        }

        .sc-lyf-top svg {
            width: 20px;
            height: 20px;
        }

        .sc-lyf-settings {
            position: absolute;
            top: 72px;
            right: 24px;
            width: 360px;
            max-height: calc(calc(var(--lyf-vh) * 100) - 200px);
            padding: 18px;
            box-sizing: border-box;
            overflow-y: auto;
            scrollbar-width: thin;
            scrollbar-color: rgba(255, 255, 255, 0.25) transparent;
            border: 1px solid rgba(255, 255, 255, 0.1);
            border-radius: 16px;
            background: rgba(18, 18, 18, 0.92);
            backdrop-filter: blur(30px);
            -webkit-backdrop-filter: blur(30px);
            box-shadow: 0 16px 40px rgba(0,0,0,0.6);
            display: none;
            z-index: 4;
        }

        .sc-lyf-settings.sc-open {
            display: block;
        }

        .sc-lyf-settings h3 {
            margin: 18px 0 12px 0;
            padding-top: 14px;
            border-top: 1px solid rgba(255, 255, 255, 0.08);
            font-size: 11px;
            font-weight: 700 !important;
            letter-spacing: 0.08em;
            text-transform: uppercase;
            color: rgba(255, 255, 255, 0.55);
        }

        .sc-lyf-settings h3:first-child {
            margin-top: 0;
            padding-top: 0;
            border-top: none;
        }

        .sc-lyf-set {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            margin-bottom: 12px;
            font-size: 13px;
            color: #e6e6e6;
        }

        .sc-lyf-set.sc-stack {
            flex-direction: column;
            align-items: stretch;
            gap: 6px;
        }

        .sc-lyf-switch {
            position: relative;
            width: 38px;
            height: 22px;
            padding: 0;
            border: none;
            border-radius: 11px;
            background: rgba(255, 255, 255, 0.2);
            cursor: pointer;
            transition: background 0.2s ease;
            flex: 0 0 auto;
        }

        .sc-lyf-switch::after {
            content: '';
            position: absolute;
            top: 3px;
            left: 3px;
            width: 16px;
            height: 16px;
            border-radius: 50%;
            background: #ffffff;
            transition: transform 0.2s ease;
        }

        .sc-lyf-switch.sc-on {
            background: var(--sc-accent);
        }

        .sc-lyf-switch.sc-on::after {
            transform: translateX(16px);
        }

        .sc-lyf-seg {
            display: flex;
            gap: 4px;
            padding: 3px;
            border-radius: 10px;
            background: rgba(255, 255, 255, 0.08);
        }

        .sc-lyf-seg button {
            flex: 1 1 auto;
            padding: 5px 9px;
            border: none;
            border-radius: 8px;
            background: transparent;
            color: #e6e6e6;
            font-size: 12px;
            white-space: nowrap;
            cursor: pointer;
        }

        .sc-lyf-seg button.sc-on {
            background: var(--sc-accent);
            color: #ffffff;
        }

        /* drawn by hand: SoundCloud's global input styles break the browser's default range look */
        .sc-lyf-set input[type="range"] {
            -webkit-appearance: none !important;
            appearance: none !important;
            width: 150px !important;
            height: 4px !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
            border-radius: 2px !important;
            background: rgba(255, 255, 255, 0.2) !important;
            box-shadow: none !important;
            outline: none !important;
            cursor: pointer;
        }

        .sc-lyf-set input[type="range"]::-webkit-slider-thumb {
            -webkit-appearance: none;
            appearance: none;
            width: 14px;
            height: 14px;
            border: none;
            border-radius: 50%;
            background: #ffffff;
            box-shadow: 0 2px 6px rgba(0,0,0,0.5);
            cursor: pointer;
        }

        .sc-lyf-reset {
            width: 100%;
            margin-top: 6px;
            padding: 8px 0;
            border: 1px solid rgba(255, 255, 255, 0.15);
            border-radius: 10px;
            background: transparent;
            color: #e6e6e6;
            font-size: 12px;
            cursor: pointer;
        }

        .sc-lyf-reset:hover {
            background: rgba(255, 255, 255, 0.08);
        }

        .sc-lyf-offset {
            display: flex;
            align-items: center;
            gap: 6px;
            flex: 0 0 auto;
        }

        .sc-lyf-offset-label {
            min-width: 0;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .sc-lyf-offset button {
            width: 28px;
            height: 28px;
            padding: 0;
            border: none;
            border-radius: 50%;
            background: rgba(255, 255, 255, 0.1);
            color: #ffffff;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
        }

        .sc-lyf-offset button:hover {
            background: var(--sc-accent);
        }

        .sc-lyf-offset button svg {
            width: 14px;
            height: 14px;
        }

        .sc-lyf-offset input {
            width: 58px !important;
            height: 28px !important;
            margin: 0 !important;
            padding: 0 4px !important;
            border: 1px solid rgba(255, 255, 255, 0.15) !important;
            border-radius: 8px !important;
            background: rgba(255, 255, 255, 0.06) !important;
            color: #ffffff !important;
            font-size: 13px !important;
            text-align: center !important;
            box-shadow: none !important;
            outline: none !important;
            -moz-appearance: textfield;
        }

        .sc-lyf-offset input::-webkit-outer-spin-button,
        .sc-lyf-offset input::-webkit-inner-spin-button {
            -webkit-appearance: none;
            margin: 0;
        }

        .sc-lyf-offset-row.sc-disabled {
            opacity: 0.4;
            pointer-events: none;
        }

        .sc-lyf-hint {
            margin: 0 0 12px 0;
            font-size: 11px;
            line-height: 1.5;
            color: rgba(255, 255, 255, 0.45);
        }

        /* search cards: flatten SoundCloud's wrappers so cover / title / artist / play are grid items */
        .l-search .searchItem .sound__content,
        .l-search .searchItem .sound__header,
        .l-search .searchItem .soundTitle,
        .l-search .searchItem .soundTitle__titleContainer,
        .l-search .searchItem .soundTitle__usernameTitleContainer,
        .l-search .searchItem .soundTitle__secondary {
            display: contents !important;
        }

        .l-search .searchItem .sound__waveform,
        .l-search .searchItem .sound__footer,
        .l-search .searchItem .commentForm,
        .l-search .searchItem .soundTitle__additionalContainer,
        .l-search .searchItem .releaseDateCompact,
        .l-search .searchItem .soundContext {
            display: none !important;
        }

        .l-search .searchItem .sound__coverArt,
        .l-search .searchItem .sound__coverArt .image,
        .l-search .searchItem .sound__coverArt span.sc-artwork {
            display: block !important;
            width: 100% !important;
            height: 100% !important;
            border-radius: 8px !important;
        }

        .l-search .searchItem .soundTitle__playButton {
            position: static !important;
            float: none !important;
            width: 44px !important;
            height: 44px !important;
            margin: 0 !important;
            padding: 0 !important;
        }

        .l-search .searchItem .soundTitle__playButton .sc-button-play {
            display: block !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
            border-radius: 50% !important;
            background: var(--sc-accent) !important;
            color: #ffffff !important;
        }

        /* 21. Library header geometry.
               The toggle icon sits in the same 56px box whether the panel is open or closed, and the header
               block is 116px tall in both states (closed: toggle + create stacked; open: header row + chips),
               so neither the icon nor the list below shifts when the panel opens or closes. */
        .sc-lib-head {
            align-items: flex-start;
            gap: 4px;
            padding: 0 8px;
            box-sizing: border-box;
        }

        .sc-lib-toggle {
            justify-content: flex-start;
            gap: 0;
            width: 56px;
            height: 56px;
            padding: 0;
        }

        .sc-lib-toggle svg {
            flex: 0 0 26px;
            margin: 0 15px;
        }

        #lc-left-bar.expanded .sc-lib-head {
            flex-direction: row;
            align-items: center;
            justify-content: space-between;
            gap: 0;
            height: 56px;
            padding: 0 12px 0 8px;
        }

        #lc-left-bar.expanded .sc-lib-toggle {
            width: auto;
            height: 56px;
            padding: 0 10px 0 0;
        }

        .sc-lib-chips {
            height: 56px;
            box-sizing: border-box;
            align-items: center;
            padding: 0 16px;
        }

        /* 22. Small fixes */

        /* rows: SoundCloud pins them at 48px, so 34px of content + padding overflowed the bottom and the
           content sat low. Let the row be as tall as its padding + content. */
        .trackItem,
        .sc-tp-row {
            height: auto !important;
            min-height: 0 !important;
        }

        .trackList__item,
        .compactTrackList__item {
            height: auto !important;
        }

        /* tile / card grids: the lists' clearfix pseudo-elements became an empty first grid cell */
        body.sc-tiles .userMain__content ul.soundList::before,
        body.sc-tiles .userMain__content ul.soundList::after,
        body.sc-tiles .userMain__content .soundList > ul::before,
        body.sc-tiles .userMain__content .soundList > ul::after,
        .l-search .searchList .lazyLoadingList__list::before,
        .l-search .searchList .lazyLoadingList__list::after {
            display: none !important;
        }

        /* avatar shadow was cut into a square by the header's overflow:hidden */
        body.sc-artist .profileHeader,
        body.sc-artist .profileHeader__info,
        body.sc-artist .profileHeaderInfo {
            overflow: visible !important;
        }

        /* "Your Library" hover highlight: same space after the text as before the icon */
        #lc-left-bar.expanded .sc-lib-toggle {
            padding: 0 15px 0 0;
        }

        /* 23. Top bar: logo + profile on the left, icon buttons on the right */
        .sc-top-left {
            display: flex;
            align-items: center;
            gap: 10px;
        }

        .sc-top-logo,
        .sc-top-logo:visited {
            display: flex;
            align-items: center;
            justify-content: center;
            width: 40px;
            height: 40px;
            border-radius: 50%;
            color: var(--sc-accent);
            transition: background 0.2s ease;
        }

        .sc-top-logo:hover {
            background: rgba(255, 255, 255, 0.08);
        }

        .sc-top-logo svg {
            width: 30px;
            height: 30px;
        }

        .sc-top-nav-right {
            gap: 6px !important;
            margin-right: 0 !important;
        }

        .sc-top-icon,
        .sc-top-icon:visited {
            width: 38px;
            height: 38px;
            padding: 0;
            border: none;
            border-radius: 50%;
            background: transparent;
            color: #b3b3b3 !important;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: background 0.2s ease, color 0.2s ease;
        }

        .sc-top-icon:hover {
            background: rgba(255, 255, 255, 0.1);
            color: #ffffff !important;
        }

        .sc-top-icon svg {
            width: 20px;
            height: 20px;
        }

        /* 41. In the LiquidCloud app the top bar is the window's title bar (Windows' own is gone): slimmer,
               its empty parts drag the window (double-click maximises, snap layouts work), and it ends in
               minimise / maximise / close. The app marks <html> with sc-app (and sc-maximized). */
        html.sc-app {
            --sc-bar-h: 46px;
        }

        html.sc-app #lc-top-bar {
            padding: 0 0 0 12px !important;
            app-region: drag;
            box-shadow: none !important;
        }

        /* the icons stay on the right, next to the window buttons (the search box is centred on its own) */
        html.sc-app .sc-top-nav-right {
            margin-left: auto !important;
        }

        html.sc-app #lc-top-bar a,
        html.sc-app #lc-top-bar button,
        html.sc-app #lc-top-bar input,
        html.sc-app .sc-top-search-wrap {
            app-region: no-drag;
        }

        html.sc-app .sc-top-logo,
        html.sc-app .sc-top-logo:visited {
            width: 34px;
            height: 34px;
        }

        html.sc-app .sc-top-logo svg {
            width: 26px;
            height: 26px;
        }

        html.sc-app .sc-top-profile-btn {
            padding: 3px 10px 3px 3px !important;
        }

        html.sc-app .sc-top-profile-btn img {
            width: 26px !important;
            height: 26px !important;
        }

        html.sc-app .sc-top-profile-name {
            font-size: 13px !important;
        }

        /* centred on the window, whatever the width of the groups either side (the window buttons make
           the right one much wider than the left) */
        html.sc-app .sc-top-search-wrap {
            position: absolute;
            left: 50%;
            top: 50%;
            transform: translate(-50%, -50%);
            padding: 5px 14px;
            width: 360px;
            box-sizing: border-box;
        }

        html.sc-app .sc-top-search-wrap svg {
            width: 15px;
            height: 15px;
        }

        html.sc-app .sc-top-search-wrap input {
            font-size: 13px;
        }

        html.sc-app .sc-top-icon,
        html.sc-app .sc-top-icon:visited {
            width: 34px;
            height: 34px;
        }

        html.sc-app .sc-top-icon svg {
            width: 18px;
            height: 18px;
        }

        .sc-win-controls {
            display: flex;
            align-self: stretch;
            margin-left: 10px;
        }

        /* like Spotify's: white, crisp 1px lines */
        .sc-win-btn {
            width: 48px;
            border: none;
            background: transparent;
            color: rgba(255, 255, 255, 0.92);
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: default;
            transition: background 0.15s ease, color 0.15s ease;
        }

        .sc-win-btn:hover {
            background: rgba(255, 255, 255, 0.12);
            color: #ffffff;
        }

        .sc-win-btn.sc-win-close:hover {
            background: #e81123;
            color: #ffffff;
        }

        .sc-win-btn svg {
            width: 11px;
            height: 11px;
            shape-rendering: crispEdges;
        }

        .sc-win-btn span {
            display: flex;
        }

        .sc-win-close svg {
            shape-rendering: geometricPrecision; /* the X's diagonals stay smooth */
        }

        /* maximise turns into restore (two squares) while the window is maximised */
        .sc-win-btn .sc-win-restore,
        html.sc-maximized .sc-win-btn .sc-win-maximize {
            display: none;
        }

        html.sc-maximized .sc-win-btn .sc-win-restore {
            display: block;
        }

        /* 23b. Notifications: the bell's count and its panel (same look as the settings panel) */
        .sc-note-bell {
            position: relative;
        }

        .sc-note-badge {
            display: none;
            position: absolute;
            top: 3px;
            right: 2px;
            min-width: 16px;
            height: 16px;
            padding: 0 4px;
            box-sizing: border-box;
            border-radius: 8px;
            background: var(--sc-accent, #1ed760);
            color: #ffffff;
            font-size: 10px;
            font-weight: 700;
            line-height: 16px;
            text-align: center;
            box-shadow: 0 0 0 2px rgba(12, 12, 12, 0.9);
        }

        .sc-note-badge.sc-on {
            display: block;
        }

        #sc-notes {
            position: fixed;
            top: calc(var(--sc-bar-h) + 8px);
            right: 24px;
            width: 400px;
            max-height: calc(100vh - 200px);
            padding: 18px 18px 12px;
            box-sizing: border-box;
            border: 1px solid rgba(255, 255, 255, 0.1);
            border-radius: 16px;
            background: rgba(18, 18, 18, 0.92);
            backdrop-filter: blur(30px);
            -webkit-backdrop-filter: blur(30px);
            box-shadow: 0 16px 40px rgba(0,0,0,0.6);
            display: none;
            flex-direction: column;
            z-index: 999997;
        }

        #sc-notes.sc-open {
            display: flex;
        }

        .sc-note-filters {
            display: flex;
            gap: 4px;
            margin-bottom: 10px;
            padding: 3px;
            border-radius: 10px;
            background: rgba(255, 255, 255, 0.08);
        }

        .sc-note-filters button {
            flex: 1 1 auto;
            padding: 6px 4px;
            border: none;
            border-radius: 8px;
            background: transparent;
            color: #e6e6e6;
            font-size: 12px;
            font-weight: 600;
            cursor: pointer;
        }

        .sc-note-filters button.sc-on {
            background: rgba(255, 255, 255, 0.16);
            color: #ffffff;
        }

        .sc-note-list {
            flex: 1 1 auto;
            min-height: 80px;
            overflow-y: auto;
            margin: 0 -8px;
            scrollbar-width: thin;
            scrollbar-color: rgba(255, 255, 255, 0.25) transparent;
        }

        .sc-note {
            display: flex;
            align-items: flex-start;
            gap: 10px;
            padding: 8px;
            border-radius: 10px;
        }

        .sc-note:hover {
            background: rgba(255, 255, 255, 0.06);
        }

        .sc-note.sc-new {
            background: rgba(255, 255, 255, 0.05);
            box-shadow: inset 3px 0 0 var(--sc-accent, #1ed760);
        }

        .sc-note-avatar {
            flex: none;
            width: 36px;
            height: 36px;
            border-radius: 50%;
            object-fit: cover;
            background: rgba(255, 255, 255, 0.08);
        }

        .sc-note-art {
            flex: none;
            width: 40px;
            height: 40px;
            border-radius: 6px;
            object-fit: cover;
            background: rgba(255, 255, 255, 0.08);
        }

        .sc-note-body {
            flex: 1 1 auto;
            min-width: 0;
            font-size: 13px;
            line-height: 1.35;
            color: #b3b3b3;
        }

        .sc-note-line a {
            color: #ffffff !important;
            font-weight: 600;
            text-decoration: none;
        }

        .sc-note-line a:hover {
            text-decoration: underline;
        }

        .sc-note-quote {
            margin-top: 4px;
            padding: 6px 8px;
            border-radius: 8px;
            background: rgba(255, 255, 255, 0.06);
            color: #e6e6e6;
            overflow-wrap: anywhere;
        }

        .sc-note-time {
            margin-top: 3px;
            font-size: 11px;
            color: rgba(255, 255, 255, 0.45);
        }

        .sc-note-empty {
            padding: 24px 8px;
            text-align: center;
            font-size: 13px;
            color: rgba(255, 255, 255, 0.55);
        }

        .sc-note-all {
            margin-top: 10px;
            text-align: center;
            font-size: 12px;
            font-weight: 600;
            color: #b3b3b3 !important;
            text-decoration: none;
        }

        .sc-note-all:hover {
            color: #ffffff !important;
        }

        /* 24. Settings panel (opened from the top bar or the fullscreen view), organised in tabs */
        #sc-settings {
            position: fixed;
            top: calc(var(--sc-bar-h) + 8px);
            right: 24px;
            max-height: calc(100vh - 200px);
            z-index: 999997;
        }

        .sc-set-caption {
            margin-bottom: 12px;
            font-size: 16px;
            font-weight: 700 !important;
            color: #ffffff;
        }







        /* 25. Dialogs (import notice, create playlist) */
        .sc-dialog-backdrop {
            position: fixed;
            inset: 0;
            z-index: 1000001;
            display: flex;
            align-items: center;
            justify-content: center;
            background: rgba(0, 0, 0, 0.6);
            backdrop-filter: blur(6px);
            -webkit-backdrop-filter: blur(6px);
        }

        .sc-dialog {
            width: min(440px, 92vw);
            padding: 24px;
            box-sizing: border-box;
            border: 1px solid rgba(255, 255, 255, 0.1);
            border-radius: 16px;
            background: rgba(24, 24, 24, 0.98);
            box-shadow: 0 24px 60px rgba(0,0,0,0.7);
        }

        .sc-dialog h2 {
            margin: 0 0 10px 0;
            font-size: 22px;
            font-weight: 800 !important;
            letter-spacing: -0.02em;
            color: #ffffff;
        }

        .sc-dialog p {
            margin: 0 0 16px 0;
            font-size: 14px;
            line-height: 1.5;
            color: #b3b3b3;
        }

        .sc-dialog-input {
            width: 100% !important;
            height: 42px !important;
            margin: 0 0 12px 0 !important;
            padding: 0 14px !important;
            box-sizing: border-box !important;
            border: 1px solid rgba(255, 255, 255, 0.15) !important;
            border-radius: 10px !important;
            background: rgba(255, 255, 255, 0.06) !important;
            color: #ffffff !important;
            font-size: 14px !important;
            outline: none !important;
            box-shadow: none !important;
        }

        .sc-dialog-input:focus {
            border-color: var(--sc-accent) !important;
        }

        .sc-dialog-check {
            display: flex;
            align-items: center;
            gap: 8px;
            margin-bottom: 8px;
            font-size: 13px;
            color: #e6e6e6;
            cursor: pointer;
        }

        .sc-dialog-check input {
            accent-color: var(--sc-accent);
        }

        .sc-dialog-error {
            min-height: 18px;
            font-size: 12px;
            color: #ff7a7a;
        }

        .sc-dialog-actions {
            display: flex;
            justify-content: flex-end;
            gap: 10px;
            margin-top: 10px;
        }

        .sc-dialog-actions button {
            height: 38px;
            padding: 0 18px;
            border: none;
            border-radius: 19px;
            font-size: 13px;
            font-weight: 700 !important;
            cursor: pointer;
        }

        .sc-dialog-cancel {
            background: transparent;
            color: #ffffff;
        }

        .sc-dialog-cancel:hover {
            background: rgba(255, 255, 255, 0.08);
        }

        .sc-dialog-ok {
            background: var(--sc-accent);
            color: #ffffff;
        }

        .sc-dialog-ok:disabled {
            opacity: 0.6;
            cursor: default;
        }

        /* 26. Page transitions (see the "Page transitions" block in the script).
               #sc-page-ghost is a frozen copy of the page you are leaving; it stays up until the next page
               has loaded, slides out, and then the real panel slides in. */
        #sc-page-ghost {
            position: absolute;
            left: 0;
            width: 100%;
            overflow: hidden;
            border-radius: 16px;
            pointer-events: none;
            z-index: 3;
            transition: transform 0.18s cubic-bezier(0.4, 0, 1, 1), opacity 0.18s ease;
        }

        #sc-page-ghost.sc-leave {
            transform: translateX(-56px);
            opacity: 0;
        }

        #app > .l-container.l-content {
            transition: transform 0.38s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.3s ease;
        }

        /* waiting behind the ghost: parked to the right, invisible, no transition while it is put there */
        #app.sc-page-pending > .l-container.l-content {
            transform: translateX(56px);
            opacity: 0;
            transition: none;
        }

        /* 27. Fullscreen lyrics: content arrives blurred and sharpens quickly */
        @keyframes sc-lyf-arrive {
            from { filter: blur(18px); opacity: 0; transform: scale(0.985); }
            to   { filter: blur(0); opacity: 1; transform: none; }
        }

        #sc-ly-full.sc-open .sc-lyf-art,
        #sc-ly-full.sc-open .sc-lyf-lyrics {
            animation: sc-lyf-arrive 0.42s cubic-bezier(0.16, 1, 0.3, 1) both;
        }

        #sc-ly-full.sc-open .sc-lyf-lyrics {
            animation-delay: 0.06s;
        }

        /* background blur is a slider now */
        .sc-lyf-bg {
            filter: blur(calc(var(--lyf-blur, 70) * 1px)) saturate(1.3) brightness(var(--lyf-brightness)) !important;
        }

        /* cover anchor point: where the cover + title block sits in its half of the screen, and therefore
           which corner or edge it grows from when the cover size changes */
        #sc-ly-full[data-anchor^="t"] .sc-lyf-art { align-self: start !important; }
        #sc-ly-full[data-anchor^="m"] .sc-lyf-art { align-self: center !important; }
        #sc-ly-full[data-anchor^="b"] .sc-lyf-art { align-self: end !important; }
        #sc-ly-full[data-anchor$="l"] .sc-lyf-art { justify-self: start !important; }
        #sc-ly-full[data-anchor$="c"] .sc-lyf-art { justify-self: center !important; }
        #sc-ly-full[data-anchor$="r"] .sc-lyf-art { justify-self: end !important; }

        .sc-lyf-anchor {
            display: grid;
            grid-template-columns: repeat(3, 22px);
            gap: 3px;
            padding: 4px;
            border-radius: 8px;
            background: rgba(0, 0, 0, 0.35);
        }

        .sc-lyf-anchor button {
            position: relative;
            width: 22px;
            height: 22px;
            padding: 0;
            border: none;
            border-radius: 3px;
            background: var(--sc-accent);
            opacity: 0.55;
            cursor: pointer;
            transition: opacity 0.15s ease, transform 0.15s ease;
        }

        .sc-lyf-anchor button:hover {
            opacity: 0.85;
        }

        .sc-lyf-anchor button.sc-on {
            opacity: 1;
        }

        /* the chosen cell gets the inner square, like the centre cell in Motion Tools */
        .sc-lyf-anchor button.sc-on::after {
            content: '';
            position: absolute;
            inset: 6px;
            border: 2px solid rgba(255, 255, 255, 0.9);
            border-radius: 1px;
        }

        /* 28. Player bar "On hover": everywhere, not just in fullscreen. It rests as a small capsule
               (think Dynamic Island) and springs open when the pointer reaches it. */
        body[data-lyf-bar="hover"] section.playControls__inner {
            transform-origin: 50% 100% !important;
            transform: translateX(-50%) translateY(18px) scale(0.26, 0.16) !important;
            border-radius: 60px !important;
            opacity: 0.85;
            transition: transform 0.55s cubic-bezier(0.3, 1.35, 0.45, 1), border-radius 0.4s ease, opacity 0.3s ease !important;
        }

        body[data-lyf-bar="hover"] section.playControls__inner .playControls__wrapper {
            opacity: 0;
            transition: opacity 0.18s ease;
        }

        body.sc-bar-open[data-lyf-bar="hover"] section.playControls__inner,
        body[data-lyf-bar="hover"] div.playControls:hover section.playControls__inner,
        body[data-lyf-bar="hover"] div.playControls:focus-within section.playControls__inner,
        body[data-lyf-bar="hover"] div.playControls.m-queueVisible section.playControls__inner {
            transform: translateX(-50%) !important;
            border-radius: 42px !important;
            opacity: 1;
        }

        body.sc-bar-open[data-lyf-bar="hover"] .playControls__wrapper,
        body[data-lyf-bar="hover"] div.playControls:hover .playControls__wrapper,
        body[data-lyf-bar="hover"] div.playControls:focus-within .playControls__wrapper,
        body[data-lyf-bar="hover"] div.playControls.m-queueVisible .playControls__wrapper {
            opacity: 1;
            transition: opacity 0.3s ease 0.12s;
        }

        /* 29. Profile tabs: only the list under the header transitions */
        #sc-page-ghost.sc-list {
            border-radius: 0;
        }

        #app > .l-container .userMain__content {
            transition: transform 0.38s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.3s ease;
        }

        #app.sc-list-pending > .l-container .userMain__content {
            transform: translateX(56px);
            opacity: 0;
            transition: none;
        }

        /* 30. Drag tracks into a new order (your own playlists) */
        #sc-reorder-bar {
            display: flex;
            align-items: center;
            justify-content: flex-end;
            gap: 8px;
            min-height: 34px;
            margin: 0 0 10px 0;
        }

        #sc-reorder-bar button {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            height: 32px;
            padding: 0 14px;
            border: none;
            border-radius: 16px;
            background: rgba(255, 255, 255, 0.08);
            color: #ffffff;
            font-size: 13px;
            cursor: pointer;
            transition: background 0.2s ease;
        }

        #sc-reorder-bar button:hover {
            background: rgba(255, 255, 255, 0.14);
        }

        #sc-reorder-bar button svg {
            width: 16px;
            height: 16px;
        }

        #sc-reorder-bar .sc-reorder-save {
            background: var(--sc-accent);
            font-weight: 700 !important;
        }

        #sc-reorder-bar .sc-reorder-save:disabled {
            opacity: 0.45;
            cursor: default;
        }

        #sc-reorder-bar .sc-reorder-hint {
            margin-right: auto;
            font-size: 13px;
            color: #b3b3b3;
        }

        /* idle: just the Reorder button. Reordering: hint + Cancel + Save */
        #sc-reorder-bar .sc-reorder-hint,
        #sc-reorder-bar .sc-reorder-cancel,
        #sc-reorder-bar .sc-reorder-save {
            display: none;
        }

        #sc-reorder-bar.sc-on .sc-reorder-hint { display: inline; }
        #sc-reorder-bar.sc-on .sc-reorder-cancel,
        #sc-reorder-bar.sc-on .sc-reorder-save { display: inline-flex; }
        #sc-reorder-bar.sc-on .sc-reorder-start { display: none; }

        body.sc-reordering .listenDetails__trackList li,
        body.sc-reordering .listenDetails__trackList li * {
            cursor: grab !important;
        }

        body.sc-reordering .listenDetails__trackList .trackItem {
            background: rgba(255, 255, 255, 0.03) !important;
        }

        .listenDetails__trackList li.sc-dragging {
            opacity: 0.35;
        }

        .listenDetails__trackList li.sc-drop-before {
            box-shadow: inset 0 3px 0 var(--sc-accent);
        }

        .listenDetails__trackList li.sc-drop-after {
            box-shadow: inset 0 -3px 0 var(--sc-accent);
        }

        .listenDetails__trackList li.sc-removing {
            opacity: 0.4;
            pointer-events: none;
            transition: opacity 0.2s;
        }
        .listenDetails__trackList.sc-reorder-busy {
            pointer-events: none;
            opacity: 0.7;
        }

        #sc-toast {
            position: fixed;
            left: 50%;
            bottom: 124px;
            z-index: 1000002;
            max-width: min(520px, 90vw);
            padding: 10px 18px;
            border: 1px solid rgba(255, 255, 255, 0.1);
            border-radius: 20px;
            background: rgba(24, 24, 24, 0.96);
            color: #ffffff;
            font-size: 13px;
            box-shadow: 0 12px 30px rgba(0,0,0,0.6);
            transform: translate(-50%, 12px);
            opacity: 0;
            pointer-events: none;
            transition: opacity 0.25s ease, transform 0.25s ease;
        }

        #sc-toast.sc-show {
            transform: translate(-50%, 0);
            opacity: 1;
        }

        #sc-toast.sc-error {
            border-color: rgba(255, 110, 110, 0.5);
            color: #ffb4b4;
        }

        /* 31. Appearance settings (Settings > Appearance write these variables on <html>) */
        .l-container:not(.playControls__wrapper),
        #lc-left-bar,
        #sc-lyrics {
            background: rgba(18, 18, 18, var(--sc-panel-alpha, 0.75)) !important;
            backdrop-filter: blur(calc(var(--sc-panel-blur, 30) * 1px)) !important;
            -webkit-backdrop-filter: blur(calc(var(--sc-panel-blur, 30) * 1px)) !important;
        }

        /* nested containers inside the main panel stay clear (same rule as before, restated after the override) */
        .l-container:not(.playControls__wrapper) .l-container:not(.playControls__wrapper) {
            background: transparent !important;
            backdrop-filter: none !important;
            -webkit-backdrop-filter: none !important;
        }

        /* 32. Lyrics: words light up as they are sung; glow strength comes from the Lyrics glow slider */
        .sc-ly-line.sc-active {
            color: rgba(255, 255, 255, 0.42);
            text-shadow: none;
        }

        .sc-ly-line.sc-ly-right {
            text-align: right;
        }

        .sc-ly-line .sc-w {
            transition: color 0.2s ease, text-shadow 0.35s ease;
        }

        .sc-ly-line.sc-active .sc-w.sc-sung {
            color: #ffffff;
            text-shadow: 0 0 calc(var(--sc-ly-glow, 50) * 0.16px) rgba(255, 255, 255, calc(var(--sc-ly-glow, 50) / 220));
        }

        .sc-ly-line.sc-active .sc-w.sc-now {
            text-shadow: 0 0 calc(var(--sc-ly-glow, 50) * 0.4px) rgba(255, 255, 255, calc(var(--sc-ly-glow, 50) / 90));
        }

        /* lines with no per-word spans (a lone "♪") still light up as a whole */
        .sc-ly-line.sc-active:not(:has(.sc-w)) {
            color: #ffffff;
            text-shadow: 0 0 calc(var(--sc-ly-glow, 50) * 0.3px) rgba(255, 255, 255, calc(var(--sc-ly-glow, 50) / 120));
        }

        /* 33. Small fixes */
        /* library rows are links; no underline on hover */
        .sc-sidebar-row,
        .sc-sidebar-row:hover,
        .sc-sidebar-row *,
        .sc-sidebar-row:hover *,
        .sc-lib-create,
        .sc-lib-create:hover,
        .sc-lib-create:hover * {
            text-decoration: none !important;
        }

        /* "On hover" player bar: the pointer zone must reveal the controls too, not only the pill.
           (Needs the section in the selector to outrank the rule that hides them.) */
        body.sc-bar-open[data-lyf-bar="hover"] section.playControls__inner .playControls__wrapper {
            opacity: 1;
            transition: opacity 0.3s ease 0.12s;
        }

        /* 34. Settings panel additions */
        #sc-settings {
            width: 440px;
        }



        /* 34b. Settings pages (see buildLyfSettings): a header with Back, then grouped boxes of rows, like iOS */
        #sc-settings {
            width: 420px;
            padding: 0 !important;
            overscroll-behavior: contain;
        }

        #sc-settings.sc-open {
            animation: sc-set-in 0.22s cubic-bezier(0.32, 0.72, 0, 1);
            transform-origin: top right;
        }

        @keyframes sc-set-in {
            from { opacity: 0; transform: scale(0.96) translateY(-6px); }
            to { opacity: 1; transform: none; }
        }

        /* dragging a background or glass slider: see the page through the panel */
        #sc-settings.sc-peek {
            background: rgba(18, 18, 18, 0.35) !important;
            backdrop-filter: none !important;
            -webkit-backdrop-filter: none !important;
            transition: background 0.2s ease;
        }

        #sc-settings.sc-peek .sc-lyf-set:not(:has(input:active)) {
            opacity: 0.35;
        }

        .sc-nav-head {
            position: sticky;
            top: 0;
            z-index: 5;
            display: grid;
            grid-template-columns: 1fr auto 1fr;
            align-items: center;
            height: 52px;
            padding: 0 12px 0 8px;
            background: rgba(22, 22, 22, 0.9);
            border-bottom: 1px solid transparent;
            transition: border-color 0.2s ease;
        }

        .sc-nav-head.sc-scrolled {
            border-bottom-color: rgba(255, 255, 255, 0.08);
        }

        .sc-nav-title {
            font-size: 15px;
            font-weight: 700 !important;
            color: #ffffff;
            white-space: nowrap;
        }

        .sc-nav-back {
            justify-self: start;
            display: flex;
            align-items: center;
            gap: 1px;
            padding: 6px 8px 6px 2px;
            border: none;
            border-radius: 8px;
            background: transparent;
            color: var(--sc-accent);
            font-size: 14px;
            cursor: pointer;
            visibility: hidden;
        }

        #sc-settings[data-depth="1"] .sc-nav-back {
            visibility: visible;
        }

        .sc-nav-back:hover {
            background: rgba(255, 255, 255, 0.06);
        }

        .sc-nav-back svg {
            width: 20px;
            height: 20px;
        }

        .sc-nav-close {
            justify-self: end;
            width: 28px;
            height: 28px;
            padding: 0;
            border: none;
            border-radius: 50%;
            background: rgba(255, 255, 255, 0.1);
            color: #d8d8d8;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
        }

        .sc-nav-close:hover {
            background: rgba(255, 255, 255, 0.18);
        }

        .sc-nav-close svg {
            width: 14px;
            height: 14px;
        }

        .sc-nav-view {
            position: relative;
            overflow: hidden;
        }

        .sc-nav-page {
            display: none;
            padding: 6px 16px 16px;
            box-sizing: border-box;
            background: transparent;
        }

        .sc-nav-page.sc-on {
            display: block;
        }

        .sc-nav-page.sc-leaving {
            position: absolute;
            left: 0;
            right: 0;
            pointer-events: none;
        }

        .sc-nav-page.sc-above {
            z-index: 2;
            background: rgb(20, 20, 20);
        }

        .sc-nav-page.sc-on:not(.sc-leaving) {
            position: relative;
            z-index: 1;
        }

        /* the page sliding in covers the one beneath it */
        .sc-nav-page.sc-on:not(.sc-leaving):not([data-page="root"]) {
            background: linear-gradient(rgb(20, 20, 20), rgb(20, 20, 20)) padding-box;
        }

        #sc-settings .sc-group {
            margin: 0 0 22px 0;
        }

        #sc-settings .sc-group:last-child {
            margin-bottom: 4px;
        }

        #sc-settings .sc-group > h3 {
            margin: 0 0 7px 14px;
            padding: 0;
            border: none;
            font-size: 11px;
            font-weight: 700 !important;
            letter-spacing: 0.07em;
            text-transform: uppercase;
            color: rgba(255, 255, 255, 0.5);
        }

        .sc-group-box {
            border-radius: 12px;
            background: rgba(255, 255, 255, 0.06);
            overflow: hidden;
        }

        .sc-group-box > * {
            position: relative;
        }

        /* hairlines between rows, inset from the left like iOS */
        .sc-group-box > * + *::before {
            content: '';
            position: absolute;
            top: 0;
            left: 14px;
            right: 0;
            height: 1px;
            background: rgba(255, 255, 255, 0.08);
            pointer-events: none;
        }

        .sc-group-box > .sc-nav-row + .sc-nav-row::before {
            left: 56px;
        }

        .sc-group-box > :empty {
            display: none;
        }

        .sc-group-foot {
            margin: 7px 14px 0 14px;
            font-size: 11.5px;
            line-height: 1.45;
            color: rgba(255, 255, 255, 0.45);
        }

        .sc-group-foot:empty {
            display: none;
        }

        .sc-group-foot a {
            color: rgba(255, 255, 255, 0.75);
        }

        #sc-settings .sc-group-box > .sc-lyf-set {
            min-height: 46px;
            margin: 0;
            padding: 9px 14px;
            box-sizing: border-box;
            font-size: 14px;
            color: #f0f0f0;
        }

        #sc-settings .sc-group-box > .sc-lyf-set.sc-stack {
            padding-top: 11px;
            padding-bottom: 11px;
            gap: 9px;
        }

        #sc-settings .sc-lyf-set.sc-tap {
            cursor: pointer;
        }

        #sc-settings .sc-lyf-set.sc-tap:hover {
            background: rgba(255, 255, 255, 0.03);
        }

        .sc-set-label {
            display: flex;
            align-items: center;
            gap: 4px;
            min-width: 0;
        }

        /* changed from the default: a dot; clicking it puts the default back */
        .sc-set-dot {
            display: none;
            flex: 0 0 auto;
            width: 18px;
            height: 18px;
            padding: 0;
            border: none;
            background: radial-gradient(circle, var(--sc-accent) 0 3.5px, transparent 4px);
            cursor: pointer;
        }

        .sc-lyf-set.sc-changed .sc-set-dot {
            display: inline-block;
        }

        /* sliders: label and value on one line, the slider the full width under them */
        #sc-settings .sc-lyf-set.sc-range {
            display: grid;
            grid-template-columns: minmax(0, 1fr) auto;
            row-gap: 10px;
            padding-bottom: 13px;
        }

        #sc-settings .sc-lyf-set.sc-range input[type="range"] {
            grid-column: 1 / -1;
            width: 100% !important;
        }

        .sc-set-value {
            font-size: 13px;
            font-variant-numeric: tabular-nums;
            color: rgba(255, 255, 255, 0.5);
        }

        #sc-settings .sc-lyf-set.sc-flash {
            animation: sc-set-flash 1.6s ease;
        }

        @keyframes sc-set-flash {
            0%, 45% { background: color-mix(in srgb, var(--sc-accent) 28%, transparent); }
            100% { background: transparent; }
        }

        #sc-settings .sc-group-box > .sc-timing-songs {
            margin: 0;
            padding: 0 10px 10px;
        }

        #sc-settings .sc-group-box > .sc-timing-songs::before {
            display: none;
        }

        #sc-settings .sc-group-box > .sc-lyf-hint {
            margin: 0;
            padding: 8px 14px 10px;
        }

        /* the first page: search, then a row per page */
        #sc-settings .sc-set-search {
            display: block;
            width: 100% !important;
            height: 36px !important;
            margin: 2px 0 18px 0 !important;
            padding: 0 12px 0 34px !important;
            box-sizing: border-box !important;
            border: none !important;
            border-radius: 10px !important;
            background: rgba(255, 255, 255, 0.08) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='rgba(255,255,255,0.5)' stroke-width='2.4' stroke-linecap='round'%3E%3Ccircle cx='11' cy='11' r='7'/%3E%3Cline x1='16.5' y1='16.5' x2='21' y2='21'/%3E%3C/svg%3E") no-repeat 11px center / 15px !important;
            color: #ffffff !important;
            font-size: 14px !important;
            box-shadow: none !important;
            outline: none !important;
        }

        #sc-settings .sc-set-search:focus {
            box-shadow: 0 0 0 2px color-mix(in srgb, var(--sc-accent) 60%, transparent) !important;
        }

        #sc-settings .sc-set-search::-webkit-search-cancel-button {
            filter: invert(1) opacity(0.6);
        }

        .sc-root-groups,
        .sc-nav-page[data-page="root"].sc-searching .sc-root-groups {
            display: block;
        }

        .sc-nav-page[data-page="root"].sc-searching .sc-root-groups {
            display: none;
        }

        .sc-search-results:empty {
            display: none;
        }

        .sc-search-none {
            padding: 18px 14px;
            font-size: 13px;
            line-height: 1.5;
            text-align: center;
            color: rgba(255, 255, 255, 0.5);
        }

        .sc-nav-row {
            display: flex;
            align-items: center;
            gap: 12px;
            width: 100%;
            min-height: 54px;
            margin: 0;
            padding: 9px 12px;
            box-sizing: border-box;
            border: none;
            background: transparent;
            color: #f0f0f0;
            font: inherit;
            text-align: left;
            cursor: pointer;
            transition: background 0.15s ease;
        }

        .sc-nav-row:hover {
            background: rgba(255, 255, 255, 0.05);
        }

        .sc-nav-row:active {
            background: rgba(255, 255, 255, 0.09);
        }

        .sc-nav-icon {
            flex: 0 0 auto;
            width: 30px;
            height: 30px;
            border-radius: 8px;
            display: flex;
            align-items: center;
            justify-content: center;
            color: #ffffff;
        }

        .sc-nav-icon svg {
            width: 17px;
            height: 17px;
        }

        .sc-nav-text {
            flex: 1 1 auto;
            min-width: 0;
            display: flex;
            flex-direction: column;
            gap: 2px;
        }

        .sc-nav-label {
            font-size: 14px;
            color: #ffffff;
        }

        .sc-nav-sum {
            font-size: 12px;
            color: rgba(255, 255, 255, 0.5);
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .sc-nav-sum:empty {
            display: none;
        }

        .sc-nav-chev {
            flex: 0 0 auto;
            width: 16px;
            height: 16px;
            color: rgba(255, 255, 255, 0.3);
        }

        #sc-settings .sc-ttml-load {
            height: 30px;
            padding: 0 14px;
            border: none;
            border-radius: 8px;
            background: var(--sc-accent);
            color: #ffffff;
            font-size: 12px;
            cursor: pointer;
        }

        .sc-nav-row.sc-danger .sc-nav-label {
            color: #ff6b61;
        }

        @media (prefers-reduced-motion: reduce) {
            #sc-settings.sc-open { animation: none; }
        }

        .sc-timing-add,
        .sc-timing-remove {
            width: 28px;
            height: 28px;
            padding: 0;
            border: none;
            border-radius: 50%;
            background: rgba(255, 255, 255, 0.1);
            color: #ffffff;
            display: flex;
            align-items: center;
            justify-content: center;
            flex: 0 0 auto;
            cursor: pointer;
        }

        .sc-timing-add:hover {
            background: var(--sc-accent);
        }

        .sc-timing-remove {
            width: 24px;
            height: 24px;
            background: transparent;
            color: rgba(255, 255, 255, 0.5);
        }

        .sc-timing-remove:hover {
            background: rgba(255, 255, 255, 0.1);
            color: #ffffff;
        }

        .sc-timing-add svg,
        .sc-timing-remove svg {
            width: 14px;
            height: 14px;
        }

        .sc-timing-songs {
            display: flex;
            flex-direction: column;
            gap: 6px;
            margin-bottom: 10px;
        }

        .sc-timing-song {
            display: grid;
            grid-template-columns: 40px minmax(0, 1fr) auto auto;
            align-items: center;
            gap: 10px;
            padding: 8px;
            border: 1px solid transparent;
            border-radius: 10px;
            background: rgba(255, 255, 255, 0.05);
        }

        .sc-timing-song.sc-current {
            border-color: var(--sc-accent);
        }

        .sc-timing-song img {
            width: 40px;
            height: 40px;
            border-radius: 6px;
            object-fit: cover;
            background: rgba(255, 255, 255, 0.08);
        }

        .sc-timing-title {
            font-size: 13px;
            color: #ffffff;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .sc-timing-artist {
            margin-top: 2px;
            font-size: 11px;
            color: #a7a7a7;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .sc-key-input {
            width: 100% !important;
            height: 32px !important;
            margin: 0 !important;
            padding: 0 10px !important;
            box-sizing: border-box !important;
            border: 1px solid rgba(255, 255, 255, 0.15) !important;
            border-radius: 8px !important;
            background: rgba(255, 255, 255, 0.06) !important;
            color: #ffffff !important;
            font-size: 12px !important;
            outline: none !important;
            box-shadow: none !important;
        }

        .sc-lyf-hint a {
            color: #ffffff !important;
            text-decoration: underline !important;
        }

        /* 35. Lyrics typography + sung-word sweep.
               Font: SF Pro Display (when it is installed), set as plain running text so its own
               kerning and spacing apply. Inter is only a fallback for computers without SF Pro.
               Each letter is its own span so it can light up and lift in turn. Letters as boxes would switch
               kerning off, so fitLyricLetters() measures their kerned places as plain text first and gives each
               box a margin that puts it back there. */
        #sc-lyrics .sc-ly-line,
        #sc-lyrics .sc-ly-line *,
        #sc-ly-full .sc-ly-line,
        #sc-ly-full .sc-ly-line *,
        #sc-ly-full .sc-lyf-title,
        #sc-ly-full .sc-lyf-artist {
            font-family: SpotifyMixUITitle, SpotifyMixUI, CircularSp-Arab, CircularSp-Hebr, CircularSp-Cyrl, CircularSp-Grek, CircularSp-Deva, Inter, "Helvetica Neue", Helvetica, Arial, sans-serif !important;
            font-feature-settings: normal !important;
            font-kerning: normal;
            font-synthesis: none;
        }

        /* the site-wide "everything is weight 400" rule also hits the word spans */
        .sc-ly-line,
        .sc-ly-line * {
            font-weight: var(--sc-ly-weight, 600) !important;
            letter-spacing: 0 !important;
        }

        /* room for the glow: it was being clipped right at the text's left and right edges, which read as
           a box. The scrolling area now extends 60px past the text on both sides (padding puts the text back). */
        .sc-lyf-lyrics .sc-ly-scroll {
            left: -60px !important;
            right: -60px !important;
            padding-left: 60px !important;
            padding-right: 60px !important;
        }

        #sc-lyrics .sc-ly-scroll {
            padding-left: 34px;
            padding-right: 34px;
        }

        /* --p = how much of the word has been sung, 0 to 100. Registered so it can ease between updates. */
        @property --p {
            syntax: '<number>';
            inherits: false;
            initial-value: 0;
        }

        .sc-ly-line .sc-w {
            display: inline-block;
            white-space: nowrap;
            transform-origin: 50% 85%;
            transition: transform 0.45s cubic-bezier(0.2, 0.9, 0.25, 1), --p 0.12s linear, filter 0.5s ease;
        }

        /* active line: each word is filled by a white-to-dim gradient whose edge sits at --p, with a soft
           18% blend so the light glides through the letters instead of jumping between them */
        .sc-ly-line.sc-active .sc-l {
            color: transparent;
            -webkit-text-fill-color: transparent;
            background-image: linear-gradient(90deg, #ffffff calc(var(--p) * 1.18% - 18%), rgba(255, 255, 255, 0.42) calc(var(--p) * 1.18%));
            -webkit-background-clip: text;
            background-clip: text;
        }

        /* glow follows the bright part of the gradient, because drop-shadow is cast by what is actually drawn */
        .sc-ly-line.sc-active .sc-w.sc-lit {
            filter: drop-shadow(0 0 calc(var(--sc-ly-glow, 50) * 0.12px) rgba(255, 255, 255, calc(var(--sc-ly-glow, 50) / 190)));
        }

        /* the word being sung lifts and grows slightly, with a stronger glow */
        .sc-ly-line.sc-active .sc-w.sc-live {
            transform: translateY(-2px) scale(1.045);
            filter: drop-shadow(0 0 calc(var(--sc-ly-glow, 50) * 0.3px) rgba(255, 255, 255, calc(var(--sc-ly-glow, 50) / 85)));
        }

        .sc-ly-line.sc-active + .sc-ly-line.sc-active {
            opacity: 0.92;
        }

        /* backing vocals: a smaller line under the lead, with its own sweep */
        .sc-ly-bg {
            display: block;
            margin-top: 0.18em;
            font-size: 0.6em;
            line-height: 1.25;
        }

        /* syllables that belong to one word never split across rows */
        .sc-ly-line .sc-word {
            display: inline-block;
            white-space: nowrap;
        }

        /* track rows: the play / pause glyph in the number slot always takes the song's colour */
        .trackItem__play .sc-button-play,
        .trackItem:hover .trackItem__play .sc-button-play,
        .trackItem.active .trackItem__play .sc-button-play {
            color: var(--sc-accent) !important;
        }

        .trackItem__play .sc-button-play svg,
        .trackItem__play .sc-button-play svg path {
            fill: currentColor !important;
        }

        .sc-num-icon,
        .sc-tp-row:hover .sc-num-icon {
            color: var(--sc-accent);
        }

        /* 36. See withBarGeometry(): the player bar in its normal open shape for the instant a seek or
               volume change is sent to SoundCloud's own sliders */
        body.sc-bar-measure.sc-bar-measure[data-lyf-bar] #app div.playControls,
        body.sc-bar-measure div.playControls {
            display: block !important;
        }

        body.sc-bar-measure[data-lyf-bar] section.playControls__inner,
        body.sc-bar-measure section.playControls__inner {
            transform: translateX(-50%) !important;
            transition: none !important;
        }

        body.sc-bar-notrans[data-lyf-bar] section.playControls__inner,
        body.sc-bar-notrans section.playControls__inner {
            transition: none !important;
        }

        /* 37. Settings > Lyrics: Spotify link for the playing song */
        .sc-link-row {
            display: flex;
            gap: 6px;
        }

        .sc-link-row button {
            flex: 0 0 auto;
            height: 32px;
            padding: 0 12px;
            border: none;
            border-radius: 8px;
            background: rgba(255, 255, 255, 0.1);
            color: #ffffff;
            font-size: 12px;
            cursor: pointer;
        }

        .sc-link-row .sc-link-save {
            background: var(--sc-accent);
        }

        /* 38. Lyric motion. Letters are moved every frame by animateLyricWords() through
               --p (gradient fill 0-100), --y (lift in px) and --g (glow 0-1), so there are no CSS
               transitions on them: transitions would lag behind and fight the per-frame values.
               --s (scale) as well. */
        .sc-ly-line .sc-w,
        .sc-ly-line .sc-l {
            transition: none !important;
        }

        .sc-ly-scroll .sc-ly-line.sc-fitted .sc-l {
            display: inline-block;
            transform: translateY(calc(var(--y, 0) * 1px)) scale(var(--s, 1));
            transform-origin: 50% 85%;
        }

        /* word-by-word bounce: the whole word lifts and grows (--wy, --ws) */
        .sc-ly-line.sc-active .sc-w {
            transform: translateY(calc(var(--wy, 0) * 1px)) scale(var(--ws, 1));
            transform-origin: 50% 85%;
        }

        .sc-ly-line.sc-active .sc-l {
            filter: drop-shadow(0 0 calc(var(--g, 0) * var(--sc-ly-glow, 50) * 0.26px) rgba(255, 255, 255, calc(var(--g, 0) * var(--sc-ly-glow, 50) / 95)));
        }

        /* lines: the one being sung is full size and sharp; the rest sit slightly smaller and blur a
           little more the further away they are (--d = how many lines away) */
        .sc-ly-scroll .sc-ly-line {
            transform: scale(0.955);
            transform-origin: 0 50%;
            filter: blur(calc(min(var(--d, 0), 6) * 0.5px));
            transition: transform 0.5s cubic-bezier(0.2, 0.9, 0.25, 1), filter 0.6s ease, color 0.35s ease, opacity 0.35s ease;
        }

        .sc-ly-scroll .sc-ly-line.sc-ly-right {
            transform-origin: 100% 50%;
        }

        #sc-ly-full[data-layout="below"] .sc-ly-scroll .sc-ly-line {
            transform-origin: 50% 50%;
        }

        .sc-ly-scroll .sc-ly-line.sc-active {
            transform: none;
            filter: none;
        }

        /* reading ahead: pointing at the lyrics, or lyrics without timestamps, shows everything sharp */
        .sc-ly-scroll:hover .sc-ly-line,
        .sc-ly-plain .sc-ly-scroll .sc-ly-line {
            filter: none;
        }

        .sc-ly-plain .sc-ly-scroll .sc-ly-line {
            transform: none;
        }

        /* 39. Lyrics alignment (Settings > Appearance): the side lines are set from and grow from.
               Left is the default and needs no rule. A second singer's lines (.sc-ly-right) go opposite. */
        html[data-ly-align="center"] #sc-lyrics .sc-ly-scroll .sc-ly-line,
        html[data-ly-align="center"] #sc-ly-full .sc-ly-scroll .sc-ly-line {
            text-align: center;
            transform-origin: 50% 50%;
        }

        html[data-ly-align="right"] #sc-lyrics .sc-ly-scroll .sc-ly-line,
        html[data-ly-align="right"] #sc-ly-full .sc-ly-scroll .sc-ly-line {
            text-align: right;
            transform-origin: 100% 50%;
        }

        html[data-ly-align="right"] #sc-lyrics .sc-ly-scroll .sc-ly-line.sc-ly-right,
        html[data-ly-align="right"] #sc-ly-full .sc-ly-scroll .sc-ly-line.sc-ly-right {
            text-align: left;
            transform-origin: 0 50%;
        }

        /* "Duet sides" off: the second singer's lines follow the alignment like the rest */
        html[data-duet-sides="false"][data-ly-align="left"] #sc-lyrics .sc-ly-scroll .sc-ly-line.sc-ly-right,
        html[data-duet-sides="false"][data-ly-align="left"] #sc-ly-full .sc-ly-scroll .sc-ly-line.sc-ly-right {
            text-align: left;
            transform-origin: 0 50%;
        }

        html[data-duet-sides="false"][data-ly-align="right"] #sc-lyrics .sc-ly-scroll .sc-ly-line.sc-ly-right,
        html[data-duet-sides="false"][data-ly-align="right"] #sc-ly-full .sc-ly-scroll .sc-ly-line.sc-ly-right {
            text-align: right;
            transform-origin: 100% 50%;
        }

        html[data-ly-align="center"] .sc-ly-note,
        html[data-ly-align="right"] .sc-ly-note {
            text-align: inherit;
        }

        /* 40. Beautiful Lyrics / LiquidMusic visual pass.
           This keeps LiquidCloud's existing markup and timing classes, but uses the same
           visual language as the Spicetify lyrics page: glass surfaces, soft album colour,
           masked scrolling, a clear active vocal, and deliberately quiet surrounding lines. */
        :root {
            --lc-vocal-active: 1;
            --lc-vocal-idle: .48;
            --lc-vocal-sung: .42;
            --lc-vocal-background: .25;
            --lc-lyric-radius: 18px;
        }

        #sc-lyrics {
            isolation: isolate;
            background:
                radial-gradient(120% 80% at 50% -10%, rgba(255,255,255,.11), transparent 58%),
                rgba(17, 18, 20, .72) !important;
            border: 1px solid rgba(255,255,255,.10) !important;
            border-radius: var(--lc-lyric-radius) !important;
            box-shadow: 0 18px 55px rgba(0,0,0,.38), inset 0 1px 0 rgba(255,255,255,.055) !important;
        }

        #sc-lyrics::before,
        #sc-ly-full::before {
            content: "";
            position: absolute;
            inset: -14%;
            z-index: -1;
            pointer-events: none;
            background:
                radial-gradient(55% 45% at 15% 5%, rgba(98, 119, 255, .20), transparent 72%),
                radial-gradient(50% 55% at 90% 100%, rgba(255, 77, 142, .16), transparent 74%);
            filter: blur(34px) saturate(1.35);
            opacity: .9;
        }

        #sc-lyrics .sc-ly-scroll,
        .sc-lyf-lyrics .sc-ly-scroll {
            -webkit-mask-image: linear-gradient(to bottom, transparent 0%, #000 15%, #000 82%, transparent 100%);
            mask-image: linear-gradient(to bottom, transparent 0%, #000 15%, #000 82%, transparent 100%);
            scroll-behavior: smooth;
        }

        #sc-lyrics .sc-ly-line,
        .sc-lyf-lyrics .sc-ly-line {
            margin-bottom: .78em;
            line-height: 1.16;
            letter-spacing: -.025em !important;
            color: rgba(255,255,255,var(--lc-vocal-idle)) !important;
            text-shadow: none;
            transition: opacity .35s ease, color .35s ease, transform .5s cubic-bezier(.2,.9,.25,1), filter .5s ease;
        }

        #sc-lyrics .sc-ly-line.sc-past,
        .sc-lyf-lyrics .sc-ly-line.sc-past {
            color: rgba(255,255,255,var(--lc-vocal-sung)) !important;
        }

        #sc-lyrics .sc-ly-line.sc-active,
        .sc-lyf-lyrics .sc-ly-line.sc-active {
            color: rgba(255,255,255,var(--lc-vocal-active)) !important;
            transform: scale(1.045) !important;
            filter: none !important;
            text-shadow: 0 0 28px rgba(255,255,255,.18);
        }

        #sc-lyrics .sc-ly-line.sc-active .sc-l,
        .sc-lyf-lyrics .sc-ly-line.sc-active .sc-l {
            background-image: linear-gradient(90deg, #fff calc(var(--p, 100) * 1.12%), rgba(255,255,255,.44) calc(var(--p, 100) * 1.12% + 16%));
        }

        #sc-lyrics .sc-ly-line.sc-active .sc-title-hit .sc-l,
        .sc-lyf-lyrics .sc-ly-line.sc-active .sc-title-hit .sc-l {
            background-image: linear-gradient(90deg, var(--title-tone) calc(var(--p, 0) * 1%), rgba(255,255,255,.44) calc(var(--p, 0) * 1%)) !important;
            filter: none !important;
        }
        #sc-lyrics .sc-ly-line.sc-active .sc-title-hit,
        .sc-lyf-lyrics .sc-ly-line.sc-active .sc-title-hit {
            text-shadow: none;
        }
        #sc-lyrics .sc-ly-line.sc-active .sc-title-hit .sc-l.sc-title-lit,
        .sc-lyf-lyrics .sc-ly-line.sc-active .sc-title-hit .sc-l.sc-title-lit {
            filter: drop-shadow(0 0 calc(var(--p, 0) * .07px) var(--title-tone)) drop-shadow(0 0 calc(var(--p, 0) * .13px) var(--title-tone)) !important;
        }
        #sc-lyrics .sc-ly-line.sc-past .sc-title-hit .sc-l,
        .sc-lyf-lyrics .sc-ly-line.sc-past .sc-title-hit .sc-l {
            color: transparent;
            -webkit-text-fill-color: transparent;
            background-image: linear-gradient(var(--title-tone), var(--title-tone)) !important;
            -webkit-background-clip: text;
            background-clip: text;
        }
        #sc-lyrics .sc-ly-line.sc-past .sc-title-hit,
        .sc-lyf-lyrics .sc-ly-line.sc-past .sc-title-hit {
            text-shadow: none;
        }
        #sc-lyrics .sc-ly-line.sc-past .sc-title-hit .sc-l,
        .sc-lyf-lyrics .sc-ly-line.sc-past .sc-title-hit .sc-l {
            filter: drop-shadow(0 0 5px var(--title-tone)) !important;
        }
        @property --title-tone { syntax: '<color>'; inherits: false; initial-value: #ff9cbb; }
        @keyframes sc-title-dye {
            0%, 100% { --title-tone: var(--sc-title-1); }
            33.33% { --title-tone: var(--sc-title-2); }
            66.67% { --title-tone: var(--sc-title-3); }
        }
        #sc-lyrics .sc-title-hit .sc-l,
        .sc-lyf-lyrics .sc-title-hit .sc-l {
            animation: sc-title-dye 18s linear infinite;
            animation-delay: var(--title-delay, 0s);
            animation-play-state: paused;
        }
        #sc-lyrics .sc-ly-line.sc-active .sc-title-hit .sc-l,
        .sc-lyf-lyrics .sc-ly-line.sc-active .sc-title-hit .sc-l {
            animation-play-state: running;
        }

        #sc-lyrics .sc-ly-line:not(.sc-active) .sc-w,
        .sc-lyf-lyrics .sc-ly-line:not(.sc-active) .sc-w {
            filter: none;
        }

        .sc-lyf-bg {
            filter: blur(64px) saturate(1.55) brightness(calc(var(--lyf-brightness) * .92)) !important;
            transform: scale(1.06);
            opacity: .95;
        }

        #sc-ly-full {
            background: #0b0c0e !important;
            isolation: isolate;
        }

        .sc-lyf-stage {
            gap: clamp(28px, 5vw, 92px);
            padding-left: clamp(28px, 7vw, 120px);
            padding-right: clamp(28px, 7vw, 120px);
        }

        .sc-lyf-art {
            filter: drop-shadow(0 24px 55px rgba(0,0,0,.42));
        }

        .sc-lyf-cover img {
            border-radius: var(--lc-lyric-radius);
            box-shadow: 0 22px 60px rgba(0,0,0,.52), 0 0 0 1px rgba(255,255,255,.10);
        }

        .sc-lyf-title {
            font-size: clamp(24px, 2.2vw, 38px) !important;
            letter-spacing: -.035em;
        }

        .sc-lyf-artist {
            color: rgba(255,255,255,.62);
            letter-spacing: -.01em;
        }

        .sc-lyf-lyrics .sc-ly-scroll {
            padding-top: 34cqh !important;
            padding-bottom: 40cqh !important;
        }

        .sc-lyf-lyrics .sc-ly-line {
            font-size: clamp(24px, 2.7cqw, 48px) !important;
        }

        @media (max-width: 820px) {
            .sc-lyf-stage { gap: 22px; padding-left: 22px; padding-right: 22px; }
            #sc-lyrics .sc-ly-line { font-size: 22px; }
        }

        /* 41. LiquidMusic page shell.
           LiquidMusic is a whole-app material system, so the same treatment needs to reach
           navigation, library, content cards, track lists, settings, and the player—not just lyrics. */
        :root {
            --lm-bg-content: rgba(22,22,24,.62);
            --lm-glass-thick: rgba(30,30,32,.55);
            --lm-glass-regular: rgba(40,40,44,.50);
            --lm-glass-thin: rgba(44,44,48,.82);
            --lm-stroke: rgba(255,255,255,.08);
            --lm-highlight: rgba(255,255,255,.18);
            --lm-shadow: 0 8px 32px rgba(0,0,0,.35);
        }

        body::before {
            content: "";
            position: fixed;
            inset: 0;
            pointer-events: none;
            z-index: -2;
            background:
                radial-gradient(80% 70% at 12% 0%, color-mix(in srgb, var(--sc-accent) 22%, transparent), transparent 70%),
                radial-gradient(70% 75% at 100% 100%, rgba(255,255,255,.055), transparent 72%),
                #0c0d0f;
        }

        #lc-top-bar,
        #lc-left-bar,
        #app > .l-container.l-content,
        #sc-lyrics,
        #sc-settings {
            border-color: var(--lm-stroke) !important;
            box-shadow: var(--lm-shadow), inset 0 1px 0 rgba(255,255,255,.045) !important;
        }

        #lc-top-bar {
            background: var(--lm-glass-thick) !important;
            backdrop-filter: blur(38px) saturate(165%) !important;
            -webkit-backdrop-filter: blur(38px) saturate(165%) !important;
        }

        #lc-left-bar {
            background: var(--lm-glass-thick) !important;
            backdrop-filter: blur(34px) saturate(155%) !important;
            -webkit-backdrop-filter: blur(34px) saturate(155%) !important;
        }

        #lc-left-bar .sc-sidebar-row {
            border-radius: 13px;
            color: rgba(255,255,255,.68);
        }

        #lc-left-bar .sc-sidebar-row:hover,
        #lc-left-bar .sc-sidebar-row[aria-current="page"],
        #lc-left-bar .sc-sidebar-row.sc-selected {
            background: var(--lm-highlight) !important;
            color: #fff !important;
        }

        #app > .l-container.l-content {
            background: var(--lm-glass-regular) !important;
            backdrop-filter: blur(28px) saturate(145%) !important;
            -webkit-backdrop-filter: blur(28px) saturate(145%) !important;
        }

        #app > .l-container.l-content::before,
        #app > .l-container.l-content::after {
            pointer-events: none;
        }

        /* SoundCloud cards and list rows become the quiet, elevated surfaces used by LiquidMusic. */
        .sc-card,
        .sc-home-card,
        .trackItem,
        .soundList__item,
        .userList__item,
        .listenDetails__trackList > li,
        .sc-sidebar-liked-box,
        .sc-sidebar-thumb {
            border-radius: 12px !important;
        }

        .sc-card,
        .sc-home-card,
        .listenDetails__trackList > li {
            background: var(--lm-glass-thin) !important;
            border: 1px solid transparent !important;
            transition: background .22s ease, border-color .22s ease, transform .22s ease, box-shadow .22s ease;
        }

        .sc-card:hover,
        .sc-home-card:hover,
        .listenDetails__trackList > li:hover {
            background: rgba(255,255,255,.085) !important;
            border-color: var(--lm-stroke) !important;
            transform: translateY(-1px);
            box-shadow: 0 10px 28px rgba(0,0,0,.22);
        }

        .trackItem,
        .soundList__item {
            border-bottom-color: rgba(255,255,255,.065) !important;
        }

        .trackItem:hover,
        .soundList__item:hover {
            background: rgba(255,255,255,.065) !important;
        }

        .sc-card img,
        .sc-home-card img,
        .trackItem img,
        .soundList__item img {
            border-radius: 10px !important;
        }

        /* Pills, search, menus and settings share one material language. */
        .sc-top-search-wrap,
        #sc-settings,
        .sc-settings-section,
        .sc-settings-row,
        .sc-menu,
        .sc-modal,
        .sc-toast {
            background: var(--lm-glass-thick) !important;
            border-color: var(--lm-stroke) !important;
            backdrop-filter: blur(26px) saturate(155%) !important;
            -webkit-backdrop-filter: blur(26px) saturate(155%) !important;
        }

        .sc-top-search-wrap {
            background: rgba(255,255,255,.075) !important;
            border-color: rgba(255,255,255,.085) !important;
        }

        .sc-top-search-wrap:focus-within {
            background: rgba(255,255,255,.12) !important;
            border-color: color-mix(in srgb, var(--sc-accent) 65%, white) !important;
            box-shadow: 0 0 0 3px color-mix(in srgb, var(--sc-accent) 22%, transparent);
        }

        /* Floating LiquidMusic-style player pill. */
        div.playControls {
            filter: drop-shadow(0 16px 34px rgba(0,0,0,.35));
        }

        div.playControls section.playControls__inner,
        .playControls__wrapper {
            background: var(--lm-glass-thick) !important;
            border: 1px solid var(--lm-stroke) !important;
            border-radius: 18px !important;
            backdrop-filter: blur(34px) saturate(165%) !important;
            -webkit-backdrop-filter: blur(34px) saturate(165%) !important;
        }

        .playControls .sc-button-icon:hover,
        .playControls button:hover,
        .playControls a[role="button"]:hover {
            background: rgba(255,255,255,.09) !important;
            border-radius: 10px;
        }

        @media (prefers-reduced-transparency: reduce) {
            #lc-top-bar, #lc-left-bar, #app > .l-container.l-content, #sc-lyrics, #sc-settings,
            div.playControls section.playControls__inner, .playControls__wrapper {
                backdrop-filter: none !important;
                -webkit-backdrop-filter: none !important;
                background: #17181b !important;
            }
        }

        /* 42. LiquidMusic geometry (the visible page frame). */
        html {
            --sc-bar-h: 52px !important;
        }

        body {
            --sc-left: 352px !important;
            --sc-right: 430px !important;
            background: transparent !important;
        }

        #lc-top-bar {
            top: 10px !important;
            left: 10px !important;
            width: calc(100vw - 20px) !important;
            height: 52px !important;
            padding: 0 14px !important;
            border: 1px solid rgba(255,255,255,.11) !important;
            border-radius: 20px !important;
            background: rgba(30,30,32,.56) !important;
            box-shadow: 0 8px 32px rgba(0,0,0,.24), inset 0 1px 0 rgba(255,255,255,.18) !important;
        }

        .sc-top-left,
        .sc-top-nav-right {
            gap: 8px !important;
        }

        .sc-top-logo,
        .sc-top-icon,
        .sc-top-profile-btn {
            width: 40px !important;
            height: 40px !important;
            padding: 0 !important;
            justify-content: center !important;
            border-radius: 999px !important;
            background: rgba(120,120,128,.18) !important;
            border: 1px solid rgba(255,255,255,.06) !important;
            box-shadow: inset 0 1px 0 rgba(255,255,255,.10) !important;
        }

        .sc-top-logo svg { width: 23px !important; height: 23px !important; }
        .sc-top-profile-btn img { width: 32px !important; height: 32px !important; }
        .sc-top-profile-name { display: none !important; }

        .sc-top-search-wrap {
            width: min(620px, 46vw) !important;
            height: 40px !important;
            margin: 0 auto !important;
            padding: 0 16px !important;
            border-radius: 999px !important;
            background: rgba(44,44,48,.72) !important;
            box-shadow: inset 0 0 0 1px rgba(255,255,255,.08), inset 0 1px 0 rgba(255,255,255,.12) !important;
        }

        #lc-left-bar {
            top: calc(var(--sc-bar-h) + 20px) !important;
            left: 10px !important;
            bottom: 10px !important;
            width: 352px !important;
            border-radius: 20px !important;
            padding: 18px 12px !important;
            background: rgba(30,30,32,.55) !important;
        }

        #lc-left-bar:not(.expanded) { width: 72px !important; }
        #lc-left-bar.expanded .sc-sidebar-row,
        #lc-left-bar.expanded .sc-lib-head,
        #lc-left-bar.expanded .sc-lib-chips { width: 100% !important; }

        #app {
            top: calc(var(--sc-bar-h) + 20px) !important;
            bottom: 10px !important;
            border-radius: 20px !important;
        }

        #app > .l-container.l-content {
            min-height: 100% !important;
            padding: 30px 34px 130px !important;
            border-radius: 20px !important;
            background: rgba(22,22,24,.62) !important;
        }

        #sc-lyrics {
            top: calc(var(--sc-bar-h) + 20px) !important;
            right: 10px !important;
            bottom: 10px !important;
            width: var(--sc-right) !important;
            border-radius: 20px !important;
            background:
                linear-gradient(155deg,
                    color-mix(in srgb, var(--sc-accent) 38%, #24151d),
                    color-mix(in srgb, var(--sc-accent) 24%, #151519) 54%,
                    #17151b 100%) !important;
        }

        div.playControls {
            left: 50% !important;
            right: auto !important;
            bottom: 18px !important;
            width: min(760px, calc(100vw - 40px)) !important;
            transform: translateX(-50%) !important;
            z-index: 10000 !important;
        }

        div.playControls section.playControls__inner,
        .playControls__wrapper {
            min-height: 76px !important;
            border-radius: 999px !important;
            background: rgba(44,44,48,.70) !important;
        }

        @media (max-width: 1100px) {
            body { --sc-right: 360px !important; --sc-left: 300px !important; }
            #lc-left-bar { width: 300px !important; }
        }

        /* The legacy expanded-state selector is more specific than body above; keep the three-column
           proportions stable after the library finishes restoring its saved state. */
        body.sc-sidebar-is-expanded {
            --sc-left: 352px !important;
        }

        #lc-left-bar.expanded .sc-lib-head {
            padding: 2px 4px 14px !important;
        }

        #lc-left-bar.expanded .sc-lib-toggle span {
            font-size: 26px !important;
            letter-spacing: -.035em !important;
        }

        #lc-left-bar.expanded .sc-lib-create {
            width: auto !important;
            height: 38px !important;
            padding: 0 14px 0 10px !important;
            justify-content: center !important;
            border-radius: 999px !important;
            background: rgba(120,120,128,.18) !important;
        }

        #lc-left-bar.expanded .sc-lib-create span {
            display: inline !important;
            font-size: 13px !important;
            font-weight: 700 !important;
        }

        #lc-left-bar.expanded .sc-lib-chips {
            padding: 4px 4px 16px !important;
        }

        #lc-left-bar.expanded .sc-lib-chips button {
            flex: 1 1 0;
            min-height: 36px;
            border-radius: 999px !important;
            background: rgba(120,120,128,.18) !important;
        }

        /* Route-specific surfaces: the shell stays LiquidMusic-like while SoundCloud's
           playlist/search/artist content keeps its native information hierarchy. */
        #lc-dynamic-bg {
            filter: blur(calc(var(--sc-bg-blur, 80) * 1px)) saturate(1.55) brightness(.48) !important;
            transform: scale(1.08);
        }

        .listenDetails,
        .listenDetails__trackList,
        .userMain__content,
        .userMain__content .soundList {
            background: transparent !important;
        }

        .listenDetails__trackList > li,
        .listenDetails__trackList .trackItem {
            min-height: 56px !important;
            margin: 2px 0 !important;
            padding-top: 6px !important;
            padding-bottom: 6px !important;
            border: 1px solid transparent !important;
            border-radius: 10px !important;
            transition: background .18s ease, border-color .18s ease !important;
        }

        .listenDetails__trackList > li:hover,
        .listenDetails__trackList .trackItem:hover,
        .listenDetails__trackList .trackItem.m-active {
            background: rgba(255,255,255,.075) !important;
            border-color: rgba(255,255,255,.08) !important;
        }

        .listenDetails__trackList .trackItem__number,
        .listenDetails__trackList .trackItem__title,
        .listenDetails__trackList .trackItem__username,
        .listenDetails__trackList .trackItem__additional {
            color: rgba(255,255,255,.82) !important;
        }

        .listenDetails__trackList .trackItem__title {
            font-size: 14px !important;
            font-weight: 600 !important;
            letter-spacing: -.01em !important;
        }

        .listenDetails__trackList .trackItem__username,
        .listenDetails__trackList .trackItem__meta,
        .listenDetails__trackList .trackItem__duration {
            color: rgba(235,235,245,.58) !important;
            font-size: 12px !important;
        }

        .sc-tile,
        .sc-pop-col,
        .sc-artist-popular,
        .sc-artist-fans {
            border-radius: 14px !important;
            background: rgba(44,44,48,.48) !important;
            border: 1px solid rgba(255,255,255,.06) !important;
            box-shadow: 0 8px 28px rgba(0,0,0,.18) !important;
        }

        .sc-tile:hover {
            background: rgba(255,255,255,.09) !important;
            transform: translateY(-2px);
        }

        /* Now Playing card above the lyrics stream, matching LiquidMusic's right panel. */
        .sc-ly-npv {
            position: absolute;
            z-index: 3;
            top: 0;
            left: 0;
            right: 0;
            padding: 22px 22px 0;
            background: linear-gradient(to bottom, rgba(30,30,32,.98) 0%, rgba(30,30,32,.90) 76%, transparent 100%);
            pointer-events: none;
        }

        .sc-ly-npv-top,
        .sc-ly-npv-tabs {
            display: flex;
            align-items: center;
            justify-content: space-between;
            color: rgba(235,235,245,.62);
            font-size: 12px;
            font-weight: 600 !important;
            letter-spacing: .01em;
        }

        .sc-ly-npv-more {
            pointer-events: auto;
            border: 0;
            background: transparent;
            color: rgba(235,235,245,.65);
            font-size: 16px;
            letter-spacing: 2px;
            cursor: pointer;
        }

        .sc-ly-npv-art {
            display: block;
            width: 100%;
            aspect-ratio: 1;
            margin: 14px 0 16px;
            border-radius: 12px;
            object-fit: cover;
            background: rgba(255,255,255,.06);
            box-shadow: 0 16px 34px rgba(0,0,0,.34);
        }

        .sc-ly-npv-title {
            overflow: hidden;
            color: #fff;
            font-size: 22px;
            font-weight: 700 !important;
            letter-spacing: -.03em;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .sc-ly-npv-artist {
            margin-top: 4px;
            overflow: hidden;
            color: rgba(235,235,245,.60);
            font-size: 13px;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .sc-ly-npv-tabs {
            justify-content: flex-start;
            gap: 10px;
            margin-top: 22px;
            color: #fff;
        }

        .sc-ly-npv-rule {
            height: 1px;
            flex: 1;
            background: rgba(255,255,255,.12);
        }

        #sc-lyrics .sc-ly-body {
            inset: 600px 0 0;
            z-index: 1;
        }

        #sc-lyrics .sc-ly-body .sc-ly-scroll {
            padding-top: 24px;
        }

        @media (max-height: 800px) {
            .sc-ly-npv-art { width: 42%; }
            .sc-ly-npv { padding-bottom: 8px; }
            #sc-lyrics .sc-ly-body { inset: 430px 0 0; }
        }

        /* The outer player is the viewport-wide positioning layer; only its inner surface is centered. */
        div.playControls {
            left: 0 !important;
            width: 100vw !important;
            transform: none !important;
        }

        div.playControls section.playControls__inner {
            left: 50% !important;
            width: min(900px, calc(100vw - 40px)) !important;
            height: 84px !important;
            transform: translateX(-50%) !important;
        }

        /* LiquidMusic keeps its player controls visible; do not let LiquidCloud's optional hover
           minimiser collapse the pill into an empty capsule. */
        body[data-lyf-bar="hover"] section.playControls__inner,
        body[data-lyf-bar="hover"] div.playControls section.playControls__inner {
            transform: translateX(-50%) !important;
            opacity: 1 !important;
            border-radius: 42px !important;
        }

        body[data-lyf-bar="hover"] section.playControls__inner .playControls__wrapper {
            opacity: 1 !important;
        }

        /* Match LiquidMusic's wider library rail and leave a real gutter before the content surface. */
        body {
            --sc-left: 108px !important;
        }

        body.sc-sidebar-is-expanded {
            --sc-left: 400px !important;
        }

        #lc-left-bar {
            width: 108px !important;
            z-index: 1001 !important;
        }

        #lc-left-bar.expanded {
            width: 400px !important;
        }

        #lc-left-bar:not(.expanded) .sc-sidebar-text-wrap,
        #lc-left-bar:not(.expanded) .sc-lib-toggle span,
        #lc-left-bar:not(.expanded) .sc-lib-create span,
        #lc-left-bar:not(.expanded) .sc-lib-chips {
            opacity: 0 !important;
            pointer-events: none !important;
        }

        #app {
            left: calc(var(--sc-left) + 10px) !important;
        }

        /* LiquidMusic top toolbar geometry. */
        #lc-top-bar {
            background: linear-gradient(100deg, rgba(58, 15, 31, .74), rgba(18, 18, 24, .82) 48%, rgba(77, 45, 18, .68)) !important;
            border-bottom-color: rgba(255,255,255,.10) !important;
            box-shadow: 0 8px 30px rgba(0,0,0,.22) !important;
        }
        .sc-top-left,
        .sc-top-nav-right,
        .sc-top-center,
        .sc-top-history {
            display: flex !important;
            align-items: center !important;
        }

        .sc-top-left { gap: 8px !important; }
        .sc-top-center { position: absolute; left: 50%; transform: translateX(-50%); gap: 10px; }
        .sc-top-history {
            height: 40px;
            padding: 0 4px;
            border-radius: 999px;
            background: rgba(44,44,48,.54);
            border: 1px solid rgba(255,255,255,.08);
        }

        .sc-top-more,
        .sc-top-history-btn,
        .sc-top-tool,
        .sc-top-home {
            display: flex;
            align-items: center;
            justify-content: center;
            width: 38px;
            height: 38px;
            padding: 0;
            border: 0;
            border-radius: 999px;
            background: transparent;
            color: rgba(235,235,245,.72);
            font-size: 23px;
            cursor: pointer;
            text-decoration: none;
        }

        .sc-top-more { width: 30px; font-size: 18px; letter-spacing: 2px; }
        .sc-top-history-btn { width: 32px; font-size: 34px; line-height: 1; }
        .sc-top-tool { background: rgba(44,44,48,.54); border: 1px solid rgba(255,255,255,.08); }
        .sc-top-home { background: rgba(44,44,48,.72); border: 1px solid rgba(255,255,255,.10); }
        .sc-top-home svg { width: 20px; height: 20px; }
        .sc-top-tool svg { width: 19px; height: 19px; }
        .sc-top-profile-btn { margin-left: 2px !important; padding: 3px !important; }
        .sc-top-profile-name { display: none !important; }
        .sc-top-profile-btn img { width: 32px !important; height: 32px !important; }
        .sc-top-more:hover,
        .sc-top-history-btn:hover,
        .sc-top-tool:hover,
        .sc-top-home:hover { background: rgba(255,255,255,.12); color: #fff; }

        .sc-top-center .sc-top-search-wrap {
            width: min(520px, 38vw) !important;
            height: 40px !important;
            margin: 0 !important;
        }

        /* 43. The topbar is an invisible Spotify-style frame: it owns the controls and
           keeps the content below it, but contributes no opaque panel of its own. */
        html { --sc-bar-h: 64px !important; }
        #lc-top-bar {
            display: flex !important;
            top: 0 !important;
            left: 0 !important;
            width: 100vw !important;
            height: var(--sc-bar-h) !important;
            padding: 0 24px !important;
            background: transparent !important;
            border: 0 !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            -webkit-backdrop-filter: none !important;
        }
        #lc-top-bar .sc-top-tool[title="Shop"] { display: none !important; }
        #lc-left-bar,
        #app,
        #sc-lyrics {
            /* Spotify seats the three panels immediately beneath its 64px
               control frame; the old extra 16px made ours look detached. */
            top: var(--sc-bar-h) !important;
        }
        #app > .l-container.l-content {
            padding-top: 24px !important;
        }

        /* Spicetify's three columns breathe with a consistent 12px gutter. */
        body { --sc-panel-gap: 12px !important; }
        #app {
            left: calc(var(--sc-left) + 28px) !important;
            right: calc(var(--sc-right) + var(--sc-panel-gap)) !important;
            scrollbar-width: none !important;
            background: transparent !important;
        }
        #app::-webkit-scrollbar { width: 0 !important; height: 0 !important; }
        #app > .l-container.l-content {
            margin-left: 12px !important;
            margin-right: 12px !important;
            width: calc(100% - 24px) !important;
        }
        #lc-left-bar { padding-top: 12px !important; padding-bottom: 12px !important; }

        /* Expanded library header and controls follow the Spicetify proportions. */
        #lc-left-bar.expanded .sc-lib-head {
            padding: 0 52px 0 12px !important;
            position: relative !important;
        }
        #lc-left-bar.expanded .sc-lib-toggle {
            padding-left: 0 !important;
            gap: 0 !important;
        }
        #lc-left-bar.expanded .sc-lib-toggle svg { display: none !important; }
        #lc-left-bar.expanded .sc-lib-toggle span {
            font-size: 28px !important;
            letter-spacing: -.04em !important;
        }
        #lc-left-bar.expanded .sc-lib-create {
            margin-right: 0 !important;
            height: 40px !important;
            padding: 0 14px !important;
        }
        .sc-lib-tools {
            display: flex !important;
            align-items: center !important;
            width: 100% !important;
            height: 44px !important;
            padding: 0 14px !important;
            box-sizing: border-box !important;
            color: rgba(255,255,255,.62) !important;
        }
        .sc-lib-tools button {
            display: flex !important;
            align-items: center !important;
            justify-content: center !important;
            width: 28px !important;
            height: 28px !important;
            padding: 0 !important;
            border: 0 !important;
            background: transparent !important;
            color: inherit !important;
            cursor: pointer !important;
        }
        #lc-left-bar:not(.expanded) .sc-lib-tools { display: none !important; }
        .sc-lib-tools svg { width: 20px !important; height: 20px !important; }
        .sc-lib-recents {
            margin-left: auto !important;
            font-size: 14px !important;
            font-weight: 600 !important;
        }
        .sc-lib-sort { margin-left: 6px !important; }
        #lc-left-bar.expanded .sc-sidebar-row {
            width: calc(100% - 24px) !important;
            height: 62px !important;
            margin: 2px 12px !important;
            border-radius: 12px !important;
        }

        /* Match the library's quieter, evenly spaced list rhythm. */
        #lc-left-bar.expanded .sc-lib-chips { margin-bottom: 12px !important; }
        #lc-left-bar.expanded .sc-sidebar-row {
            height: 62px !important;
            margin-top: 2px !important;
            margin-bottom: 2px !important;
        }

        /* The hero action row shares the same left edge as the play button. */
        .listenEngagement__footer {
            margin-left: 72px !important;
            justify-content: flex-start !important;
            gap: 14px !important;
        }

        /* One visible glass surface for the player; the wrapper is only a layout container. */
        div.playControls .playControls__wrapper {
            background: transparent !important;
            border: 0 !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            -webkit-backdrop-filter: none !important;
        }
        div.playControls section.playControls__inner {
            border-radius: 999px !important;
        }
        /* 42. LiquidMusic parity pass: library chips, playlist header, track table and the Now Playing column
               laid out like LiquidMusic on Spotify. */

        /* Library: compact filter chips that size to their label */
        #lc-left-bar.expanded .sc-lib-chips {
            display: flex !important;
            justify-content: flex-start !important;
            gap: 8px !important;
            width: auto !important;
            padding: 0 16px !important;
            margin: 2px 0 10px !important;
        }
        #lc-left-bar.expanded .sc-lib-chips button {
            flex: 0 0 auto !important;
            width: auto !important;
            height: 32px !important;
            padding: 0 12px !important;
            border-radius: 999px !important;
            background: rgba(255,255,255,.08) !important;
            color: #fff !important;
            font-size: 13px !important;
            font-weight: 600 !important;
        }
        #lc-left-bar.expanded .sc-lib-chips button:hover { background: rgba(255,255,255,.14) !important; }
        #lc-left-bar[data-filter="playlist"] .sc-lib-chips button[data-filter="playlist"],
        #lc-left-bar[data-filter="artist"] .sc-lib-chips button[data-filter="artist"] {
            background: #fff !important;
            color: #000 !important;
        }
        #lc-left-bar.expanded .sc-sidebar-row {
            height: 56px !important;
            margin: 0 8px !important;
            width: calc(100% - 16px) !important;
            padding: 0 8px !important;
            border-radius: 8px !important;
        }
        #lc-left-bar.expanded .sc-sidebar-row .sc-sidebar-icon-box,
        #lc-left-bar.expanded .sc-sidebar-row img {
            width: 48px !important;
            height: 48px !important;
            border-radius: 6px !important;
        }
        #lc-left-bar .sc-sidebar-title { font-size: 14px !important; font-weight: 500 !important; }
        #lc-left-bar .sc-sidebar-item-sub { font-size: 12.5px !important; color: rgba(255,255,255,.6) !important; }
        #lc-left-bar .sc-sidebar-row[aria-current="page"],
        #lc-left-bar .sc-sidebar-row.sc-selected {
            background: color-mix(in srgb, var(--sc-accent, #e8344e) 16%, rgba(255,255,255,.08)) !important;
        }
        #lc-left-bar .sc-sidebar-row[aria-current="page"] .sc-sidebar-title,
        #lc-left-bar .sc-sidebar-row.sc-selected .sc-sidebar-title {
            color: color-mix(in srgb, var(--sc-accent, #e8344e) 55%, #fff) !important;
        }

        /* Playlist header: a lighter band behind the artwork that fades into the list */
        .fullListenHero {
            margin: -25px -35px 0 !important;
            padding: 25px 35px 0 !important;
            border-radius: 20px 20px 0 0 !important;
            background: linear-gradient(to bottom,
                color-mix(in srgb, var(--sc-accent, #e8344e) 12%, rgba(255,255,255,.12)) 0%,
                rgba(255,255,255,.07) 75%,
                rgba(255,255,255,.02) 100%) !important;
        }
        .fullListenHero .listenArtworkWrapper,
        .fullListenHero .listenArtworkWrapper .image,
        .fullListenHero .listenArtworkWrapper .sc-artwork {
            border-radius: 6px !important;
        }
        .fullListenHero .listenArtworkWrapper {
            box-shadow: 0 8px 40px rgba(0,0,0,.5) !important;
        }

        /* Action row: a big play button, then roomy outline icons */
        .listenEngagement__footer {
            margin-left: 80px !important;
            gap: 20px !important;
        }
        .listenEngagement__footer .sc-button-group {
            display: flex !important;
            gap: 14px !important;
        }
        .listenEngagement__footer .sc-button {
            width: 40px !important;
            height: 40px !important;
            background: transparent !important;
            border: 0 !important;
            color: rgba(255,255,255,.72) !important;
        }
        .listenEngagement__footer .sc-button:hover { color: #fff !important; transform: scale(1.06); }
        .listenEngagement__footer .sc-button-group .sc-button > div {
            display: flex !important;
            align-items: center !important;
            justify-content: center !important;
            width: 40px !important;
            height: 40px !important;
        }
        .listenEngagement__footer .sc-button-group .sc-button svg {
            width: 20px !important;
            height: 20px !important;
            transform: scale(1.3) !important;
        }

        /* Track table: sentence-case column labels over a hairline, Spotify-sized rows */
        .sc-tp-head {
            height: 36px !important;
            margin-bottom: 8px !important;
            border-bottom: 1px solid rgba(255,255,255,.10) !important;
            color: rgba(255,255,255,.6) !important;
            font-size: 13px !important;
            font-weight: 500 !important;
            text-transform: none !important;
            letter-spacing: 0 !important;
        }
        .sc-tp-head *,
        .sc-tp-head .sc-row-plays,
        .sc-tp-head .sc-row-added {
            text-transform: none !important;
            letter-spacing: 0 !important;
            font-size: 13px !important;
            font-weight: 500 !important;
            color: rgba(255,255,255,.6) !important;
        }
        .listenDetails__trackList .trackItem,
        .trackList__item {
            border-radius: 6px !important;
        }
        .listenDetails__trackList .trackItem:hover,
        .trackList__item:hover {
            background: rgba(255,255,255,.07) !important;
        }
        .listenDetails__trackList .trackItem__title {
            font-size: 15px !important;
            font-weight: 400 !important;
            color: #fff !important;
        }
        .listenDetails__trackList .trackItem__username {
            font-size: 13px !important;
            color: rgba(255,255,255,.6) !important;
        }
        .listenDetails__trackList .trackItem__number {
            font-size: 15px !important;
            color: rgba(255,255,255,.6) !important;
        }

        /* Now Playing column: one scrolling column of cards instead of a fixed header over the lyrics */
        #sc-lyrics {
            display: flex !important;
            flex-direction: column !important;
            overflow-y: auto !important;
            overflow-x: hidden !important;
            scrollbar-width: none !important;
            box-sizing: border-box !important;
            padding: 0 14px 14px !important;
        }
        #sc-lyrics::-webkit-scrollbar { display: none; }
        #sc-lyrics .sc-ly-npv {
            position: static !important;
            flex: 0 0 auto !important;
            padding: 18px 2px 0 !important;
            background: none !important;
            pointer-events: auto !important;
        }
        #sc-lyrics .sc-ly-npv-top {
            color: #fff !important;
            font-size: 15px !important;
            font-weight: 700 !important;
            letter-spacing: -.01em !important;
        }
        #sc-lyrics .sc-ly-npv-art {
            margin: 14px 0 18px !important;
            border-radius: 10px !important;
            box-shadow: 0 10px 30px rgba(0,0,0,.35) !important;
        }
        #sc-lyrics .sc-ly-npv-title {
            font-size: 24px !important;
            font-weight: 800 !important;
            letter-spacing: -.02em !important;
            line-height: 1.2 !important;
        }
        #sc-lyrics .sc-ly-npv-artist {
            margin-top: 2px !important;
            font-size: 15px !important;
            color: color-mix(in srgb, var(--sc-accent, #e8344e) 60%, #fff) !important;
        }
        #sc-lyrics .sc-ly-npv-tabs { display: none !important; }

        /* the lyrics card */
        #sc-lyrics .sc-ly-body {
            position: relative !important;
            inset: auto !important;
            flex: 1 0 320px !important;
            margin-top: 18px !important;
            border-radius: 14px !important;
            overflow: hidden !important;
            background: color-mix(in srgb, var(--sc-accent, #e8344e) 22%, rgba(255,255,255,.06)) !important;
            container-type: size;
        }
        #sc-lyrics .sc-ly-body::before {
            content: "Lyrics";
            position: absolute;
            z-index: 2;
            top: 0;
            left: 0;
            right: 0;
            padding: 16px 18px 26px;
            color: #fff;
            font-size: 16px;
            font-weight: 700;
            background: linear-gradient(to bottom, color-mix(in srgb, var(--sc-accent, #e8344e) 18%, #1c1c1e) 55%, transparent);
            border-radius: 14px 14px 0 0;
            pointer-events: none;
        }
        #sc-lyrics .sc-ly-body .sc-ly-scroll {
            padding: 38cqh 20px 55cqh !important;
            -webkit-mask-image: linear-gradient(to bottom, transparent 0%, #000 22%, #000 78%, transparent 100%) !important;
            mask-image: linear-gradient(to bottom, transparent 0%, #000 22%, #000 78%, transparent 100%) !important;
        }
        #sc-lyrics.sc-ly-plain .sc-ly-body .sc-ly-scroll { padding-top: 60px !important; padding-bottom: 40px !important; }
        #sc-lyrics .sc-ly-line { font-size: 24px !important; line-height: 1.25 !important; }
        /* the card reads from the left like LiquidMusic's; the Alignment setting still applies to full screen */
        html[data-ly-align] #sc-lyrics .sc-ly-body .sc-ly-scroll .sc-ly-line {
            text-align: left;
            transform-origin: 0 50%;
        }
        html[data-ly-align] #sc-lyrics .sc-ly-body .sc-ly-scroll .sc-ly-line.sc-ly-right {
            text-align: right;
            transform-origin: 100% 50%;
        }
        #sc-lyrics .sc-ly-empty {
            position: absolute;
            inset: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 0 24px;
            text-align: center;
        }
        #sc-lyrics .sc-ly-fs-btn {
            position: absolute !important;
            z-index: 3 !important;
            top: auto !important;
        }

        /* 44. Final panel geometry: keep the glass surfaces themselves separated. */
        #app { background: transparent !important; }
        #app > .l-container.l-content {
            margin-left: 14px !important;
            margin-right: 14px !important;
            width: calc(100% - 28px) !important;
        }
        #app::-webkit-scrollbar { width: 0 !important; height: 0 !important; }
        #app { scrollbar-width: none !important; }

        /* Equal 16px visual gutters in both library states. The expanded and collapsed
           rails have different physical widths, so their app offsets must be explicit. */
        body.sc-sidebar-is-expanded #app {
            left: calc(var(--sc-left) + 36px) !important;
        }
        body:not(.sc-sidebar-is-expanded) #app {
            left: calc(var(--sc-left) - 2px) !important;
        }

        /* 48. Single source of truth for the desktop panel geometry.
           At a 1920px viewport this yields: library 10..430, gutter 10,
           main 440..1480, gutter 10, lyrics 1490..1910. */
        body {
            --sc-left: 108px !important;
            --sc-right: 416px !important;
            --sc-panel-gap: 10px !important;
        }
        body.sc-sidebar-is-expanded { --sc-left: 400px !important; }
        #lc-left-bar:not(.expanded) { width: 108px !important; }
        #lc-left-bar.expanded { width: 420px !important; }
        body.sc-sidebar-is-expanded #app {
            left: calc(var(--sc-left) + 28px) !important;
        }
        body:not(.sc-sidebar-is-expanded) #app {
            left: calc(var(--sc-left) + 8px) !important;
        }
        #app > .l-container.l-content {
            margin-left: 12px !important;
            margin-right: 12px !important;
            width: calc(100% - 24px) !important;
        }
        #sc-lyrics {
            right: 10px !important;
            width: 420px !important;
        }

        /* LiquidMusic leaves the top control frame transparent: only the controls
           themselves read as glass, while the navigation region blends into the
           page background. */
        #lc-top-bar {
            background: transparent !important;
            border-color: transparent !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            -webkit-backdrop-filter: none !important;
        }

        /* 47. Lift the playlist hero into the reference position. The content shell already
           owns the panel padding; the hero must not add a second vertical band on top. */
        .fullListenHero {
            margin-top: 0 !important;
            padding-top: 0 !important;
        }
        .fullHero__foreground {
            transform: translate(-28px, -78px) !important;
            width: calc(100% + 28px) !important;
            margin-bottom: -78px !important;
            min-height: 340px !important;
            padding-top: 0 !important;
            grid-template-rows: 1fr auto auto 72px !important;
        }

        /* 46. Playlist reference layout. */
        .fullHero {
            --sc-hero-art: 255px !important;
        }
        .fullHero__foreground {
            min-height: 368px !important;
            padding: 26px 28px 0 !important;
            grid-template-columns: 255px 26px auto auto auto 1fr !important;
            grid-template-rows: 1fr auto auto 92px !important;
        }
        .fullHero__artwork,
        .fullHero__artwork .listenArtworkWrapper,
        .fullHero__artwork .listenArtworkWrapper__artwork,
        .fullHero__artwork .image,
        .fullHero__artwork span.sc-artwork {
            width: 255px !important;
            height: 255px !important;
            border-radius: 10px !important;
        }
        .fullHero .soundTitle__title,
        .fullHero .soundTitle__title span {
            font-size: clamp(42px, 4.2vw, 64px) !important;
            line-height: 1.02 !important;
        }
        .fullHero__foreground::before { font-size: 14px !important; }
        .fullHero .soundTitle__username,
        .fullHero__tracksSummary .genericTrackCount > div,
        .fullHero__info,
        .fullHero__info time,
        .fullHero__info span,
        .fullHero__info a { font-size: 14px !important; }

        .listenEngagement__footer .sc-button-group { gap: 18px !important; }
        .listenEngagement__footer .sc-button { width: 42px !important; height: 42px !important; }

        .sc-tp-head {
            grid-template-columns: 42px minmax(260px, 1.6fr) 1.05fr 1fr 56px !important;
            padding: 0 26px !important;
        }
        .sc-tp-row {
            grid-template-columns: 42px minmax(260px, 1.6fr) 1.05fr 1fr 56px !important;
            min-height: 62px !important;
            padding: 0 26px !important;
            border-bottom: 1px solid rgba(255,255,255,.10) !important;
            border-radius: 0 !important;
        }
        .sc-tp-row:hover { background: rgba(255,255,255,.045) !important; }
        .sc-tp-row .sc-row-title { font-size: 15px !important; }
        .sc-tp-row .sc-row-artist,
        .sc-tp-row .sc-row-album,
        .sc-tp-row .sc-row-added,
        .sc-tp-row .sc-row-duration { font-size: 13px !important; color: rgba(255,255,255,.62) !important; }

        /* Final hero position after the playlist reference rules above. */
        .fullListenHero { margin-top: 0 !important; padding-top: 0 !important; }
        .fullHero__foreground {
            transform: translate(-28px, -78px) !important;
            width: calc(100% + 28px) !important;
            margin-bottom: -78px !important;
            min-height: 340px !important;
            padding-top: 0 !important;
            grid-template-rows: 1fr auto auto 72px !important;
        }
        .fullListenHero {
            background: linear-gradient(to bottom,
                color-mix(in srgb, var(--sc-accent, #e8344e) 16%, rgba(255,255,255,.12)) 0,
                rgba(255,255,255,.055) 250px,
                rgba(255,255,255,0) 330px) !important;
        }

        /* Library rows: reserve the artwork column so titles never sit on top of covers. */
        #lc-left-bar.expanded .sc-sidebar-row {
            padding-left: 8px !important;
            padding-right: 8px !important;
        }
        #lc-left-bar.expanded .sc-sidebar-row .sc-sidebar-icon-box {
            flex: 0 0 48px !important;
            width: 48px !important;
            height: 48px !important;
            margin-right: 10px !important;
        }
        #lc-left-bar.expanded .sc-sidebar-row .sc-sidebar-text-wrap {
            min-width: 0 !important;
            flex: 1 1 auto !important;
        }

        /* Playlist actions share the play button's baseline. */
        .listenEngagement__footer {
            margin: -56px 0 24px 72px !important;
            align-self: flex-start !important;
            justify-content: flex-start !important;
        }

        /* Spotify playlist table: keep the number in its own left column, then use
           title / album / date / duration columns. SoundCloud's play-count and like
           affordances are intentionally removed from playlist rows to match Spotify. */
        .listenDetails__trackList .trackItem {
            grid-template-columns: 48px 40px minmax(280px, 1.8fr) minmax(420px, 2.2fr) !important;
            min-height: 60px !important;
            padding: 8px 22px 8px 0 !important;
            gap: 14px !important;
            border-bottom: 1px solid rgba(255,255,255,.12) !important;
            border-radius: 0 !important;
        }
        .listenDetails__trackList .trackItem__numberWrapper {
            grid-column: 1 !important;
            grid-row: 1 !important;
            width: 48px !important;
            display: flex !important;
            align-items: center !important;
            justify-content: flex-end !important;
            padding-right: 12px !important;
            box-sizing: border-box !important;
        }
        .listenDetails__trackList .trackItem__number,
        .listenDetails__trackList .trackItem__number .trackItem__separator {
            display: inline !important;
            width: auto !important;
            white-space: nowrap !important;
        }
        .listenDetails__trackList .trackItem__number {
            position: relative !important;
            z-index: 1 !important;
            text-align: right !important;
            font-variant-numeric: tabular-nums !important;
        }
        .listenDetails__trackList .trackItem__number .trackItem__separator {
            display: inline-block !important;
            margin-left: 3px !important;
        }
        .listenDetails__trackList .trackItem__image,
        .listenDetails__trackList .trackItem__image img,
        .listenDetails__trackList .trackItem__image .image,
        .listenDetails__trackList .trackItem__image span.sc-artwork {
            width: 40px !important;
            height: 40px !important;
        }
        .listenDetails__trackList .trackItem__trackTitle,
        .listenDetails__trackList .trackItem__title {
            font-size: 15px !important;
            line-height: 1.25 !important;
            font-weight: 600 !important;
        }
        .listenDetails__trackList .trackItem__username { font-size: 13px !important; }
        .listenDetails__trackList .trackItem__additional {
            grid-column: 4 !important;
            grid-template-columns: minmax(150px, 1fr) minmax(150px, 1fr) 64px !important;
            width: 100% !important;
        }
        .listenDetails__trackList .sc-tp-head {
            grid-template-columns: 48px 40px minmax(280px, 1.8fr) minmax(420px, 2.2fr) !important;
            min-height: 42px !important;
            padding: 0 22px 0 0 !important;
            gap: 14px !important;
        }
        .listenDetails__trackList .sc-tp-head .sc-row-right {
            grid-column: 4 !important;
            grid-template-columns: minmax(150px, 1fr) minmax(150px, 1fr) 64px !important;
            width: 100% !important;
        }
        .listenDetails__trackList .sc-tp-head .sc-row-album { grid-column: 1 !important; }
        .listenDetails__trackList .sc-tp-head .sc-row-added { grid-column: 2 !important; padding-left: 0 !important; }
        .listenDetails__trackList .sc-tp-head .sc-row-dur { grid-column: 3 !important; justify-self: end !important; }
        .listenDetails__trackList .sc-tp-head .sc-row-plays,
        .listenDetails__trackList .sc-tp-head .sc-row-like-slot { display: none !important; }
        .listenDetails__trackList .trackItem__additional > .sc-button,
        .listenDetails__trackList .trackItem__additional .trackItem__playCount,
        .listenDetails__trackList .trackItem__additional .sc-button-like {
            display: none !important;
        }
        .listenDetails__trackList .trackItem__playCount,
        .listenDetails__trackList .trackItem .sc-button-like,
        .listenDetails__trackList .trackItem .sc-button-like.sc-button-selected,
        .listenDetails__trackList .trackItem__additional .sc-button-like {
            display: none !important;
            visibility: hidden !important;
        }
        .listenDetails__trackList .sc-track-album {
            grid-column: 1 !important;
            color: rgba(255,255,255,.62) !important;
            font-size: 13px !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
            white-space: nowrap !important;
        }
        .listenDetails__trackList .sc-track-added {
            grid-column: 2 !important;
            padding-left: 0 !important;
            font-size: 13px !important;
            color: rgba(255,255,255,.62) !important;
        }
        .listenDetails__trackList .sc-track-dur {
            grid-column: 3 !important;
            justify-self: end !important;
            font-size: 13px !important;
        }
        .listenDetails__trackList .trackItem:hover { background: rgba(255,255,255,.065) !important; }

        /* 45. LiquidMusic player pill. */
        div.playControls section.playControls__inner {
            width: min(820px, calc(100vw - 36px)) !important;
            height: 76px !important;
            min-height: 76px !important;
            padding: 0 28px !important;
            box-sizing: border-box !important;
            border: 1px solid rgba(255,255,255,.22) !important;
            border-radius: 38px !important;
            background: rgba(30, 28, 32, .78) !important;
            box-shadow: 0 14px 38px rgba(0,0,0,.42), inset 0 1px 0 rgba(255,255,255,.10) !important;
            backdrop-filter: blur(28px) saturate(145%) !important;
            -webkit-backdrop-filter: blur(28px) saturate(145%) !important;
        }
        div.playControls .playControls__elements {
            grid-template-rows: 44px 14px !important;
            column-gap: 10px !important;
            row-gap: 2px !important;
        }
        div.playControls .playControls__elements::before {
            background: rgba(255,255,255,.075) !important;
            border: 1px solid rgba(255,255,255,.045) !important;
            border-radius: 12px !important;
        }
        div.playControls .playbackSoundBadge__avatar img,
        div.playControls .playbackSoundBadge__avatar .sc-artwork {
            width: 40px !important;
            height: 40px !important;
            border-radius: 8px !important;
        }
        div.playControls .playbackSoundBadge__titleContextContainer {
            padding: 0 10px !important;
            line-height: 1.15 !important;
        }
        div.playControls .playbackSoundBadge__titleContextContainer a {
            font-size: 14px !important;
            font-weight: 700 !important;
        }
        div.playControls .playbackSoundBadge__titleContextContainer .soundTitle__username,
        div.playControls .playbackSoundBadge__titleContextContainer .soundTitle__username a {
            font-size: 12px !important;
            color: rgba(255,255,255,.62) !important;
        }
        div.playControls .sc-button-icon,
        div.playControls .sc-button-icon svg {
            color: rgba(255,255,255,.72) !important;
        }
        div.playControls .playControls__play .sc-button-play {
            width: 40px !important;
            height: 40px !important;
            min-width: 40px !important;
            border-radius: 50% !important;
        }
        div.playControls .playbackTimeline {
            padding: 0 0 !important;
            height: 16px !important;
        }
        div.playControls .playbackTimeline__progressWrapper,
        div.playControls .playbackTimeline__progressBackground,
        div.playControls .playbackTimeline__progressBar { height: 4px !important; }

        /* Local dev polish: keep the three-panel shell stable while the viewport changes. */
        #app > .l-container.l-content {
            border-radius: 18px !important;
            overflow: hidden !important;
            min-width: 0 !important;
        }
        .listenDetails,
        .listenDetails__trackList,
        .listenDetails__trackList > li { min-width: 0 !important; }
        .listenDetails__trackList .sc-tp-head .sc-row-dur,
        .listenDetails__trackList .sc-track-dur {
            display: flex !important;
            align-items: center !important;
            justify-content: flex-end !important;
            gap: 7px !important;
            white-space: nowrap !important;
        }
        .listenDetails__trackList .sc-tp-head .sc-row-dur svg {
            flex: 0 0 auto !important;
            display: block !important;
        }
        .listenEngagement__footer,
        .listenEngagement__footer .sc-button-group {
            display: flex !important;
            align-items: center !important;
            height: 52px !important;
        }
        .listenEngagement__footer .sc-button-group { gap: 18px !important; }
        .listenEngagement__footer .sc-button {
            flex: 0 0 34px !important;
            width: 34px !important;
            height: 34px !important;
            min-width: 34px !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
        }
        .listenEngagement__footer .sc-button.sc-button-play {
            flex-basis: 58px !important;
            width: 58px !important;
            height: 58px !important;
            min-width: 58px !important;
        }
        #lc-top-bar > *,
        #lc-top-bar .sc-top-left,
        #lc-top-bar .sc-top-center,
        #lc-top-bar .sc-top-nav-right { transform: translateY(4px) !important; }
        #lc-top-bar .sc-top-center { transform: translate(-50%, 4px) !important; }
        #lc-top-bar .sc-top-left,
        #lc-top-bar .sc-top-nav-right { align-self: center !important; }

        /* Avoid the opaque SoundCloud menu band behind the playlist table. */
        .listenDetails__trackList::before,
        .listenDetails__trackList::after,
        .listenDetails .sc-tp-headslot { background: transparent !important; }

        @media (max-width: 1400px) {
            body.sc-sidebar-is-expanded { --sc-left: 108px !important; --sc-right: 320px !important; }
            body.sc-sidebar-is-expanded #lc-left-bar {
                width: 108px !important;
                overflow: hidden !important;
            }
            body.sc-sidebar-is-expanded #lc-left-bar .sc-sidebar-text-wrap,
            body.sc-sidebar-is-expanded #lc-left-bar .sc-lib-toggle span,
            body.sc-sidebar-is-expanded #lc-left-bar .sc-lib-create span,
            body.sc-sidebar-is-expanded #lc-left-bar .sc-lib-chips,
            body.sc-sidebar-is-expanded #lc-left-bar .sc-lib-tools { display: none !important; }
            body.sc-sidebar-is-expanded #app { left: 120px !important; right: 330px !important; }
            #sc-lyrics { width: 320px !important; }
            .fullHero__foreground { grid-template-columns: 232px 22px minmax(0, 1fr) !important; }
            .fullHero__artwork,
            .fullHero__artwork .listenArtworkWrapper,
            .fullHero__artwork .listenArtworkWrapper__artwork,
            .fullHero__artwork .image,
            .fullHero__artwork span.sc-artwork {
                width: 232px !important;
                height: 232px !important;
            }
            .listenDetails__trackList .trackItem {
                grid-template-columns: 42px 40px minmax(180px, 1fr) minmax(260px, 1.25fr) !important;
            }
            .listenDetails__trackList .sc-tp-head {
                grid-template-columns: 42px 40px minmax(180px, 1fr) minmax(260px, 1.25fr) !important;
            }
        }
        @media (max-width: 900px) {
            #sc-lyrics { display: none !important; }
            body.sc-sidebar-is-expanded #app { right: 12px !important; }
        }

        /* Override the legacy hero lift: it was pulling the hero through the panel
           boundary and producing the dark horizontal strip at the menu break. */
        .fullListenHero {
            margin: 0 !important;
            padding: 0 !important;
            background: transparent !important;
            border-radius: 18px 18px 0 0 !important;
        }
        .fullHero { --sc-hero-art: 232px !important; }
        .fullHero__foreground {
            transform: none !important;
            width: 100% !important;
            margin: 0 !important;
            min-height: 360px !important;
            padding: 26px 28px 0 !important;
            grid-template-columns: 232px 26px minmax(0, 1fr) !important;
            grid-template-rows: 1fr auto auto 78px !important;
        }
        .fullHero__artwork,
        .fullHero__artwork .listenArtworkWrapper,
        .fullHero__artwork .listenArtworkWrapper__artwork,
        .fullHero__artwork .image,
        .fullHero__artwork span.sc-artwork {
            width: 232px !important;
            height: 232px !important;
        }
        body.sc-sidebar-is-expanded #app {
            left: calc(var(--sc-left) + 44px) !important;
        }
        body.sc-sidebar-is-expanded #app > .l-container.l-content {
            margin-left: 0 !important;
            margin-right: 0 !important;
            width: 100% !important;
        }
        .listenDetails__trackList .sc-tp-head .sc-row-dur,
        .listenDetails__trackList .sc-track-dur {
            justify-content: center !important;
            text-align: center !important;
        }
        #app,
        #app > .l-container.l-content {
            border-bottom-left-radius: 18px !important;
            border-bottom-right-radius: 18px !important;
            overflow: hidden !important;
        }

        /* Explicit three-panel gutters. Do not let SoundCloud's percentage widths
           collapse the library/main or main/lyrics gap during a resize. */
        #lc-left-bar.expanded { width: 420px !important; }
        #app {
            left: calc(var(--sc-left) + 20px) !important;
            right: calc(var(--sc-right) + 20px) !important;
            margin: 0 !important;
            padding: 0 !important;
        }
        #app > .l-container.l-content {
            margin: 0 !important;
            width: 100% !important;
            max-width: none !important;
            border-radius: 18px !important;
            overflow: hidden !important;
        }
        #sc-lyrics {
            right: 10px !important;
            width: var(--sc-right) !important;
            margin: 0 !important;
            border-radius: 18px !important;
        }
        .fullListenHero,
        .listenDetails,
        .listenDetails__trackList,
        .listenDetails__trackList .sc-tp-head {
            background: transparent !important;
        }
        .listenDetails__trackList .sc-tp-head .sc-row-dur,
        .listenDetails__trackList .sc-track-dur {
            min-width: 64px !important;
            justify-self: end !important;
            align-items: center !important;
            justify-content: center !important;
            text-align: center !important;
        }
        #lc-top-bar {
            height: 72px !important;
            align-items: center !important;
        }
        #lc-top-bar .sc-top-left,
        #lc-top-bar .sc-top-center,
        #lc-top-bar .sc-top-nav-right { transform: translateY(5px) !important; }
        #lc-top-bar .sc-top-center { transform: translate(-50%, 5px) !important; }

        @media (max-width: 1600px) {
            body.sc-sidebar-is-expanded { --sc-left: 108px !important; --sc-right: 320px !important; }
            body.sc-sidebar-is-expanded #lc-left-bar { width: 108px !important; }
            body.sc-sidebar-is-expanded #app { left: 120px !important; right: 340px !important; }
            #sc-lyrics { width: 320px !important; }
        }

        /* Spotify desktop top navigation measurements. */
        #lc-top-bar {
            height: 64px !important;
            padding: 0 28px !important;
            background: transparent !important;
            border: 0 !important;
            box-shadow: none !important;
            align-items: center !important;
        }
        #lc-top-bar .sc-top-left,
        #lc-top-bar .sc-top-center,
        #lc-top-bar .sc-top-nav-right {
            height: 40px !important;
            align-items: center !important;
            transform: none !important;
        }
        #lc-top-bar .sc-top-center {
            transform: translateX(-50%) !important;
        }
        #lc-top-bar .sc-top-search-wrap {
            width: 400px !important;
            max-width: 400px !important;
            min-width: 400px !important;
            height: 40px !important;
            margin: 0 !important;
        }
        #lc-top-bar .sc-top-tool,
        #lc-top-bar .sc-top-home,
        #lc-top-bar .sc-top-history,
        #lc-top-bar .sc-top-history-btn,
        #lc-top-bar .sc-top-more {
            height: 40px !important;
            min-height: 40px !important;
        }

        /* Playlist action slots: the play button owns its space and every secondary
           action gets a fixed slot, preventing overlap at any viewport width. */
        .listenEngagement__footer {
            display: flex !important;
            align-items: center !important;
            gap: 22px !important;
            margin-left: 0 !important;
            min-height: 64px !important;
        }
        .listenEngagement__footer .sc-button-group {
            display: flex !important;
            align-items: center !important;
            gap: 22px !important;
            flex-wrap: nowrap !important;
        }
        .listenEngagement__footer .sc-button,
        .listenEngagement__footer .sc-button > div {
            position: relative !important;
            inset: auto !important;
            transform: none !important;
            flex: 0 0 36px !important;
            width: 36px !important;
            min-width: 36px !important;
            height: 36px !important;
            margin: 0 !important;
            padding: 0 !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
        }
        .listenEngagement__footer .sc-button.sc-button-play,
        .listenEngagement__footer .sc-button.sc-button-play > div {
            flex-basis: 60px !important;
            width: 60px !important;
            min-width: 60px !important;
            height: 60px !important;
        }
        /* Final deterministic desktop geometry: one source of truth for panel gutters,
           toolbar alignment, playlist actions and track-table columns. */
        :root { --lc-shell-top: 80px; --lc-shell-bottom: 12px; --lc-gutter: 12px; --lc-library-width: 72px; --lc-lyrics-width: clamp(300px,22vw,420px); }
        body:has(#lc-left-bar.expanded) { --lc-library-width: clamp(300px,24vw,420px); }
        #lc-top-bar { top:0 !important; left:0 !important; width:100vw !important; height:64px !important; padding:0 18px !important; background:transparent !important; border:0 !important; box-shadow:none !important; backdrop-filter:none !important; -webkit-backdrop-filter:none !important; align-items:center !important; }
        #lc-top-bar > *, #lc-top-bar .sc-top-left, #lc-top-bar .sc-top-center, #lc-top-bar .sc-top-nav-right { transform:none !important; align-self:center !important; }
        #lc-top-bar .sc-top-center { left:50% !important; transform:translateX(-50%) !important; }
        #lc-top-bar .sc-top-search-wrap { width:400px !important; min-width:400px !important; max-width:400px !important; height:40px !important; margin:0 !important; box-sizing:border-box !important; }
        #lc-left-bar { top:var(--lc-shell-top) !important; left:12px !important; bottom:var(--lc-shell-bottom) !important; width:var(--lc-library-width) !important; height:auto !important; box-sizing:border-box !important; padding:12px 8px !important; overflow-x:hidden !important; border-radius:16px !important; }
        #lc-left-bar.expanded { width:var(--lc-library-width) !important; }
        #app { top:var(--lc-shell-top) !important; bottom:var(--lc-shell-bottom) !important; left:calc(12px + var(--lc-library-width) + var(--lc-gutter)) !important; right:calc(12px + var(--lc-lyrics-width) + var(--lc-gutter)) !important; width:auto !important; margin:0 !important; padding:0 !important; overflow-x:hidden !important; scrollbar-width:none !important; border-radius:16px !important; }
        #app::-webkit-scrollbar { display:none !important; }
        #app > .l-container.l-content { width:100% !important; max-width:none !important; min-width:0 !important; margin:0 !important; padding:0 0 120px !important; border-radius:16px !important; overflow:hidden !important; }
        #sc-lyrics { top:var(--lc-shell-top) !important; right:12px !important; bottom:var(--lc-shell-bottom) !important; width:var(--lc-lyrics-width) !important; box-sizing:border-box !important; border-radius:16px !important; }
        .fullListenHero { margin:0 !important; padding:0 !important; border-radius:16px 16px 0 0 !important; }
        .fullHero__foreground { transform:translateY(-72px) !important; width:100% !important; margin:0 0 -72px !important; min-height:340px !important; padding:28px 28px 0 !important; box-sizing:border-box !important; grid-template-columns:232px 26px max-content max-content max-content minmax(0,1fr) !important; }
        .listenEngagement__footer { position:relative !important; display:flex !important; align-items:center !important; gap:18px !important; height:60px !important; min-height:60px !important; margin:0 0 -38px 96px !important; padding:0 !important; transform:translateY(-60px) !important; justify-content:flex-start !important; }
        .listenEngagement__footer .sc-button-group { display:flex !important; align-items:center !important; gap:14px !important; flex-wrap:nowrap !important; height:60px !important; }
        .listenEngagement__footer .sc-button, .listenEngagement__footer .sc-button > div { position:static !important; display:inline-flex !important; align-items:center !important; justify-content:center !important; flex:0 0 36px !important; width:36px !important; min-width:36px !important; height:36px !important; margin:0 !important; padding:0 !important; transform:none !important; }
        .listenEngagement__footer .sc-button.sc-button-play, .listenEngagement__footer .sc-button.sc-button-play > div { flex:0 0 60px !important; width:60px !important; min-width:60px !important; height:60px !important; border-radius:50% !important; }
        .listenDetails__trackList .sc-tp-head, .listenDetails__trackList .trackItem { display:grid !important; grid-template-columns:42px 48px minmax(220px,1.35fr) minmax(180px,1fr) 120px !important; align-items:center !important; gap:12px !important; width:100% !important; min-width:0 !important; box-sizing:border-box !important; padding-left:20px !important; padding-right:20px !important; }
        .listenDetails__trackList .sc-tp-head { min-height:44px !important; height:44px !important; }
        .listenDetails__trackList .sc-tp-head > span:nth-child(2) { grid-column:2 / 4 !important; }
        .listenDetails__trackList .trackItem { min-height:64px !important; padding-top:8px !important; padding-bottom:8px !important; border-radius:8px !important; }
        .listenDetails__trackList .trackItem__numberWrapper { grid-column:1 !important; width:auto !important; justify-content:center !important; padding:0 !important; }
        .listenDetails__trackList .trackItem__image { grid-column:2 !important; width:48px !important; height:48px !important; }
        .listenDetails__trackList .trackItem__image img, .listenDetails__trackList .trackItem__image .image, .listenDetails__trackList .trackItem__image span.sc-artwork { width:48px !important; height:48px !important; border-radius:6px !important; }
        .listenDetails__trackList .trackItem__content { grid-column:3 !important; min-width:0 !important; }
        .listenDetails__trackList .trackItem__trackTitle, .listenDetails__trackList .trackItem__title { font-size:15px !important; line-height:1.25 !important; font-weight:600 !important; }
        .listenDetails__trackList .trackItem__username { font-size:13px !important; line-height:1.25 !important; }
        .listenDetails__trackList .trackItem__additional { grid-column:4 / 6 !important; display:grid !important; grid-template-columns:minmax(0,1fr) minmax(120px,.8fr) 72px !important; align-items:center !important; width:100% !important; gap:12px !important; }
        .listenDetails__trackList .sc-track-album { grid-column:1 !important; min-width:0 !important; overflow:hidden !important; text-overflow:ellipsis !important; white-space:nowrap !important; }
        .listenDetails__trackList .sc-track-added { grid-column:2 !important; padding:0 !important; white-space:nowrap !important; }
        .listenDetails__trackList .sc-track-dur { grid-column:3 !important; display:flex !important; align-items:center !important; justify-content:center !important; gap:6px !important; width:72px !important; text-align:center !important; }
        .listenDetails__trackList .sc-tp-head .sc-row-right { grid-column:4 / 6 !important; display:grid !important; grid-template-columns:minmax(0,1fr) minmax(120px,.8fr) 72px !important; align-items:center !important; gap:12px !important; width:100% !important; }
        .listenDetails__trackList .sc-tp-head .sc-row-album { grid-column:1 !important; }
        .listenDetails__trackList .sc-tp-head .sc-row-added { grid-column:2 !important; padding:0 !important; }
        .listenDetails__trackList .sc-tp-head .sc-row-dur { grid-column:3 !important; justify-self:center !important; text-align:center !important; }
        .listenDetails__trackList .trackItem__playCount, .listenDetails__trackList .trackItem__additional .sc-button-like { display:none !important; }
        @media (max-width:1100px) { :root { --lc-lyrics-width:320px; } body:has(#lc-left-bar.expanded) { --lc-library-width:300px; } #lc-top-bar .sc-top-search-wrap { width:320px !important; min-width:320px !important; } .listenDetails__trackList .sc-tp-head, .listenDetails__trackList .trackItem { grid-template-columns:36px 42px minmax(180px,1fr) minmax(130px,1fr) 84px !important; } }
        @media (max-width:760px) { :root { --lc-lyrics-width:0px; --lc-library-width:72px; } #sc-lyrics { display:none !important; } #app { right:12px !important; } }
        /* 50. Final table/library polish and scroll restoration. */
        #app { overflow-y:scroll !important; overflow-x:hidden !important; }
        #app > .l-container.l-content { height:auto !important; min-height:max-content !important; overflow:visible !important; }
        #lc-left-bar.expanded .sc-sidebar-row { height:64px !important; margin:2px 8px !important; }
        #lc-left-bar.expanded .sc-sidebar-row .sc-sidebar-icon-box,
        #lc-left-bar.expanded .sc-sidebar-row img { width:48px !important; height:48px !important; }
        #lc-left-bar.expanded .sc-lib-chips { margin-bottom:16px !important; }
        #lc-left-bar.expanded .sc-lib-tools { margin:8px 0 4px !important; }
        .listenDetails__trackList .sc-track-album,
        .listenDetails__trackList .sc-track-added,
        .listenDetails__trackList .sc-track-dur { align-self:stretch !important; display:flex !important; align-items:center !important; }
        .listenDetails__trackList .sc-track-album { justify-content:flex-start !important; }
        .listenDetails__trackList .sc-track-added { justify-content:flex-start !important; }
        .listenDetails__trackList .sc-track-dur { justify-content:center !important; text-align:center !important; }
        .listenDetails__trackList .sc-tp-head .sc-row-right { grid-template-columns:minmax(0,1fr) minmax(120px,.8fr) 72px !important; }
        .listenDetails__trackList .sc-tp-head .sc-row-dur { width:72px !important; display:flex !important; align-items:center !important; justify-content:center !important; margin:0 !important; }
        /* 51. Spotify parity: keep SoundCloud's hover-only action layer from
           escaping the table grid and colliding with album/date text. */
        .listenDetails__trackList .trackItem__actions,
        .listenDetails__trackList .trackItem__actions .soundActions,
        .listenDetails__trackList .trackItem__actions .sc-button-group,
        .listenDetails__trackList .trackItem__additional > .sc-button,
        .listenDetails__trackList .trackItem__additional .sc-button-more,
        .listenDetails__trackList .trackItem__additional .sc-button-share,
        .listenDetails__trackList .trackItem__additional .sc-button-repost,
        .listenDetails__trackList .trackItem__additional .sc-button-copylink { display:none !important; }
        /* SoundCloud has shipped several different hover-action wrappers. Keep
           the playlist's right grid deterministic by allowing only the three
           LiquidCloud metadata cells to render in that column. */
        .listenDetails__trackList .trackItem__additional > *:not(.sc-track-album):not(.sc-track-added):not(.sc-track-dur),
        .listenDetails__trackList .trackItem__additional [class*="action"],
        .listenDetails__trackList .trackItem__additional [class*="Action"],
        .listenDetails__trackList .trackItem__additional [class*="button"] { display:none !important; }
        .listenDetails__trackList .trackItem__additional { position:relative !important; overflow:hidden !important; }
        .listenDetails__trackList .trackItem__actions,
        .listenDetails__trackList .trackItem__actions * { visibility:hidden !important; opacity:0 !important; pointer-events:none !important; }
        .listenDetails__trackList .trackItem:hover,
        .listenDetails__trackList .trackItem.active { background:rgba(255,255,255,.085) !important; }
        /* Library rows: playlists keep rounded-square art; artists use Spotify's
           circular avatar treatment. */
        #lc-left-bar.expanded .sc-sidebar-row[data-type="artist"] .sc-sidebar-icon-box,
        #lc-left-bar.expanded .sc-sidebar-row[data-type="artist"] img,
        #lc-left-bar.expanded .sc-sidebar-row img.circle,
        #lc-left-bar.expanded .sc-sidebar-row img.circle + * { border-radius:50% !important; }
        #lc-left-bar.expanded .sc-sidebar-row[data-type="playlist"] .sc-sidebar-icon-box,
        #lc-left-bar.expanded .sc-sidebar-row[data-type="playlist"] img { border-radius:8px !important; }
        #lc-left-bar.expanded .sc-lib-head { min-height:48px !important; }
        #lc-left-bar.expanded .sc-lib-toggle { height:44px !important; }
        #lc-left-bar.expanded .sc-lib-toggle svg { display:block !important; width:24px !important; height:24px !important; color:rgba(255,255,255,.78) !important; }
        #lc-left-bar.expanded .sc-lib-toggle span { font-size:26px !important; letter-spacing:-.035em !important; }
        #lc-left-bar.expanded .sc-sidebar-row { min-height:64px !important; }
        #lc-left-bar.expanded .sc-sidebar-title { font-size:15px !important; font-weight:600 !important; }
        #lc-left-bar.expanded .sc-sidebar-item-sub { font-size:13px !important; line-height:1.25 !important; }
        /* Hero controls use one fixed baseline and Spotify-sized hit targets. */
        .listenEngagement__footer .sc-button-group { gap:18px !important; }
        .listenEngagement__footer .sc-button:not(.sc-button-play),
        .listenEngagement__footer .sc-button:not(.sc-button-play) > div { width:40px !important; min-width:40px !important; height:40px !important; }
        .listenEngagement__footer .sc-button.sc-button-play,
        .listenEngagement__footer .sc-button.sc-button-play > div { width:56px !important; min-width:56px !important; height:56px !important; }
        /* Spotify action-row geometry: one 56px play target followed by
           centered 40px controls on a single baseline. */
        .listenEngagement__footer .soundActions,
        .listenEngagement__footer .soundActions .sc-button-group { display:flex !important; align-items:center !important; height:56px !important; }
        .listenEngagement__footer .soundActions .sc-button { box-sizing:border-box !important; line-height:0 !important; vertical-align:middle !important; }
        .listenEngagement__footer .soundActions .sc-button svg { display:block !important; margin:auto !important; width:20px !important; height:20px !important; }
        .listenEngagement__footer .soundActions .sc-button:hover { background:rgba(255,255,255,.10) !important; color:#fff !important; transform:none !important; }
        /* Spotify Mix title metrics: the prior 800/-0.04em combination
           over-compressed the wordmark compared with Spotify's 700/-0.02em. */
        .fullHero .soundTitle__title,
        .fullHero .soundTitle__title span { font-weight:700 !important; letter-spacing:-0.02em !important; }
        /* Spotify's split-window layout scales the playlist hero down instead
           of leaving the full desktop 232px artwork in the center pane. */
        @media (min-width:1101px) and (max-width:1450px) {
            :root { --sc-hero-art:168px !important; }
            .fullHero__foreground { min-height:250px !important; padding:24px 24px 0 !important; grid-template-columns:168px 18px max-content max-content max-content minmax(0,1fr) !important; }
            .fullHero .soundTitle__title,
            .fullHero .soundTitle__title span { font-size:32px !important; line-height:1.08 !important; }
            .fullHero .soundTitle__username,
            .fullHero__tracksSummary,
            .fullHero__info { font-size:12px !important; line-height:20px !important; height:20px !important; }
            .listenEngagement__footer { margin-left:72px !important; transform:translateY(-48px) !important; margin-bottom:-28px !important; }
            .listenDetails__trackList .trackItem { min-height:56px !important; padding-top:6px !important; padding-bottom:6px !important; }
            .listenDetails__trackList .trackItem__image,
            .listenDetails__trackList .trackItem__image img,
            .listenDetails__trackList .trackItem__image .image,
            .listenDetails__trackList .trackItem__image span.sc-artwork { width:40px !important; height:40px !important; }
        }
        /* Windows DPI scaling reports the split Chrome pane at a wider CSS
           viewport than its physical half-screen width. */
        @media (min-width:1451px) and (max-width:2200px) {
            :root { --sc-hero-art:168px !important; }
            .fullHero__foreground { min-height:250px !important; padding:24px 24px 0 !important; grid-template-columns:168px 18px max-content max-content max-content minmax(0,1fr) !important; }
            .fullHero .soundTitle__title,
            .fullHero .soundTitle__title span { font-size:32px !important; line-height:1.08 !important; }
            .fullHero .soundTitle__username,
            .fullHero__tracksSummary,
            .fullHero__info { font-size:12px !important; line-height:20px !important; height:20px !important; }
            .listenEngagement__footer { margin-left:72px !important; transform:translateY(-48px) !important; margin-bottom:-28px !important; }
            .listenDetails__trackList .trackItem { min-height:56px !important; padding-top:6px !important; padding-bottom:6px !important; }
            .listenDetails__trackList .trackItem__image,
            .listenDetails__trackList .trackItem__image img,
            .listenDetails__trackList .trackItem__image .image,
            .listenDetails__trackList .trackItem__image span.sc-artwork { width:40px !important; height:40px !important; }
        }
        /* Final dev preview geometry: the reference is the compact Spotify
           playlist surface shown beside the app, so keep its hero dimensions
           deterministic even when Windows reports an oversized CSS viewport. */
        :root, .fullHero { --sc-hero-art:168px !important; }
        .fullHero__foreground { min-height:250px !important; padding:24px 24px 0 !important; grid-template-columns:168px 18px max-content max-content max-content minmax(0,1fr) !important; }
        .fullHero .soundTitle__title,
        .fullHero .soundTitle__title span { font-size:36px !important; line-height:1.08 !important; }
        .fullHero__foreground:has(.playlistTrackCount)::before { content:'Public Playlist' !important; }
        .fullHero .soundTitle__username,
        .fullHero__tracksSummary,
        .fullHero__info { font-size:12px !important; line-height:20px !important; height:20px !important; }
        .listenDetails__trackList .trackItem { min-height:56px !important; padding-top:6px !important; padding-bottom:6px !important; }
        .listenDetails__trackList .trackItem__image,
        .listenDetails__trackList .trackItem__image img,
        .listenDetails__trackList .trackItem__image .image,
        .listenDetails__trackList .trackItem__image span.sc-artwork { width:40px !important; height:40px !important; }
        .listenDetails__trackList { margin-top:-56px !important; }

        /* Final responsive parity pass.  Spotify's collapsed rail is a compact
           72px navigation column; the earlier 108px desktop rail rule was
           leaking into narrow windows and making the library look too wide. */
        @media (max-width: 1600px) {
            #lc-left-bar:not(.expanded) { width:60px !important; }
            body:has(#lc-left-bar:not(.expanded)) { --sc-left:60px !important; --sc-right:450px !important; }
            body:has(#lc-left-bar:not(.expanded)) #app { left:88px !important; right:450px !important; }
            #sc-lyrics { width:400px !important; }
        }
        @media (max-width: 760px) {
            body:has(#lc-left-bar:not(.expanded)) { --sc-left:60px !important; --sc-right:0px !important; }
            #lc-left-bar:not(.expanded) { width:60px !important; }
            body:has(#lc-left-bar:not(.expanded)) #app { left:84px !important; right:12px !important; }
            #sc-lyrics { display:none !important; }
            #lc-top-bar { height:56px !important; padding:0 12px !important; }
            #lc-top-bar .sc-top-left,
            #lc-top-bar .sc-top-center,
            #lc-top-bar .sc-top-nav-right { height:36px !important; }
            #lc-top-bar .sc-top-tool,
            #lc-top-bar .sc-top-home,
            #lc-top-bar .sc-top-history,
            #lc-top-bar .sc-top-history-btn,
            #lc-top-bar .sc-top-more { height:36px !important; min-height:36px !important; }
            #lc-top-bar .sc-top-search-wrap { width:min(260px, calc(100vw - 128px)) !important; min-width:0 !important; height:36px !important; }
        }

        /* The Now Playing card should use the full panel width even on short
           screens.  The 42% fallback made its artwork look like a thumbnail. */
        #sc-lyrics .sc-ly-npv-art { width:100% !important; max-width:none !important; height:auto !important; aspect-ratio:1 / 1 !important; }
        #sc-lyrics .sc-ly-body .sc-ly-scroll {
            padding:20px 20px 40px !important;
            -webkit-mask-image:linear-gradient(to bottom, transparent 0%, #000 8%, #000 92%, transparent 100%) !important;
            mask-image:linear-gradient(to bottom, transparent 0%, #000 8%, #000 92%, transparent 100%) !important;
        }
        /* Keep the compact lyrics stream below its fixed card heading.  The
           scroll position is measured against this inset, so the first active
           line can never render underneath the heading or above the card. */
        #sc-lyrics .sc-ly-body .sc-ly-scroll {
            padding-top:76px !important;
            scroll-padding-top:76px !important;
        }
        @media (max-height:800px) {
            #sc-lyrics .sc-ly-npv-art { width:100% !important; }
            #sc-lyrics .sc-ly-body { inset:auto !important; }
        }
        /* Windows display scaling makes a half-screen Chrome pane report a
           ~1920px CSS viewport. Keep the mobile-width geometry on that range,
           not only on the physical-pixel breakpoint above. */
        @media (max-width:2200px) {
            #lc-left-bar { width:60px !important; }
            body { --sc-left:60px !important; --sc-right:620px !important; }
            #app { left:88px !important; right:620px !important; }
            #app > .l-container.l-content {
                margin-left:16px !important;
                margin-right:16px !important;
                width:calc(100% - 32px) !important;
            }
            #sc-lyrics { width:600px !important; }
        }
        /* State-driven fallback for displays whose reported CSS viewport is
           wider than every physical-window breakpoint. */
        body:has(#lc-left-bar:not(.expanded)) { --sc-left:60px !important; --sc-right:420px !important; }
        body:has(#lc-left-bar:not(.expanded)) #lc-left-bar { width:60px !important; }
        body:has(#lc-left-bar:not(.expanded)) #app { left:88px !important; right:420px !important; }
        body:has(#lc-left-bar:not(.expanded)) #app > .l-container.l-content {
            margin-left:16px !important;
            margin-right:16px !important;
            width:calc(100% - 32px) !important;
        }
        body:has(#lc-left-bar:not(.expanded)) #sc-lyrics { width:400px !important; }
        /* Both outside edges and the drag target resolve against the same tracks. */
        html:not(.sc-phone) body[data-lc-split] {
            --lc-gap:10px;
            --lc-rail:72px;
            --lc-pane:min(var(--lc-requested-pane,400px), max(240px,calc(100vw - var(--lc-rail) - 380px)), 640px);
            --lc-main-left:calc(2 * var(--lc-gap) + var(--lc-rail));
            --lc-main-right:calc(2 * var(--lc-gap) + var(--lc-pane));
        }
        html:not(.sc-phone) body[data-lc-split]:has(#lc-left-bar.expanded) { --lc-rail:clamp(184px,var(--lc-library-request,24vw),min(500px,36vw)); }
        html:not(.sc-phone) #lc-library-grip {
            position:fixed; left:calc(var(--lc-gap) + var(--lc-rail)); top:var(--lc-shell-top);
            bottom:12px; width:var(--lc-gap); z-index:10005; touch-action:none; cursor:col-resize;
        }
        #lc-library-grip:is(:hover,:focus-visible)::after { content:''; position:absolute; inset:8px 4px; background:#ffffff59; border-radius:2px; }
        html:not(.sc-phone) body[data-lc-split] #lc-left-bar:not(.expanded) .sc-lib-head {
            display:flex !important; flex-direction:column !important; height:auto !important; padding:0 !important; gap:8px !important;
        }
        html:not(.sc-phone) body[data-lc-split] #lc-left-bar:not(.expanded) :is(.sc-lib-create,.sc-lib-toggle) {
            position:static !important; margin:0 !important; width:40px !important; min-width:0 !important;
            height:40px !important; padding:0 !important; display:grid !important; place-items:center;
        }
        html:not(.sc-phone) body[data-lc-split] #lc-left-bar:not(.expanded) :is(.sc-lib-create span,.sc-lib-toggle span) {display:none !important;}
        html:not(.sc-phone) body[data-lc-split] #lc-left-bar.expanded :is(.sc-sidebar-text-wrap,.sc-lib-toggle span,.sc-lib-create span,.sc-lib-tools,.sc-lib-chips) {display:flex !important;}
        html:not(.sc-phone) body[data-lc-split] #lc-left-bar.expanded .sc-sidebar-text-wrap {flex-direction:column;}
        html:not(.sc-phone) body:has(.listenDetails__trackList) .fullHero {container-type:inline-size;}
        html:not(.sc-phone) body:has(.listenDetails__trackList) .fullHero__foreground {
            --lc-cover-size:clamp(96px,22cqw,232px);
            grid-template-columns:var(--lc-cover-size) 20px auto auto auto minmax(0,1fr) !important;
            transform:none !important; margin:0 !important; padding:40px 24px 8px !important;
        }
        html:not(.sc-phone) body:has(.listenDetails__trackList) .fullHero__artwork,
        html:not(.sc-phone) body:has(.listenDetails__trackList) .fullHero__artwork :is(.listenArtworkWrapper,.listenArtworkWrapper__artwork,.image,.sc-artwork,img) {
            width:var(--lc-cover-size) !important; height:var(--lc-cover-size) !important; max-width:100% !important;
        }
        html:not(.sc-phone) body[data-lc-split]:has(#lc-left-bar) #lc-left-bar { left:var(--lc-gap) !important; width:var(--lc-rail) !important; box-sizing:border-box !important; }
        html:not(.sc-phone) body[data-lc-split] :is(#app,#lc-left-bar,#sc-lyrics,.webiIframe) { transition:none !important; }
        html:not(.sc-phone) body[data-lc-split]:has(#lc-left-bar) #app,
        html:not(.sc-phone) body[data-lc-split].sc-webi:not(.sc-track) .webiIframe {
            left:var(--lc-main-left) !important; right:var(--lc-main-right) !important;
            width:calc(100% - var(--lc-main-left) - var(--lc-main-right)) !important; min-width:0 !important; box-sizing:border-box !important;
        }
        html:not(.sc-phone) body[data-lc-split]:has(#lc-left-bar) #app > .l-container.l-content {
            margin-inline:0 !important; width:100% !important; min-width:0 !important; box-sizing:border-box !important;
        }
        html:not(.sc-phone) body[data-lc-split]:has(#lc-left-bar) #sc-lyrics {
            right:var(--lc-gap) !important; width:var(--lc-pane) !important; min-width:0 !important; box-sizing:border-box !important;
        }
        #lc-pane-grip { position:fixed; right:calc(var(--lc-pane) + var(--lc-gap)); top:var(--lc-shell-top);
            bottom:12px; width:var(--lc-gap); z-index:10005; cursor:col-resize; touch-action:none; }
        #lc-pane-grip:is(:hover,:focus-visible)::after { content:''; position:absolute; inset:8px 4px; background:#ffffff59; border-radius:2px; }
        /* Keep the center usable when both side panels are open in a window. */
        @media (max-width:1500px) {
            html:not(.sc-phone) body[data-lc-split]:has(#lc-left-bar.expanded) {
                --lc-rail:min(var(--lc-library-request,24vw), 22vw, 280px);
            }
            html:not(.sc-phone) body[data-lc-split] {
                --lc-pane:min(var(--lc-requested-pane,400px), 24vw, 300px);
            }
            body.sc-artist .profileHeaderInfo { gap:18px !important; }
            body.sc-artist .profileHeaderInfo__avatar,
            body.sc-artist .profileHeaderInfo__avatar .image,
            body.sc-artist .profileHeaderInfo__avatar span.sc-artwork {
                width:clamp(104px,12vw,160px) !important;
                height:clamp(104px,12vw,160px) !important;
            }
            body.sc-artist .profileHeaderInfo__userName { font-size:clamp(38px,4vw,64px) !important; }
            body.sc-artist .l-user-hero { padding-top:32px !important; }
        }
        @media (max-width:900px) {
            html:not(.sc-phone) body[data-lc-split] { --lc-main-right:var(--lc-gap); }
            #lc-pane-grip { display:none; }
        }
        html:not(.sc-phone) body:has(#lc-left-bar:not(.expanded)) #lc-left-bar {
            width:72px !important; box-sizing:border-box !important; padding-inline:0 !important;
            align-items:center !important;
        }
        #lc-left-bar:not(.expanded) :is(.sc-lib-head,#sc-sidebar-dynamic-container,.sc-sidebar-row) {
            width:100% !important; min-width:0 !important; box-sizing:border-box !important;
            padding-inline:0 !important; margin-inline:0 !important; align-items:center !important;
        }
        #lc-left-bar:not(.expanded) .sc-sidebar-row {
            display:grid !important; place-items:center !important; grid-template-columns:48px !important;
            justify-content:center !important; flex:none !important; height:64px !important; margin-block:0 !important;
        }
        #lc-left-bar:not(.expanded) .sc-sidebar-text-wrap { display:none !important; }
        #lc-left-bar:not(.expanded) :is(.sc-sidebar-icon-box,.sc-sidebar-liked-box,.sc-sidebar-thumb) {
            width:48px !important; min-width:48px !important; height:48px !important;
            margin:0 !important; padding:0 !important; object-fit:cover !important;
        }
        .fullHero .soundTitle__playButton:has(.lc-set-tools) {
            display:flex !important; align-items:center !important; width:max-content !important;
            gap:24px !important; z-index:3;
        }
        .lc-set-tools { display:flex; align-items:center; gap:clamp(8px,1.5vw,24px); height:56px; }
        .lc-set-tools button,.lc-set-tools summary {
            display:grid; place-items:center; background:none; border:0; color:#aaa8b2;
            width:32px; height:40px; padding:0; cursor:pointer; list-style:none; font-size:24px;
        }
        .lc-set-tools button:disabled { opacity:.45; cursor:default; }
        .fullHero .soundTitle__playButton .lc-set-tools svg { width:30px !important; height:30px !important; }
        .lc-set-tools .lc-cover { width:38px; height:48px; object-fit:cover; border:2px solid #aaa; border-radius:7px; box-sizing:border-box; }
        .lc-set-tools details { position:relative; }
        .lc-set-tools details div { position:absolute; top:100%; right:0; background:#252427; padding:6px; border-radius:6px; z-index:5; }
        .lc-set-tools details button { display:block; width:max-content; min-width:120px; text-align:left; padding:0 12px; font-size:14px; }
        body:has(.lc-set-tools) .listenEngagement__footer .soundActions { display:none !important; }
        body:has(#lc-dynamic-bg) { isolation:isolate; }
        body:has(#lc-dynamic-bg)::before { content:none; }
        #lc-dynamic-bg { inset:0 !important; width:auto !important; height:auto !important; z-index:-1 !important;
            overflow:hidden; transform:none; filter:none !important; background-color:#101012; }
        #lc-dynamic-bg::before { content:''; position:absolute; inset:0; background:inherit;
            filter:blur(calc(var(--sc-bg-blur,80) * 1px)) saturate(1.6) brightness(calc(var(--sc-bg-brightness,.4) * 1.375));
            transform:scale(1.3); }
        #lc-dynamic-bg canvas { position:absolute; inset:0; width:100%; height:100%; opacity:0;
            filter:saturate(2.5) brightness(calc(var(--sc-bg-brightness,.4) * 1.625)); }
        #lc-dynamic-bg.lc-fluid-ready canvas { opacity:1; }
        @media (prefers-reduced-transparency:no-preference) {
            html body #lc-left-bar, html body #sc-lyrics {
                background:rgba(30,30,32,.55) !important;
                backdrop-filter:blur(40px) saturate(180%) !important;
                box-shadow:inset 0 0 0 1px rgba(255,255,255,.08) !important;
            }
            html body #app > .l-container.l-content {
                background:rgba(22,22,24,.62) !important;
                box-shadow:inset 0 0 0 1px rgba(255,255,255,.08) !important;
            }
            html body #lc-top-bar :is(.sc-top-search-wrap,.sc-top-history,.sc-top-tool,.sc-top-home,.sc-top-profile-btn),
            html body div.playControls section.playControls__inner {
                background:rgba(40,40,44,.5) !important;
                backdrop-filter:blur(30px) saturate(180%) !important;
                box-shadow:inset 0 1px 0 rgba(255,255,255,.18),inset 0 0 0 1px rgba(255,255,255,.08),0 2px 12px rgba(0,0,0,.25) !important;
            }
        }

        /* Final Spotify-parity pass: the three surfaces share one gutter and
           the album art gradient remains visible through the glass. */
        html:not(.sc-phone) body[data-lc-split] {
            --lc-gap:10px !important;
        }
        html:not(.sc-phone) body[data-lc-split] #lc-left-bar {
            left:var(--lc-gap) !important;
        }
        html:not(.sc-phone) body[data-lc-split] #app {
            left:var(--lc-main-left) !important;
            right:var(--lc-main-right) !important;
            width:calc(100% - var(--lc-main-left) - var(--lc-main-right)) !important;
        }
        html:not(.sc-phone) body[data-lc-split] #sc-lyrics {
            right:var(--lc-gap) !important;
        }
        html:not(.sc-phone) body[data-lc-split] #app > .l-container.l-content {
            margin:0 !important;
            width:100% !important;
            border-radius:18px !important;
        }
        #lc-dynamic-bg::before {
            filter:blur(calc(var(--sc-bg-blur,80) * 1px)) saturate(1.45)
                brightness(calc(var(--sc-bg-brightness,.58) * 1.55)) !important;
        }
        #lc-dynamic-bg canvas {
            filter:saturate(2.15)
                brightness(calc(var(--sc-bg-brightness,.58) * 1.7)) !important;
        }
        html body #lc-left-bar,
        html body #sc-lyrics {
            background:rgba(30,30,34,.46) !important;
            backdrop-filter:blur(38px) saturate(170%) !important;
        }
        html body #app > .l-container.l-content {
            background:rgba(22,22,25,.46) !important;
            backdrop-filter:blur(30px) saturate(155%) !important;
        }
        /* Spotify keeps the action row on one 56px baseline, with equal
           hitboxes and no inline baseline drift from native SoundCloud CSS. */
        .fullHero .soundTitle__playButton:has(.lc-set-tools) {
            align-items:center !important;
            gap:20px !important;
        }
        .fullHero .lc-spotify-meta {
            grid-column:4 / 6 !important;
            grid-row:3 !important;
            align-self:center !important;
            display:flex !important;
            align-items:center !important;
            min-width:0 !important;
            height:24px !important;
            margin:0 0 0 8px !important;
            color:rgba(235,235,245,.62) !important;
            font-size:13px !important;
            font-weight:600 !important;
            line-height:24px !important;
            white-space:nowrap !important;
        }
        .fullHero .soundTitle__username { grid-column:3 !important; }
        .lc-set-tools {
            height:56px !important;
            align-items:center !important;
            gap:16px !important;
        }
        .lc-set-tools button,
        .lc-set-tools summary {
            width:40px !important;
            height:40px !important;
            line-height:0 !important;
            display:grid !important;
            place-items:center !important;
        }
        .lc-set-tools svg { width:22px !important; height:22px !important; }
        /* Prevent the sidebar lyric text from being clipped at the top while
           retaining the word-by-word animation in fullscreen. */
        #sc-lyrics .sc-ly-body { overflow:hidden !important; }
        #sc-lyrics .sc-ly-body .sc-ly-scroll { overscroll-behavior:contain; }

        /* Spotify-style topbar: a single 64px alignment frame with the logo
           at the far left, centered home/search controls, and compact actions
           aligned to the right edge. */
        #lc-top-bar {
            height:64px !important;
            padding:0 28px !important;
            display:flex !important;
            align-items:center !important;
            justify-content:space-between !important;
        }
        #lc-top-bar .sc-top-left,
        #lc-top-bar .sc-top-center,
        #lc-top-bar .sc-top-nav-right {
            height:40px !important;
            display:flex !important;
            align-items:center !important;
            transform:none !important;
        }
        #lc-top-bar .sc-top-left { gap:0 !important; }
        #lc-top-bar .sc-top-left :is(.sc-top-more,.sc-top-history,.sc-top-tool) { display:none !important; }
        #lc-top-bar .sc-top-logo {
            width:40px !important;
            height:40px !important;
            display:flex !important;
            align-items:center !important;
            justify-content:center !important;
            color:#fff !important;
            border-radius:50% !important;
        }
        #lc-top-bar .sc-top-logo svg { width:30px !important; height:30px !important; }
        #lc-top-bar .sc-top-center {
            position:absolute !important;
            left:50% !important;
            top:50% !important;
            height:40px !important;
            gap:10px !important;
            transform:translate(-50%,-50%) !important;
        }
        #lc-top-bar .sc-top-home,
        #lc-top-bar .sc-top-search-wrap {
            height:40px !important;
            box-sizing:border-box !important;
        }
        #lc-top-bar .sc-top-home { width:40px !important; }
        #lc-top-bar .sc-top-search-wrap {
            width:400px !important;
            min-width:400px !important;
            max-width:400px !important;
            margin:0 !important;
        }
        #lc-top-bar .sc-top-nav-right { gap:8px !important; margin-left:auto !important; }
        #lc-top-bar .sc-top-nav-right > :is([data-act="import"],a[href="/upload"],a[href="/you/library"],[data-act="settings"]) { display:none !important; }
        /* Keep LiquidCloud's settings entry available even though the other
           SoundCloud utility actions are replaced by Spotify-style controls. */
        #lc-top-bar .sc-top-nav-right > [data-act="settings"] { display:flex !important; }
        #lc-top-bar .sc-top-premium {
            display:inline-flex !important;
            align-items:center !important;
            justify-content:center !important;
            height:34px !important;
            padding:0 18px !important;
            border-radius:999px !important;
            background:#fff !important;
            color:#151515 !important;
            font-size:12px !important;
            font-weight:700 !important;
            text-decoration:none !important;
            white-space:nowrap !important;
        }
        #lc-top-bar .sc-top-install {
            display:inline-flex !important;
            align-items:center !important;
            height:40px !important;
            padding:0 8px !important;
            color:rgba(255,255,255,.72) !important;
            font-size:13px !important;
            font-weight:600 !important;
            text-decoration:none !important;
            white-space:nowrap !important;
        }
        #lc-top-bar .sc-note-bell { display:flex !important; }
        #lc-top-bar .sc-top-profile-btn { width:40px !important; height:40px !important; margin:0 !important; padding:4px !important; }
        #lc-top-bar .sc-top-profile-btn img { width:32px !important; height:32px !important; }

        /* Keep the volume slider from collapsing when the player pill gets
           narrow; it should remain visible directly beside the speaker icon. */
        div.playControls section.playControls__inner {
            width:min(900px,calc(100vw - 24px)) !important;
            max-width:900px !important;
        }
        .playControls__volume {
            display:flex !important;
            align-items:center !important;
            justify-content:flex-start !important;
            gap:6px !important;
            width:110px !important;
            min-width:110px !important;
            overflow:visible !important;
        }
        .playControls__volume .volume {
            flex:0 0 28px !important;
            width:28px !important;
            min-width:28px !important;
        }
        .playControls__volume .sc-vol {
            display:flex !important;
            visibility:visible !important;
            opacity:1 !important;
            width:70px !important;
            min-width:70px !important;
            flex:0 0 70px !important;
        }
        .playControls__volume .sc-vol-track {
            display:block !important;
            width:100% !important;
            height:4px !important;
            background:rgba(255,255,255,.28) !important;
        }
        html.sc-phone body .playControls__volume { display:flex !important; }

        /* Match Spotify's glossy control treatment: translucent charcoal
           capsules with a crisp inner highlight instead of flat dark fills. */
        #lc-top-bar .sc-top-home,
        #lc-top-bar .sc-top-search-wrap,
        #lc-top-bar .sc-top-icon,
        #lc-top-bar .sc-top-profile-btn,
        #lc-top-bar .sc-top-cart {
            background:rgba(35,35,39,.72) !important;
            border:1px solid rgba(255,255,255,.14) !important;
            box-shadow:inset 0 1px 0 rgba(255,255,255,.24),
                       inset 0 0 0 1px rgba(255,255,255,.06),
                       0 3px 14px rgba(0,0,0,.24) !important;
            backdrop-filter:blur(24px) saturate(180%) !important;
        }
        #lc-top-bar .sc-top-home:hover,
        #lc-top-bar .sc-top-icon:hover,
        #lc-top-bar .sc-top-profile-btn:hover,
        #lc-top-bar .sc-top-cart:hover {
            background:rgba(65,65,70,.78) !important;
            border-color:rgba(255,255,255,.24) !important;
        }
        #lc-top-bar .sc-top-search-wrap {
            background:rgba(32,32,36,.76) !important;
            border-radius:999px !important;
        }
        #lc-top-bar .sc-top-search-wrap input { color:#f4f4f4 !important; }
        #lc-top-bar .sc-top-cart { display:flex !important; width:40px !important; height:40px !important; }
        #lc-top-bar .sc-top-friends { display:flex !important; }

        /* Let the artwork color pass through a shared frosted material. */
        html body #lc-left-bar,
        html body #app > .l-container.l-content,
        html body #sc-lyrics {
            background:linear-gradient(180deg,rgba(255,255,255,.10),rgba(255,255,255,.025)),
                       rgba(20,20,24,.40) !important;
            border:1px solid rgba(255,255,255,.12) !important;
            box-shadow:inset 0 1px 0 rgba(255,255,255,.17),
                       inset 0 0 0 1px rgba(255,255,255,.045),
                       0 10px 30px rgba(0,0,0,.18) !important;
            backdrop-filter:blur(42px) saturate(155%) !important;
            -webkit-backdrop-filter:blur(42px) saturate(155%) !important;
        }
        /* The Now Playing pane previously added a separate blue/pink glow. */
        html body #sc-lyrics::before { content:none !important; }
        #lc-dynamic-bg[data-mode="blur"] canvas { opacity:0 !important; }
        :root[data-lc-glass="liquid"] body :is(#lc-left-bar,#app > .l-container.l-content,#sc-lyrics) {
            background:linear-gradient(180deg,rgba(255,255,255,.09),rgba(255,255,255,.01)),rgba(20,20,24,.20) !important;
            border-color:rgba(255,255,255,.30) !important;
            box-shadow:inset 0 1px 1px rgba(255,255,255,.38),0 10px 30px rgba(0,0,0,.15) !important;
            backdrop-filter:blur(10px) saturate(165%) !important;
            -webkit-backdrop-filter:blur(10px) saturate(165%) !important;
        }
        :root[data-lc-glass="clear"] body :is(#lc-left-bar,#app > .l-container.l-content,#sc-lyrics) {
            background:transparent !important; border-color:transparent !important; box-shadow:none !important;
            backdrop-filter:none !important; -webkit-backdrop-filter:none !important;
        }
        :root[data-lc-theme="light"] body :is(#lc-left-bar,#app > .l-container.l-content,#sc-lyrics) {
            background:linear-gradient(180deg,rgba(255,255,255,.55),rgba(255,255,255,.36)),rgba(245,245,250,.30) !important;
            color:#1c1c20 !important; border-color:rgba(0,0,0,.10) !important;
        }
        :root[data-lc-theme="light"] body :is(#lc-left-bar,#app > .l-container.l-content,#sc-lyrics) :is(h1,h2,h3,p,span,a,button) { color:#1c1c20 !important; }
        :root[data-lc-theme="light"][data-lc-glass="liquid"] body :is(#lc-left-bar,#app > .l-container.l-content,#sc-lyrics) {
            background:rgba(255,255,255,.28) !important; border-color:rgba(255,255,255,.50) !important;
            backdrop-filter:blur(10px) saturate(160%) !important; -webkit-backdrop-filter:blur(10px) saturate(160%) !important;
        }
        :root[data-lc-theme="light"][data-lc-glass="clear"] body :is(#lc-left-bar,#app > .l-container.l-content,#sc-lyrics) {
            background:transparent !important; border-color:transparent !important; box-shadow:none !important;
            backdrop-filter:none !important; -webkit-backdrop-filter:none !important;
        }
        :root[data-lc-player="wide"] body div.playControls section.playControls__inner {
            width:calc(100vw - 32px) !important; max-width:none !important;
        }
        :root[data-lc-controls="centre"] body .playControls__elements {
            grid-template-columns:auto minmax(0,1fr) auto repeat(5,auto) auto auto !important;
        }
        :root[data-lc-controls="centre"] body .playbackSoundBadge__avatar { grid-column:1 !important; }
        :root[data-lc-controls="centre"] body .playbackSoundBadge__titleContextContainer { grid-column:2 !important; }
        :root[data-lc-controls="centre"] body .playbackSoundBadge__like { grid-column:3 !important; }
        :root[data-lc-controls="centre"] body .playControls__shuffle { grid-column:4 !important; }
        :root[data-lc-controls="centre"] body .playControls__prev { grid-column:5 !important; }
        :root[data-lc-controls="centre"] body .playControls__play { grid-column:6 !important; }
        :root[data-lc-controls="centre"] body .playControls__next { grid-column:7 !important; }
        :root[data-lc-controls="centre"] body .playControls__repeat { grid-column:8 !important; }
        :root[data-lc-controls="centre"] body .playbackSoundBadge__showQueue { grid-column:9 !important; }
        :root[data-lc-controls="centre"] body .playControls__volume { grid-column:10 !important; }
        :root[data-lc-controls="centre"] body .playControls__elements::before { grid-column:1 / 4 !important; }
        #lc-appearance-modal { position:fixed; inset:0; z-index:2147483646; display:none; place-items:center; padding:16px; box-sizing:border-box; background:rgba(0,0,0,.58); }
        #lc-appearance-modal.open { display:grid; }
        #lc-appearance-dialog { width:min(664px,100%); padding:22px 24px 24px; box-sizing:border-box; border-radius:12px; background:#1c1c1e; color:#f5f5f7; box-shadow:0 24px 80px rgba(0,0,0,.55); font-family:inherit; }
        .lc-appearance-head { display:flex; align-items:center; justify-content:space-between; margin-bottom:22px; }
        .lc-appearance-head strong { font-size:24px; letter-spacing:-.03em; }
        .lc-appearance-close { width:28px; height:28px; border:0; background:none; color:#a1a1a8; font-size:28px; line-height:1; cursor:pointer; }
        .lc-appearance-layout { display:grid; grid-template-columns:minmax(0,1.2fr) minmax(0,1fr); gap:24px; align-items:start; }
        .lc-appearance-preview { position:relative; aspect-ratio:16/10; overflow:hidden; border-radius:14px; background:#161618; box-shadow:inset 0 0 0 1px rgba(255,255,255,.10); isolation:isolate; }
        .lc-appearance-art { position:absolute; inset:-20%; z-index:-1; background:center/cover no-repeat; filter:blur(24px) saturate(1.4) brightness(.7); }
        .lc-appearance-preview[data-background="fluid"] .lc-appearance-art,.lc-appearance-preview[data-background="animated"] .lc-appearance-art { filter:blur(16px) saturate(2.2) brightness(.72); transform:scale(1.3) rotate(-8deg); }
        .lc-appearance-preview[data-background="animated"] .lc-appearance-art { animation:lc-preview-flow 9s ease-in-out infinite alternate; }
        @keyframes lc-preview-flow { to { transform:scale(1.5) rotate(12deg) translate(4%,-3%); } }
        .lc-preview-pane { position:absolute; top:6%; bottom:6%; display:flex; flex-direction:column; gap:6%; padding:4%; border-radius:10px; background:rgba(30,30,32,.55); backdrop-filter:blur(12px) saturate(160%); box-shadow:inset 0 0 0 1px rgba(255,255,255,.1); }
        .lc-preview-pane.side { left:3%; width:24%; } .lc-preview-pane.main { left:30%; right:3%; }
        .lc-preview-pane i { display:block; height:6px; width:70%; border-radius:3px; background:rgba(255,255,255,.48); }
        .lc-preview-pane.main i:first-child { height:10px; width:45%; }
        .lc-appearance-preview[data-glass="liquid"] .lc-preview-pane { background:rgba(30,30,32,.24); backdrop-filter:blur(4px) saturate(150%); box-shadow:inset 0 0 0 1px rgba(255,255,255,.35),inset 0 1px 2px rgba(255,255,255,.4); }
        .lc-appearance-preview[data-glass="clear"] .lc-preview-pane { background:transparent; backdrop-filter:none; box-shadow:none; }
        .lc-appearance-preview[data-theme="light"] .lc-preview-pane { background:rgba(255,255,255,.60); }
        .lc-appearance-preview[data-theme="light"] { background:#f2f2f7; }
        .lc-appearance-preview[data-theme="light"] .lc-preview-pane i { background:rgba(0,0,0,.45); }
        .lc-appearance-preview[data-theme="light"][data-glass="clear"] .lc-preview-pane { background:transparent; }
        .lc-appearance-preview[data-theme="light"][data-glass="liquid"] .lc-preview-pane { background:rgba(255,255,255,.28); }
        .lc-preview-player { position:absolute; bottom:4%; left:50%; display:flex; align-items:center; gap:8px; width:62%; height:13%; padding:0 3%; border-radius:999px; background:rgba(30,30,32,.55); backdrop-filter:blur(12px); box-shadow:inset 0 0 0 1px rgba(255,255,255,.1); transform:translateX(-50%); box-sizing:content-box; }
        .lc-appearance-preview[data-player="wide"] .lc-preview-player { width:88%; }
        .lc-appearance-preview[data-controls="centre"] .lc-preview-controls { order:2; } .lc-appearance-preview[data-controls="centre"] .lc-preview-song { order:1; }
        .lc-preview-controls { display:flex; gap:5px; } .lc-preview-controls i { width:7px; height:7px; border-radius:50%; background:#aaa; } .lc-preview-controls i:nth-child(2) { width:12px; height:12px; background:#d36a82; }
        .lc-preview-song { flex:1; min-width:0; display:flex; align-items:center; gap:5px; padding:2px; border-radius:5px; background:rgba(255,255,255,.12); font-size:9px; white-space:nowrap; overflow:hidden; }
        .lc-preview-cover { width:22px; height:22px; flex:none; border-radius:3px; background:center/cover no-repeat; } .lc-preview-title { overflow:hidden; text-overflow:ellipsis; }
        .lc-appearance-choices { display:grid; gap:14px; } .lc-appearance-row { display:grid; gap:6px; }
        .lc-appearance-label { font-size:13px; font-weight:600; color:#a1a1a8; }
        .lc-appearance-segments { display:flex; gap:2px; padding:2px; border-radius:10px; background:#2b2b30; }
        .lc-appearance-segments button { flex:1; min-width:0; padding:6px 7px; border:0; border-radius:8px; color:#f5f5f7; background:transparent; font:inherit; font-size:13px; cursor:pointer; white-space:nowrap; }
        .lc-appearance-segments button[aria-checked="true"] { background:#56565b; font-weight:600; box-shadow:inset 0 1px 0 rgba(255,255,255,.18); }
        .lc-appearance-actions { display:flex; justify-content:space-between; align-items:center; margin-top:2px; }
        .lc-appearance-actions button { padding:6px 14px; border:0; border-radius:999px; color:#f5f5f7; background:#2b2b30; font:inherit; font-size:13px; cursor:pointer; }
        @media (max-width:760px) { .lc-appearance-layout { grid-template-columns:minmax(0,1fr); } .lc-appearance-preview { max-height:190px; } #lc-appearance-dialog { max-height:calc(100vh - 32px); overflow:auto; } }
        @media (prefers-reduced-motion:reduce) { .lc-appearance-preview[data-background="animated"] .lc-appearance-art { animation:none; } }
        @media (max-width:900px) {
            #lc-top-bar { padding:0 14px !important; }
            #lc-top-bar .sc-top-search-wrap { width:min(400px,calc(100vw - 250px)) !important; min-width:180px !important; }
            #lc-top-bar .sc-top-premium,
            #lc-top-bar .sc-top-install { display:none !important; }
        }
        @media (max-width:1200px) {
            #lc-top-bar .sc-top-premium,
            #lc-top-bar .sc-top-install { display:none !important; }
            #lc-top-bar .sc-top-search-wrap { width:min(400px,calc(100vw - 300px)) !important; min-width:220px !important; }
        }
    `);
    // Tampermonkey may finish the installed release script after the async dev
    // loader. Re-append this build's stylesheet once the other userscript has
    // settled so the local preview remains the final cascade.
    setTimeout(() => {
        try {
            const marker = 'Final dev preview geometry';
            const style = Array.from(document.querySelectorAll('style')).find((s) => s.textContent.includes(marker));
            if (style && style.parentNode) style.parentNode.appendChild(style);
        } catch (e) {}
    }, 1800);

    /* ---------- In-app navigation ----------
       SoundCloud's router picks up clicks on any real <a>, so going through one keeps the page
       (and the music) alive. Setting window.location reloads everything and stops playback. */
    const navigate = (path) => {
        const a = document.createElement('a');
        a.href = path;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
    };

    /* ---------- SoundCloud API (public data only) ---------- */
    const oauthToken = () => (document.cookie.match(/(?:^|; )oauth_token=([^;]+)/) || [])[1] || null;

    // path may also be a full next_href from a previous page of results
    // SoundCloud's own requests say which browser session they come from (its anti-bot service's id, the
    // "datadome" cookie); without it, changes (and sometimes reads) are refused with 403
    const sessionHeaders = (headers) => {
        const session = (document.cookie.match(/(?:^|;\s*)datadome=([^;]+)/) || [])[1];
        if (session) headers['x-datadome-clientid'] = decodeURIComponent(session);
        return headers;
    };

    const api = async (path) => {
        const hydration = pageHydration();
        const client = Array.isArray(hydration) && hydration.find(item => item && item.hydratable === 'apiClient' && item.data);
        if (!client) throw new Error('no api client id');
        const url = new URL(path, 'https://api-v2.soundcloud.com');
        if (url.origin !== 'https://api-v2.soundcloud.com') throw new Error('unexpected api host');
        if (!url.searchParams.has('client_id')) url.searchParams.set('client_id', client.data.id);
        const token = oauthToken(); // needed for your own library and private playlists
        const res = await fetch(url, { headers: sessionHeaders(token ? { Authorization: `OAuth ${token}` } : {}) });
        if (!res.ok) throw new Error(`api ${res.status}`);
        return res.json();
    };

    const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
    const formatDuration = (ms) => {
        const total = Math.floor(ms / 1000);
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = String(total % 60).padStart(2, '0');
        return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
    };
    const artworkOf = (item, size) => ((item && (item.artwork_url || (item.user && item.user.avatar_url) || item.avatar_url)) || '').replace('-large', `-${size}`);

    /* ---------- Playing a track we rendered ourselves ----------
       Only SoundCloud's own play buttons can start playback. If the track is already on the page as a
       native item its button is clicked in place; otherwise we go to the track's page and press play there. */
    let pendingAutoplay = null;
    const playTrack = (permalinkUrl) => {
        const path = new URL(permalinkUrl, location.origin).pathname;
        const link = [...document.querySelectorAll('.soundList__item a.soundTitle__title')].find(a => a.getAttribute('href') === path);
        const sound = link && link.closest('.sound');
        const btn = sound && sound.querySelector('.sc-button-play');
        if (btn) {
            // already the playing song: leave it alone rather than toggling it to paused
            if (!(isCurrentTrack(path) && document.querySelector('.playControls__play.playing'))) btn.click();
            return;
        }
        pendingAutoplay = { path, until: Date.now() + 10000 };
        navigate(path);
    };

    const runPendingAutoplay = () => {
        if (!pendingAutoplay) return;
        if (Date.now() > pendingAutoplay.until) { pendingAutoplay = null; return; }
        if (location.pathname !== pendingAutoplay.path) return;
        if (document.body.classList.contains('sc-track')) {
            // our own song page: wait until SoundCloud's hidden player page has caught up, then press its play
            const frameBtn = frameButton('Play', 'Pause');
            if (!frameBtn) return;
            pendingAutoplay = null;
            if (frameBtn.getAttribute('aria-label') === 'Play') frameBtn.click();
            return;
        }
        const btn = document.querySelector('.fullHero .sc-button-play');
        if (!btn) return;
        pendingAutoplay = null;
        if (!btn.classList.contains('sc-button-pause')) btn.click();
    };

    /* ---------- Release years on list items (shown under the title on discography tiles) ---------- */
    const markReleaseYears = () => {
        document.querySelectorAll('.soundTitle__uploadTime:not([data-sc-year]) time[datetime]').forEach((time) => {
            time.closest('.soundTitle__uploadTime').dataset.scYear = time.getAttribute('datetime').slice(0, 4);
        });
    };

    /* ---------- Artist page ---------- */
    const artistCache = new Map(); // permalink -> { user, top, related } (or a pending promise)
    let pendingArtistRender = null;

    const loadArtist = (permalink) => {
        if (!artistCache.has(permalink)) {
            artistCache.set(permalink, (async () => {
                const user = await api(`/resolve?url=${encodeURIComponent(`https://soundcloud.com/${permalink}`)}`);
                const [top, related] = await Promise.all([
                    api(`/users/${user.id}/toptracks?limit=10`).then(r => (r.collection || []).slice(0, 10)).catch(() => []),
                    api(`/users/${user.id}/relatedartists?limit=6`).then(r => (r.collection || []).slice(0, 6)).catch(() => [])
                ]);
                // which tabs actually lead somewhere
                const has = (path) => api(path).then(r => (r.collection || []).length > 0).catch(() => true);
                const [albums, sets, reposts] = await Promise.all([
                    has(`/users/${user.id}/albums?limit=1`),
                    has(`/users/${user.id}/playlists_without_albums?limit=1`),
                    has(`/stream/users/${user.id}/reposts?limit=1`)
                ]);
                const tabs = { 'popular-tracks': (user.track_count || 0) > 0, tracks: (user.track_count || 0) > 0, albums, sets, reposts };
                const data = { user, top, related, tabs };
                artistCache.set(permalink, data);
                return data;
            })().catch(() => { artistCache.delete(permalink); return null; }));
        }
        return artistCache.get(permalink);
    };

    const renderPopular = (section, data) => {
        section.dataset.for = data.user.permalink;
        section.classList.remove('sc-pop-open');
        section.innerHTML = `
            <div class="sc-pop-col">
                <h2>Popular</h2>
                <div class="sc-pop-list"></div>
                <button type="button" class="sc-pop-more">See more</button>
            </div>
            <div class="sc-fan-col">
                <h2>Fans also like</h2>
                <div class="sc-fan-list"></div>
            </div>
        `;

        const list = section.querySelector('.sc-pop-list');
        data.top.forEach((track, i) => {
            const row = document.createElement('div');
            row.className = 'sc-pop-row' + (i >= 5 ? ' sc-pop-extra' : '');
            row.innerHTML = `
                <span class="sc-pop-num">${i + 1}</span>
                <img alt="" />
                <span class="sc-pop-title"></span>
                <span class="sc-pop-plays">${(track.playback_count || 0).toLocaleString()}</span>
                <span class="sc-pop-time">${formatDuration(track.duration || 0)}</span>
            `;
            row.querySelector('img').src = artworkOf(track, 't120x120');
            row.querySelector('.sc-pop-title').textContent = track.title;
            row.title = track.title;
            row.addEventListener('click', () => playTrack(track.permalink_url));
            list.appendChild(row);
        });

        const more = section.querySelector('.sc-pop-more');
        if (data.top.length <= 5) more.remove();
        else more.addEventListener('click', () => {
            more.textContent = section.classList.toggle('sc-pop-open') ? 'Show less' : 'See more';
        });
        if (!data.top.length) section.querySelector('.sc-pop-col').remove();

        const fans = section.querySelector('.sc-fan-list');
        data.related.forEach((user) => {
            const row = document.createElement('a');
            row.className = 'sc-fan-row';
            row.href = `/${user.permalink}`;
            row.innerHTML = `
                <img alt="" />
                <div style="min-width:0">
                    <div class="sc-fan-name"></div>
                    <div class="sc-fan-sub">${compact.format(user.followers_count || 0)} followers</div>
                </div>
            `;
            row.querySelector('img').src = artworkOf(user, 't120x120');
            row.querySelector('.sc-fan-name').textContent = user.username;
            fans.appendChild(row);
        });
        if (!data.related.length) section.querySelector('.sc-fan-col').remove();
    };

    const updateArtistPage = () => {
        if (navFrozen) return;
        // SoundCloud no longer consistently wraps the profile header in
        // .l-user-hero on a first visit. The header itself identifies the page.
        const hero = document.querySelector('.profileHeader');
        const parts = location.pathname.split('/').filter(Boolean);
        const isProfile = !!hero && parts.length >= 1 && parts.length <= 2;
        const tab = parts[1] || '';

        document.body.classList.toggle('sc-artist', isProfile);
        document.body.classList.toggle('sc-artist-home', isProfile && !tab);
        document.body.classList.toggle('sc-tiles', isProfile);
        if (!isProfile) {
            document.body.classList.remove('sc-artist-loading');
            return;
        }

        const permalink = parts[0];

        // blurred backdrop comes from the profile picture
        const avatar = hero.querySelector('.profileHeaderInfo__avatar span.sc-artwork');
        const avatarBg = avatar ? window.getComputedStyle(avatar).backgroundImage : 'none';
        if (avatarBg && avatarBg !== 'none') {
            const big = avatarBg.replace(/-t\d+x\d+/, '-t500x500');
            if (document.body.style.getPropertyValue('--sc-artist-img') !== big) document.body.style.setProperty('--sc-artist-img', big);
        }

        // round play button in front of Follow
        const buttons = document.querySelector('.userInfoBar__buttons');
        if (buttons && !buttons.querySelector('.sc-artist-play')) {
            const play = document.createElement('button');
            play.type = 'button';
            play.className = 'sc-artist-play';
            play.title = 'Play';
            play.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.322 7.576a.5.5 0 0 1 0 .848l-6.557 4.098A.5.5 0 0 1 5 12.098V3.902a.5.5 0 0 1 .765-.424l6.557 4.098Z" fill="currentColor"></path></svg>';
            play.addEventListener('click', () => {
                const data = artistCache.get(location.pathname.split('/').filter(Boolean)[0]);
                if (data && data.top && data.top.length) { playTrack(data.top[0].permalink_url); return; }
                const first = document.querySelector('.userMain__content .soundList__item .sc-button-play');
                if (first) first.click();
            });
            buttons.prepend(play);
        }

        const data = loadArtist(permalink);
        if (!data || typeof data.then === 'function') {
            document.body.classList.toggle('sc-artist-loading', !!data);
            if (data && pendingArtistRender !== data) {
                pendingArtistRender = data;
                data.then((result) => {
                    if (pendingArtistRender === data) pendingArtistRender = null;
                    if (location.pathname.split('/').filter(Boolean)[0] !== permalink) return;
                    if (result) updateArtistPage();
                    else document.body.classList.remove('sc-artist-loading');
                });
            }
            return;
        }
        document.body.classList.remove('sc-artist-loading');

        // drop tabs that would open an empty list (never the one you are on)
        document.querySelectorAll('.profileTabs .g-tabs-item').forEach((item) => {
            const tabLink = item.querySelector('.g-tabs-link');
            const key = tabLink ? ((tabLink.getAttribute('href') || '').split('/').filter(Boolean)[1] || '') : '';
            item.classList.toggle('sc-tab-empty', !!tabLink && data.tabs[key] === false && !tabLink.classList.contains('active'));
        });

        // "16.7K followers . 36 tracks" under the name
        const content = hero.querySelector('.profileHeaderInfo__content');
        let stats = document.getElementById('sc-artist-stats');
        const statsText = `${compact.format(data.user.followers_count || 0)} followers • ${(data.user.track_count || 0).toLocaleString()} tracks`;
        if (content && (!stats || !content.contains(stats))) {
            if (stats) stats.remove();
            stats = document.createElement('div');
            stats.id = 'sc-artist-stats';
            content.appendChild(stats);
        }
        if (stats && stats.textContent !== statsText) stats.textContent = statsText;

        // Popular + Fans also like live inside .userInfoBar so they sit between the buttons and the tabs
        const bar = document.querySelector('.userInfoBar');
        if (bar) {
            let section = document.getElementById('sc-artist-popular');
            if (!section || !bar.contains(section)) {
                if (section) section.remove();
                section = document.createElement('section');
                section.id = 'sc-artist-popular';
                bar.appendChild(section);
            }
            if (section.dataset.for !== permalink) renderPopular(section, data);
        }
    };

    /* ---------- Song page ----------
       See CSS section 10. SoundCloud's own track page lives in iframe.webiIframe; we draw #sc-track-page
       over it and press the iframe's real buttons (found by aria-label) for anything that needs SoundCloud. */
    const strokeIcon = (inner, cls = '') => `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
    const ICONS = {
        play: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.322 7.576a.5.5 0 0 1 0 .848l-6.557 4.098A.5.5 0 0 1 5 12.098V3.902a.5.5 0 0 1 .765-.424l6.557 4.098Z" fill="currentColor"></path></svg>',
        pause: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 3h3v10H4zM9 3h3v10H9z" fill="currentColor"></path></svg>',
        shuffle: strokeIcon('<path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22"/><path d="m18 2 4 4-4 4"/><path d="M2 6h1.9c1.5 0 2.9.9 3.6 2.2"/><path d="M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"/><path d="m18 14 4 4-4 4"/>'),
        heart: strokeIcon('<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>', 'sc-fillable'),
        add: strokeIcon('<circle cx="12" cy="12" r="10"/><path d="M8 12h8"/><path d="M12 8v8"/>'),
        repost: strokeIcon('<path d="m2 9 3-3 3 3"/><path d="M13 18H7a2 2 0 0 1-2-2V6"/><path d="m22 15-3 3-3-3"/><path d="M11 6h6a2 2 0 0 1 2 2v10"/>'),
        link: strokeIcon('<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>'),
        clock: strokeIcon('<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>')
    };

    const currentPath = () => location.pathname.replace(/\/$/, '');
    const webiFrame = () => document.querySelector('iframe.webiIframe');
    const webiDoc = (frame) => { try { return frame ? frame.contentDocument : null; } catch (e) { return null; } };

    // A button inside SoundCloud's iframe, but only once the iframe is showing the same track as the address bar
    const frameButton = (...labels) => {
        const frame = webiFrame();
        const doc = webiDoc(frame);
        if (!doc || !doc.body) return null;
        if (frame.contentWindow.location.pathname.replace(/\/$/, '') !== '/n' + currentPath()) return null;
        for (const label of labels) {
            const btn = doc.querySelector(`main button[aria-label="${label}"]`);
            if (btn) return btn;
        }
        return null;
    };

    // Hide everything in the iframe except its dialogs / menus, and reveal the iframe only while one is open
    const setGhost = (frame, on) => {
        const doc = webiDoc(frame);
        if (!frame || !doc || !doc.documentElement || !doc.head) return;
        if (!doc.getElementById('sc-ghost-style')) {
            const style = doc.createElement('style');
            style.id = 'sc-ghost-style';
            style.textContent = `
                html.sc-ghost, html.sc-ghost body { background: transparent !important; }
                html.sc-ghost body > *:not(.MuiModal-root):not(.MuiPopover-root):not(.MuiDialog-root):not([role="dialog"]):not([role="presentation"]) { visibility: hidden !important; }
            `;
            doc.head.appendChild(style);
        }
        doc.documentElement.classList.toggle('sc-ghost', on);
        let open = false;
        if (on && doc.body) {
            open = [...doc.querySelectorAll('body > .MuiModal-root, body > .MuiPopover-root, body > .MuiDialog-root, body > [role="dialog"], body > [role="presentation"]')]
                .some(el => !el.classList.contains('MuiModal-hidden') && el.getClientRects().length > 0);
        }
        frame.classList.toggle('sc-modal-open', open);
    };

    const trackCache = new Map(); // path -> track | false (not a track) | pending promise
    const loadTrack = (path) => {
        if (!trackCache.has(path)) {
            trackCache.set(path, api(`/resolve?url=${encodeURIComponent('https://soundcloud.com' + path)}`)
                .then((res) => { const track = res && res.kind === 'track' ? res : false; trackCache.set(path, track); return track; })
                .catch(() => { trackCache.delete(path); return false; }));
        }
        return trackCache.get(path);
    };

    const isCurrentTrack = (path) => {
        const badge = document.querySelector('.playbackSoundBadge__titleLink');
        if (!badge) return false;
        const href = (badge.getAttribute('href') || '').split('?')[0];
        // tracks started from SoundCloud's iframe page show up as "/undefined/<track>", so fall back to the track slug
        return href === path || (href.startsWith('/undefined/') && href.split('/').pop() === path.split('/').pop());
    };

    const toggleTrackPlay = (tries = 0) => {
        const path = currentPath();
        if (isCurrentTrack(path)) {
            const main = document.querySelector('.playControls__play');
            if (main) main.click();
            return;
        }
        const btn = frameButton('Play', 'Pause');
        if (btn) btn.click();
        else if (tries < 10) setTimeout(() => { if (currentPath() === path) toggleTrackPlay(tries + 1); }, 400);
    };

    let trackNativeFor = null; // path where the user asked for SoundCloud's own view (comments, description)

    const renderTrackPage = (page, track, path) => {
        page.dataset.for = path;
        page.dataset.state = '';
        const year = (track.release_date || track.display_date || track.created_at || '').slice(0, 4);
        const secs = Math.floor((track.duration || 0) / 1000);
        const length = `${Math.floor(secs / 60)} min ${secs % 60} sec`;
        const released = new Date(track.release_date || track.display_date || track.created_at);
        const dateText = isNaN(released) ? '' : released.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });

        page.innerHTML = `
            <div class="sc-tp-hero">
                <img class="sc-tp-art" alt="" />
                <div class="sc-tp-info">
                    <div class="sc-tp-type">Single</div>
                    <h1 class="sc-tp-title"></h1>
                    <div class="sc-tp-meta">
                        <a class="sc-tp-artist"><img alt="" /><span></span></a>
                        <span>• ${year} • 1 song, ${length}</span>
                    </div>
                </div>
            </div>
            <div class="sc-tp-actions">
                <button type="button" class="sc-artist-play sc-track-play" title="Play"></button>
                <button type="button" class="sc-tp-btn" data-act="shuffle" title="Shuffle">${ICONS.shuffle}</button>
                <button type="button" class="sc-tp-btn" data-act="like" title="Like">${ICONS.heart}</button>
                <button type="button" class="sc-tp-btn" data-act="add" title="Add to playlist">${ICONS.add}</button>
                <button type="button" class="sc-tp-btn" data-act="repost" title="Repost">${ICONS.repost}</button>
                <button type="button" class="sc-tp-btn" data-act="copy" title="Copy link">${ICONS.link}</button>
                <button type="button" class="sc-tp-native" data-act="native" title="SoundCloud's own page, for writing a comment">Original page</button>
            </div>
            <div class="sc-tp-headslot"></div>
            <div class="sc-tp-row">
                <span class="sc-tp-num"><span class="sc-num-text">1</span><span class="sc-num-icon">${ICONS.play}</span></span>
                <img alt="" />
                <div style="min-width:0">
                    <div class="sc-tp-row-title"></div>
                    <div class="sc-tp-row-artist"></div>
                </div>
                <div class="sc-row-right">
                    <span class="sc-row-plays">${compact.format(track.playback_count || 0)}</span>
                    <button type="button" class="sc-tp-btn" data-act="like" title="Like">${ICONS.heart}</button>
                    <span class="sc-row-dur">${formatDuration(track.duration || 0)}</span>
                </div>
            </div>
            <div class="sc-tp-foot">
                <div>${dateText}</div>
                <div class="sc-tp-label"></div>
            </div>
            <div class="sc-tp-about">
                <h2>About</h2>
                <div class="sc-tp-about-text"></div>
                <button type="button" class="sc-tp-textbtn">Show more</button>
            </div>
            <div class="sc-tp-more-head">
                <h2></h2>
                <a>See discography</a>
            </div>
            <div class="sc-tp-more"></div>
            <div class="sc-tp-comments">
                <h2>Comments<span>${(track.comment_count || 0).toLocaleString()}</span></h2>
                <div class="sc-comment-list"></div>
                <button type="button" class="sc-tp-textbtn">Show more comments</button>
            </div>
        `;
        page.querySelector('.sc-tp-headslot').replaceWith(makeRowHead());

        const about = page.querySelector('.sc-tp-about');
        const description = (track.description || '').trim();
        if (!description) about.remove();
        else {
            about.querySelector('.sc-tp-about-text').textContent = description;
            const toggle = about.querySelector('.sc-tp-textbtn');
            if (description.split('\n').length <= 5 && description.length < 400) toggle.remove();
            else toggle.addEventListener('click', () => { toggle.textContent = about.classList.toggle('sc-open') ? 'Show less' : 'Show more'; });
        }
        loadComments(page, track, path);

        const user = track.user || {};
        page.querySelector('.sc-tp-art').src = artworkOf(track, 't500x500');
        page.querySelector('.sc-tp-title').textContent = track.title;
        page.querySelector('.sc-tp-artist').href = `/${user.permalink}`;
        page.querySelector('.sc-tp-artist img').src = (user.avatar_url || '').replace('-large', '-t120x120');
        page.querySelector('.sc-tp-artist span').textContent = user.username || '';
        page.querySelector('.sc-tp-row img').src = artworkOf(track, 't120x120');
        page.querySelector('.sc-tp-row-title').textContent = track.title;
        page.querySelector('.sc-tp-row-artist').textContent = user.username || '';
        page.querySelector('.sc-tp-label').textContent = `℗ ${year} ${track.label_name || user.username || ''}` + (track.genre ? ` • ${track.genre}` : '');
        page.querySelector('.sc-tp-more-head h2').textContent = `More by ${user.username || 'this artist'}`;
        page.querySelector('.sc-tp-more-head a').href = `/${user.permalink}`;
        document.body.style.setProperty('--sc-track-img', `url("${artworkOf(track, 't500x500')}")`);

        page.querySelector('.sc-track-play').addEventListener('click', () => toggleTrackPlay());
        // the row starts the song but never pauses it; pausing is for the play button and Space
        page.querySelector('.sc-tp-row').addEventListener('click', (e) => {
            if (e.target.closest('button')) return;
            if (isCurrentTrack(path) && document.querySelector('.playControls__play.playing')) return;
            toggleTrackPlay();
        });
        page.querySelectorAll('[data-act]').forEach((el) => el.addEventListener('click', () => {
            const act = el.dataset.act;
            if (act === 'shuffle') { const b = document.querySelector('.shuffleControl'); if (b) b.click(); }
            else if (act === 'like') { const b = frameButton('Like', 'Unlike'); if (b) b.click(); }
            else if (act === 'add') { const b = frameButton('Add to playlist'); if (b) b.click(); }
            else if (act === 'repost') { const b = frameButton('Repost', 'Unpost', 'Remove repost', 'Reposted'); if (b) b.click(); }
            else if (act === 'copy') {
                navigator.clipboard.writeText(location.origin + path).then(() => {
                    el.classList.add('sc-on');
                    setTimeout(() => el.classList.remove('sc-on'), 1200);
                }).catch(() => {});
            }
            else if (act === 'native') { trackNativeFor = path; updateTrackPage(); }
            setTimeout(syncTrackPage, 300);
        }));

        if (user.id) {
            api(`/users/${user.id}/tracks?limit=13`).then((res) => {
                if (page.dataset.for !== path) return;
                const grid = page.querySelector('.sc-tp-more');
                (res.collection || []).filter(t => t.id !== track.id).slice(0, 12).forEach((t) => {
                    const tile = document.createElement('a');
                    tile.className = 'sc-tile';
                    tile.href = new URL(t.permalink_url).pathname;
                    tile.innerHTML = '<img alt="" /><div class="sc-tile-title"></div><div class="sc-tile-sub"></div>';
                    tile.querySelector('img').src = artworkOf(t, 't300x300');
                    tile.querySelector('.sc-tile-title').textContent = t.title;
                    tile.querySelector('.sc-tile-sub').textContent = (t.release_date || t.display_date || t.created_at || '').slice(0, 4);
                    grid.appendChild(tile);
                });
                if (!grid.children.length) page.querySelector('.sc-tp-more-head').remove();
            }).catch(() => {});
        }
    };

    // keep play / like / shuffle in step with SoundCloud's real state
    const syncTrackPage = () => {
        const page = document.getElementById('sc-track-page');
        if (!page || !document.body.classList.contains('sc-track')) return;
        const current = isCurrentTrack(page.dataset.for);
        const state = current && document.querySelector('.playControls__play.playing') ? 'pause' : 'play';
        if (page.dataset.state !== state) {
            page.dataset.state = state;
            const play = page.querySelector('.sc-track-play');
            play.innerHTML = ICONS[state];
            play.title = state === 'pause' ? 'Pause' : 'Play';
            page.querySelector('.sc-num-icon').innerHTML = ICONS[state];
        }
        page.querySelector('.sc-tp-row').classList.toggle('sc-playing', current);
        const liked = !!frameButton('Unlike');
        page.querySelectorAll('[data-act="like"]').forEach(b => b.classList.toggle('sc-on', liked));
        page.querySelector('[data-act="shuffle"]').classList.toggle('sc-on', !!document.querySelector('.shuffleControl.m-shuffling'));
    };

    const updateTrackPage = () => {
        if (navFrozen) return;
        const frame = webiFrame();
        const active = !!frame && !frame.classList.contains('sc-hidden');
        const path = currentPath();
        if (trackNativeFor && trackNativeFor !== path) trackNativeFor = null;

        let track = null;
        if (active && path.split('/').filter(Boolean).length === 2) {
            const loaded = loadTrack(path);
            if (loaded && typeof loaded.then === 'function') loaded.then(() => { if (currentPath() === path) updateTrackPage(); });
            else if (loaded) track = loaded;
        }
        const custom = !!track && trackNativeFor !== path;

        document.body.classList.toggle('sc-webi', active);
        document.body.classList.toggle('sc-track', custom);
        document.body.classList.toggle('sc-track-native', active && !!track && !custom);
        if (frame) setGhost(frame, custom);

        if (!document.getElementById('sc-track-back')) {
            const back = document.createElement('button');
            back.type = 'button';
            back.id = 'sc-track-back';
            back.textContent = '← Back to song view';
            back.addEventListener('click', () => { trackNativeFor = null; updateTrackPage(); });
            document.body.appendChild(back);
        }
        if (!custom) return;

        const panel = document.querySelector('.l-container.l-content');
        if (!panel) return;
        let page = document.getElementById('sc-track-page');
        if (!page || !panel.contains(page)) {
            if (page) page.remove();
            page = document.createElement('div');
            page.id = 'sc-track-page';
            panel.appendChild(page);
        }
        if (page.dataset.for !== path) {
            renderTrackPage(page, track, path);
            const app = scrollArea();
            if (app) app.scrollTop = 0;
        if (PHONE) window.scrollTo(0, 0); // on a phone the page itself scrolls (see PHONE_CSS)
        }
        syncTrackPage();
    };

    /* ---------- Dynamic background ---------- */
    // Kawarp 1.3.1, MIT, copyright Better Lyrics. Embedded from the LiquidMusic theme.
    const ArtworkRenderer = (function () {
var __lmK=(()=>{var _=Object.defineProperty;var v=Object.getOwnPropertyDescriptor;var E=Object.getOwnPropertyNames;var F=Object.prototype.hasOwnProperty;var b=(h,e)=>{for(var i in e)_(h,i,{get:e[i],enumerable:!0})},S=(h,e,i,t)=>{if(e&&typeof e=="object"||typeof e=="function")for(let r of E(e))!F.call(h,r)&&r!==i&&_(h,r,{get:()=>e[r],enumerable:!(t=v(e,r))||t.enumerable});return h};var R=h=>S(_({},"__esModule",{value:!0}),h);var O={};b(O,{Kawarp:()=>T,default:()=>C});const f={sampleWidth:128,sampleHeight:72,downsampleFactor:2,frameRate:0,smoothing:0},A=.25,I=8,c=(h,e,i,t)=>typeof h=="number"&&Number.isFinite(h)?Math.min(t,Math.max(i,h)):e,x=h=>"naturalWidth"in h?[h.naturalWidth,h.naturalHeight]:"videoWidth"in h?[h.videoWidth,h.videoHeight]:"displayWidth"in h?[h.displayWidth,h.displayHeight]:[h.width,h.height],d=`
  attribute vec2 a_position;
  attribute vec2 a_texCoord;
  varying vec2 v_texCoord;
  void main() {
    gl_Position = vec4(a_position, 0.0, 1.0);
    v_texCoord = a_texCoord;
  }
`,P=`
  precision highp float;
  uniform sampler2D u_texture;
  uniform vec2 u_resolution;
  uniform float u_offset;
  varying vec2 v_texCoord;

  void main() {
    highp vec2 texelSize = 1.0 / u_resolution;
    highp vec4 color = vec4(0.0);

    color += texture2D(u_texture, v_texCoord + vec2(-u_offset, -u_offset) * texelSize);
    color += texture2D(u_texture, v_texCoord + vec2(u_offset, -u_offset) * texelSize);
    color += texture2D(u_texture, v_texCoord + vec2(-u_offset, u_offset) * texelSize);
    color += texture2D(u_texture, v_texCoord + vec2(u_offset, u_offset) * texelSize);

    gl_FragColor = color * 0.25;
  }
`,B=`
  precision highp float;
  uniform sampler2D u_texture1;
  uniform sampler2D u_texture2;
  uniform float u_blend;
  varying vec2 v_texCoord;

  void main() {
    vec4 color1 = texture2D(u_texture1, v_texCoord);
    vec4 color2 = texture2D(u_texture2, v_texCoord);
    gl_FragColor = mix(color1, color2, u_blend);
  }
`,w=`
  precision highp float;
  uniform sampler2D u_texture;
  uniform vec3 u_tintColor;
  uniform float u_tintIntensity;
  varying vec2 v_texCoord;

  void main() {
    vec4 color = texture2D(u_texture, v_texCoord);
    float luma = dot(color.rgb, vec3(0.299, 0.587, 0.114));

    // darkMask: 1.0 for black, 0.0 for luma >= 0.5
    float darkMask = 1.0 - smoothstep(0.0, 0.5, luma);

    // Blend dark areas toward tint color
    color.rgb = mix(color.rgb, u_tintColor, darkMask * u_tintIntensity);

    gl_FragColor = color;
  }
`,y=`
  precision highp float;
  uniform sampler2D u_texture;
  uniform float u_time;
  uniform float u_intensity;
  varying vec2 v_texCoord;

  vec3 mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
  vec2 mod289(vec2 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
  vec3 permute(vec3 x) { return mod289(((x*34.0)+1.0)*x); }

  float snoise(vec2 v) {
    const vec4 C = vec4(0.211324865405187, 0.366025403784439,
                        -0.577350269189626, 0.024390243902439);
    vec2 i  = floor(v + dot(v, C.yy));
    vec2 x0 = v - i + dot(i, C.xx);
    vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
    vec4 x12 = x0.xyxy + C.xxzz;
    x12.xy -= i1;
    i = mod289(i);
    vec3 p = permute(permute(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
    vec3 m = max(0.5 - vec3(dot(x0,x0), dot(x12.xy,x12.xy), dot(x12.zw,x12.zw)), 0.0);
    m = m*m; m = m*m;
    vec3 x = 2.0 * fract(p * C.www) - 1.0;
    vec3 h = abs(x) - 0.5;
    vec3 ox = floor(x + 0.5);
    vec3 a0 = x - ox;
    m *= 1.79284291400159 - 0.85373472095314 * (a0*a0 + h*h);
    vec3 g;
    g.x = a0.x * x0.x + h.x * x0.y;
    g.yz = a0.yz * x12.xz + h.yz * x12.yw;
    return 130.0 * dot(m, g);
  }

  void main() {
    vec2 uv = v_texCoord;
    float t = u_time * 0.05;

    vec2 center = uv - 0.5;
    float centerWeight = 1.0 - smoothstep(0.0, 0.7, length(center));

    // Large-scale movement (slow, big blobs)
    float n1 = snoise(uv * 0.35 + vec2(t, t * 0.7));
    float n2 = snoise(uv * 0.35 + vec2(-t * 0.8, t * 0.5) + vec2(50.0, 50.0));

    // Medium-scale detail (adds organic movement)
    float n3 = snoise(uv * 0.9 + vec2(t * 1.2, -t) + vec2(100.0, 0.0));
    float n4 = snoise(uv * 0.9 + vec2(-t, t * 1.1) + vec2(0.0, 100.0));

    // Combine two octaves
    vec2 warp = vec2(
      n1 * 0.65 + n3 * 0.35,
      n2 * 0.65 + n4 * 0.35
    ) * centerWeight;

    vec2 warpedUV = uv + warp * u_intensity;
    warpedUV = clamp(warpedUV, 0.0, 1.0);

    gl_FragColor = texture2D(u_texture, warpedUV);
  }
`,U=`
  precision highp float;
  uniform sampler2D u_texture;
  uniform float u_saturation;
  uniform float u_dithering;
  uniform float u_time;
  uniform float u_scale;
  uniform vec2 u_resolution;
  varying vec2 v_texCoord;

  highp float hash(highp vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
  }

  void main() {
    vec2 uv = (v_texCoord - 0.5) / u_scale + 0.5;
    uv = clamp(uv, 0.0, 1.0);

    vec4 color = texture2D(u_texture, uv);

    vec2 center = v_texCoord - 0.5;
    float vignette = 1.0 - dot(center, center) * 0.3;
    color.rgb *= vignette;

    float gray = dot(color.rgb, vec3(0.299, 0.587, 0.114));
    color.rgb = mix(vec3(gray), color.rgb, u_saturation);

    highp vec2 pixelPos = floor(v_texCoord * u_resolution);
    highp float noise = hash(vec3(pixelPos, floor(u_time * 60.0)));
    color.rgb += (noise - 0.5) * u_dithering;

    gl_FragColor = color;
  }
`,L=`
  precision highp float;
  uniform sampler2D u_texture;
  uniform vec2 u_texelSize;
  varying vec2 v_texCoord;

  void main() {
    vec2 offset = u_texelSize * 0.25;
    gl_FragColor = 0.25 * (
      texture2D(u_texture, v_texCoord + vec2(-offset.x, -offset.y)) +
      texture2D(u_texture, v_texCoord + vec2(offset.x, -offset.y)) +
      texture2D(u_texture, v_texCoord + vec2(-offset.x, offset.y)) +
      texture2D(u_texture, v_texCoord + vec2(offset.x, offset.y))
    );
  }
`,D=`
  precision highp float;
  uniform sampler2D u_texture;
  uniform sampler2D u_history;
  uniform float u_response;
  uniform float u_minStep;
  varying vec2 v_texCoord;

  void main() {
    vec4 history = texture2D(u_history, v_texCoord);
    vec4 current = texture2D(u_texture, v_texCoord);
    vec4 blended = mix(history, current, u_response);
    vec4 remaining = current - history;
    vec4 minimal = history + sign(remaining) * min(abs(remaining), vec4(u_minStep));
    gl_FragColor = mix(
      minimal,
      blended,
      step(abs(minimal - history), abs(blended - history))
    );
  }
`;class T{canvas;gl;halfFloatExt=null;halfFloatLinearExt=null;blurProgram;blendProgram;tintProgram;warpProgram;outputProgram;positionBuffer;texCoordBuffer;sourceTexture;blurFBO1;blurFBO2;currentAlbumFBO;nextAlbumFBO;warpFBO;animationId=null;lastFrameTime=0;accumulatedTime=0;isPlaying=!1;disposed=!1;isTransitioning=!1;transitionStartTime=0;_transitionDuration;_warpIntensity;_blurPasses;_animationSpeed;_targetAnimationSpeed;_saturation;_tintColor;_tintIntensity;_dithering;_scale;hasImage=!1;gl2;halfFloatRenderTargets=!1;float32RenderTargets=!1;floatLinearFiltering=!1;_highPrecisionOutput=!1;highPrecisionInputRequested;activeSourceTexture;imageSourceWidth=0;imageSourceHeight=0;videoFrameWidth=0;videoFrameHeight=0;video=null;videoLoadCount=0;shownVideoLoad=0;videoOptions={...f};videoCallbackId=null;videoUploadTexture=null;videoStages=[];videoHistory=[];videoHistoryIndex=0;hasVideoHistory=!1;videoSmoothingTarget=null;videoSmoothingTargetAt=0;videoSmoothedAt=0;videoHistoryStep=0;videoSampleSlot=Number.NEGATIVE_INFINITY;videoTargetsStale=!0;videoSourceWidth=0;videoSourceHeight=0;videoFrameTime=0;videoMediaTime=0;videoFrameShown=!1;videoFramePending=!1;retainedVideoFrame=null;samplingPrograms=null;sampleTargets=[];sampleTargetsLayout=[0,0,0];pendingSampleSize=0;samplePixelBuffer=null;pendingSample=null;attribs;uniforms;constructor(e,i={}){this.canvas=e;const t={alpha:!0,antialias:!1,depth:!1,stencil:!1,preserveDrawingBuffer:!0,powerPreference:"high-performance"},r=i.highPrecisionInput||i.highPrecisionOutput?e.getContext("webgl2",t):null,s=r??e.getContext("webgl",t);if(!s)throw new Error("WebGL not supported");this.gl=s,this.gl2=r,this.highPrecisionInputRequested=!!r&&!!i.highPrecisionInput,this.halfFloatExt=s.getExtension("OES_texture_half_float"),this.halfFloatLinearExt=s.getExtension("OES_texture_half_float_linear"),r&&(this.float32RenderTargets=!!r.getExtension("EXT_color_buffer_float"),this.halfFloatRenderTargets=this.float32RenderTargets||!!r.getExtension("EXT_color_buffer_half_float"),this.floatLinearFiltering=!!r.getExtension("OES_texture_float_linear")),this._warpIntensity=i.warpIntensity??1,this._blurPasses=i.blurPasses??8,this._animationSpeed=i.animationSpeed??1,this._targetAnimationSpeed=this._animationSpeed,this._transitionDuration=i.transitionDuration??1e3,this._saturation=i.saturation??1.5,this._tintColor=i.tintColor??[.157,.157,.235],this._tintIntensity=i.tintIntensity??.15,this._dithering=i.dithering??.008,this._scale=i.scale??1,this.blurProgram=this.createProgram(d,P),this.blendProgram=this.createProgram(d,B),this.tintProgram=this.createProgram(d,w),this.warpProgram=this.createProgram(d,y),this.outputProgram=this.createProgram(d,U),this.attribs={position:s.getAttribLocation(this.blurProgram,"a_position"),texCoord:s.getAttribLocation(this.blurProgram,"a_texCoord")},this.uniforms={blur:{resolution:s.getUniformLocation(this.blurProgram,"u_resolution"),texture:s.getUniformLocation(this.blurProgram,"u_texture"),offset:s.getUniformLocation(this.blurProgram,"u_offset")},blend:{texture1:s.getUniformLocation(this.blendProgram,"u_texture1"),texture2:s.getUniformLocation(this.blendProgram,"u_texture2"),blend:s.getUniformLocation(this.blendProgram,"u_blend")},warp:{texture:s.getUniformLocation(this.warpProgram,"u_texture"),time:s.getUniformLocation(this.warpProgram,"u_time"),intensity:s.getUniformLocation(this.warpProgram,"u_intensity")},tint:{texture:s.getUniformLocation(this.tintProgram,"u_texture"),tintColor:s.getUniformLocation(this.tintProgram,"u_tintColor"),tintIntensity:s.getUniformLocation(this.tintProgram,"u_tintIntensity")},output:{texture:s.getUniformLocation(this.outputProgram,"u_texture"),saturation:s.getUniformLocation(this.outputProgram,"u_saturation"),dithering:s.getUniformLocation(this.outputProgram,"u_dithering"),time:s.getUniformLocation(this.outputProgram,"u_time"),scale:s.getUniformLocation(this.outputProgram,"u_scale"),resolution:s.getUniformLocation(this.outputProgram,"u_resolution")}},this.positionBuffer=this.createBuffer(new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1])),this.texCoordBuffer=this.createBuffer(new Float32Array([0,0,1,0,0,1,0,1,1,0,1,1])),this.sourceTexture=this.createTexture(),this.activeSourceTexture=this.sourceTexture,this.blurFBO1=this.createFramebuffer(128,128,!0),this.blurFBO2=this.createFramebuffer(128,128,!0),this.currentAlbumFBO=this.createFramebuffer(128,128,!0),this.nextAlbumFBO=this.createFramebuffer(128,128,!0);const a=Math.max(1,e.width||640),n=Math.max(1,e.height||360);this.warpFBO=this.createFramebuffer(a,n,!0),i.highPrecisionOutput&&this.applyFloatDrawingBuffer()}get highPrecisionOutput(){return this._highPrecisionOutput}get highPrecisionInput(){return this.highPrecisionInputRequested&&this.float32RenderTargets}get warpIntensity(){return this._warpIntensity}set warpIntensity(e){this._warpIntensity=Math.max(0,Math.min(1,e))}get blurPasses(){return this._blurPasses}set blurPasses(e){const i=Math.max(0,Math.min(40,Math.floor(e)));i!==this._blurPasses&&(this._blurPasses=i,this.hasImage&&this.reblurCurrentImage())}get animationSpeed(){return this._targetAnimationSpeed}set animationSpeed(e){this._targetAnimationSpeed=Math.max(0,Math.min(16,e))}get transitionDuration(){return this._transitionDuration}set transitionDuration(e){this._transitionDuration=Math.max(0,Math.min(5e3,e))}get saturation(){return this._saturation}set saturation(e){this._saturation=Math.max(0,Math.min(3,e))}get tintColor(){return this._tintColor}set tintColor(e){const i=e.map(r=>Math.max(0,Math.min(1,r)));i.some((r,s)=>r!==this._tintColor[s])&&(this._tintColor=i,this.hasImage&&this.reblurCurrentImage())}get tintIntensity(){return this._tintIntensity}set tintIntensity(e){const i=Math.max(0,Math.min(1,e));i!==this._tintIntensity&&(this._tintIntensity=i,this.hasImage&&this.reblurCurrentImage())}get dithering(){return this._dithering}set dithering(e){this._dithering=Math.max(0,Math.min(.1,e))}get scale(){return this._scale}set scale(e){this._scale=Math.max(.01,Math.min(4,e))}setOptions(e){e.warpIntensity!==void 0&&(this.warpIntensity=e.warpIntensity),e.blurPasses!==void 0&&(this.blurPasses=e.blurPasses),e.animationSpeed!==void 0&&(this.animationSpeed=e.animationSpeed),e.transitionDuration!==void 0&&(this.transitionDuration=e.transitionDuration),e.saturation!==void 0&&(this.saturation=e.saturation),e.tintColor!==void 0&&(this.tintColor=e.tintColor),e.tintIntensity!==void 0&&(this.tintIntensity=e.tintIntensity),e.dithering!==void 0&&(this.dithering=e.dithering),e.scale!==void 0&&(this.scale=e.scale)}getOptions(){return{warpIntensity:this._warpIntensity,blurPasses:this._blurPasses,animationSpeed:this._targetAnimationSpeed,transitionDuration:this._transitionDuration,saturation:this._saturation,tintColor:this._tintColor,tintIntensity:this._tintIntensity,dithering:this._dithering,scale:this._scale}}async loadImage(e){if(!e)return;const i=this.videoLoadCount;let t=null;try{const a=await fetch(e,{mode:"cors"});if(a.ok){const n=await a.blob();t=await createImageBitmap(n)}}catch{}if(t||(t=await new Promise((a,n)=>{const o=new Image;o.crossOrigin="anonymous",o.onload=()=>a(o),o.onerror=()=>n(new Error(`Failed to load image: ${e}`)),o.src=e})),this.disposed||this.shownVideoLoad>i){"close"in t&&t.close();return}const r=!!this.video&&this.videoLoadCount!==i,s=this.gl;s.bindTexture(s.TEXTURE_2D,this.sourceTexture),s.pixelStorei(s.UNPACK_FLIP_Y_WEBGL,0),s.texImage2D(s.TEXTURE_2D,0,s.RGBA,s.RGBA,s.UNSIGNED_BYTE,t),[this.imageSourceWidth,this.imageSourceHeight]=x(t),"close"in t&&typeof t.close=="function"&&t.close(),this.processNewImage(this.sourceTexture,r)}loadImageElement(e){this.showImageElement(e,!1)}showImageElement(e,i){this.gl.bindTexture(this.gl.TEXTURE_2D,this.sourceTexture),this.gl.texImage2D(this.gl.TEXTURE_2D,0,this.gl.RGBA,this.gl.RGBA,this.gl.UNSIGNED_BYTE,e),[this.imageSourceWidth,this.imageSourceHeight]=x(e),this.processNewImage(this.sourceTexture,i)}loadImageData(e,i,t){this.gl.bindTexture(this.gl.TEXTURE_2D,this.sourceTexture),this.gl.texImage2D(this.gl.TEXTURE_2D,0,this.gl.RGBA,i,t,0,this.gl.RGBA,this.gl.UNSIGNED_BYTE,e instanceof Uint8ClampedArray?new Uint8Array(e.buffer):e),this.imageSourceWidth=i,this.imageSourceHeight=t,this.processNewImage()}loadFromImageData(e){this.loadImageData(e.data,e.width,e.height)}async loadBlob(e){const i=this.videoLoadCount,t=await createImageBitmap(e);if(this.disposed||this.shownVideoLoad>i){t.close();return}const r=!!this.video&&this.videoLoadCount!==i;this.showImageElement(t,r),t.close()}loadBase64(e){const i=e.startsWith("data:")?e:`data:image/png;base64,${e}`;return this.loadImage(i)}async loadArrayBuffer(e,i="image/png"){const t=new Blob([e],{type:i});return this.loadBlob(t)}loadGradient(e,i=135){const r=document.createElement("canvas");r.width=512,r.height=512;const s=r.getContext("2d");if(!s)return;const a=i*Math.PI/180,n=512/2-Math.cos(a)*512,o=512/2-Math.sin(a)*512,l=512/2+Math.cos(a)*512,u=512/2+Math.sin(a)*512,m=s.createLinearGradient(n,o,l,u);e.forEach((g,p)=>{m.addColorStop(p/(e.length-1),g)}),s.fillStyle=m,s.fillRect(0,0,512,512),this.loadImageElement(r)}loadVideo(e,i={}){if(this.disposed)return;if(typeof e.requestVideoFrameCallback!="function")throw new Error("Video sources require requestVideoFrameCallback");const t=this.video!==e;t&&(this.videoLoadCount++,this.unloadVideo(),this.video=e,this.videoFrameShown=!1,this.hasVideoHistory=!1,this.videoSampleSlot=Number.NEGATIVE_INFINITY);const r={sampleWidth:Math.round(c(i.sampleWidth,f.sampleWidth,1,1024)),sampleHeight:Math.round(c(i.sampleHeight,f.sampleHeight,1,1024)),downsampleFactor:c(i.downsampleFactor,f.downsampleFactor,1.25,4),frameRate:c(i.frameRate,f.frameRate,0,240),smoothing:c(i.smoothing,f.smoothing,0,1e4),onError:i.onError},s=this.videoOptions;(t||r.sampleWidth!==s.sampleWidth||r.sampleHeight!==s.sampleHeight||r.downsampleFactor!==s.downsampleFactor||r.smoothing>0!=s.smoothing>0)&&(this.videoTargetsStale=!0),this.videoOptions=r,this.requestVideoFrame(),e.readyState>=e.HAVE_CURRENT_DATA&&(t||e.paused&&this.videoTargetsStale)&&this.processVideoFrame(performance.now(),e.currentTime)}unloadVideo(){const e=this.video;e&&(this.videoCallbackId!==null&&(e.cancelVideoFrameCallback(this.videoCallbackId),this.videoCallbackId=null),e.removeEventListener("pause",this.resumeVideoCallbacks),this.video=null,this.videoFramePending=!1,this.releaseVideoTargets(),this.videoUploadTexture&&(this.gl.deleteTexture(this.videoUploadTexture),this.videoUploadTexture=null))}sampleSource(e=32){if(this.disposed||!this.hasImage)return Promise.resolve(null);const i=Math.round(c(e,32,1,128));if(this.pendingSample)return this.pendingSampleSize===i?this.pendingSample:this.pendingSample.then(()=>this.sampleSource(i));const t=this.gl,[r,s]=this.activeSourceTexture===this.sourceTexture?[this.imageSourceWidth,this.imageSourceHeight]:[this.videoFrameWidth,this.videoFrameHeight];this.prepareSampleTargets(r,s,i);let a=this.activeSourceTexture;for(const m of this.sampleTargets)this.drawDownsample(a,m),a=m.texture;const n=new Uint8Array(i*i*4),o=this.gl2;if(!o)return t.readPixels(0,0,i,i,t.RGBA,t.UNSIGNED_BYTE,n),Promise.resolve(n);this.samplePixelBuffer??=o.createBuffer(),o.bindBuffer(o.PIXEL_PACK_BUFFER,this.samplePixelBuffer),o.bufferData(o.PIXEL_PACK_BUFFER,n.byteLength,o.STREAM_READ),o.readPixels(0,0,i,i,o.RGBA,o.UNSIGNED_BYTE,0),o.bindBuffer(o.PIXEL_PACK_BUFFER,null);const l=o.fenceSync(o.SYNC_GPU_COMMANDS_COMPLETE,0);if(!l)return Promise.resolve(null);o.flush();const u=new Promise(m=>{const g=()=>{if(this.disposed){o.deleteSync(l),m(null);return}const p=o.clientWaitSync(l,0,0);if(p===o.TIMEOUT_EXPIRED){setTimeout(g,4);return}if(o.deleteSync(l),p===o.WAIT_FAILED){m(null);return}o.bindBuffer(o.PIXEL_PACK_BUFFER,this.samplePixelBuffer),o.getBufferSubData(o.PIXEL_PACK_BUFFER,0,n),o.bindBuffer(o.PIXEL_PACK_BUFFER,null),m(n)};setTimeout(g,0)}).finally(()=>{this.pendingSample=null});return this.pendingSample=u,this.pendingSampleSize=i,u}prepareSampleTargets(e,i,t){const[r,s,a]=this.sampleTargetsLayout;if(e===r&&i===s&&t===a)return;for(const l of this.sampleTargets)this.deleteFramebuffer(l);this.sampleTargets=[];let n=e,o=i;for(;n>t*2||o>t*2;)n=Math.max(t,Math.ceil(n/2)),o=Math.max(t,Math.ceil(o/2)),this.sampleTargets.push(this.createByteFramebuffer(n,o));this.sampleTargets.push(this.createByteFramebuffer(t,t)),this.sampleTargetsLayout=[e,i,t]}createByteFramebuffer(e,i){return this.gl2?this.createSizedFramebuffer(e,i,this.gl2.RGBA8):this.createFramebuffer(e,i)}requestVideoFrame(){!this.video||this.videoCallbackId!==null||(this.videoCallbackId=this.video.requestVideoFrameCallback(this.handleVideoFrame))}handleVideoFrame=(e,i)=>{this.videoCallbackId=null;const t=this.video;if(!t||this.disposed)return;if(!this.isPlaying&&!t.paused){this.videoFramePending=!0,t.addEventListener("pause",this.resumeVideoCallbacks,{once:!0});return}this.requestVideoFrame();const{frameRate:r}=this.videoOptions;if(r>0&&!t.paused){const s=1e3/r;if(e<this.videoSampleSlot+s*.75)return}this.processVideoFrame(e,i.mediaTime)};resumeVideoCallbacks=()=>{this.requestVideoFrame()};processVideoFrame(e,i){const t=this.video;if(!t||t.readyState<t.HAVE_CURRENT_DATA||t.videoWidth===0||t.videoHeight===0)return;const r=this.gl,s=e-this.videoFrameTime;try{this.prepareVideoTargets(t.videoWidth,t.videoHeight),r.activeTexture(r.TEXTURE0),r.bindTexture(r.TEXTURE_2D,this.videoUploadTexture),r.pixelStorei(r.UNPACK_FLIP_Y_WEBGL,!0),r.texImage2D(r.TEXTURE_2D,0,r.RGBA,r.RGBA,r.UNSIGNED_BYTE,t)}catch(u){const{onError:m}=this.videoOptions;this.unloadVideo(),m?.(u);return}finally{r.pixelStorei(r.UNPACK_FLIP_Y_WEBGL,!1)}let a=this.videoUploadTexture;for(const u of this.videoStages)this.drawDownsample(a,u),a=u.texture;const{smoothing:n}=this.videoOptions;let o=!1;if(n>0){const u=s/1e3*t.playbackRate,m=Math.abs(i-this.videoMediaTime-u)>A;!this.hasVideoHistory||!this.videoFrameShown||!this.isPlaying||t.paused||m?(a=this.drawSmoothing(a,1),this.videoSmoothingTarget=null):(this.videoSmoothingTarget||(this.videoSmoothedAt=e),this.videoSmoothingTarget=a,this.videoSmoothingTargetAt=e,o=!0),this.hasVideoHistory=!0}else this.hasVideoHistory=!1;const{frameRate:l}=this.videoOptions;if(l>0){const u=1e3/l;this.videoSampleSlot=e-this.videoSampleSlot>u*2?e:this.videoSampleSlot+u}this.videoFrameTime=e,this.videoMediaTime=i,this.videoFrameWidth=this.videoOptions.sampleWidth,this.videoFrameHeight=this.videoOptions.sampleHeight,o||this.showVideoFrame(a)}advanceVideoSmoothing(e){const i=this.videoSmoothingTarget;if(!i)return;const{smoothing:t}=this.videoOptions,r=e-this.videoSmoothingTargetAt>=t*I,s=Math.max(0,e-this.videoSmoothedAt);this.videoSmoothedAt=e;const a=r?1:1-Math.exp(-s/t);this.activeSourceTexture=this.drawSmoothing(i,a),this.releaseRetainedVideoFrame(),this.blurSourceInto(this.nextAlbumFBO),r&&(this.videoSmoothingTarget=null)}showVideoFrame(e){this.videoFrameShown?(this.activeSourceTexture=e,this.releaseRetainedVideoFrame(),this.blurSourceInto(this.nextAlbumFBO)):(this.videoFrameShown=!0,this.shownVideoLoad=this.videoLoadCount,this.processNewImage(e),this.isPlaying||(this.isTransitioning=!1)),this.isPlaying||this.render(this.accumulatedTime)}prepareVideoTargets(e,i){if(!this.videoTargetsStale&&e===this.videoSourceWidth&&i===this.videoSourceHeight)return;this.releaseVideoTargets(),this.videoUploadTexture??=this.createTexture();const{sampleWidth:t,sampleHeight:r,downsampleFactor:s,smoothing:a}=this.videoOptions;let n=e,o=i;for(;n>t*s||o>r*s;){const l=Math.max(t,Math.ceil(n/s)),u=Math.max(r,Math.ceil(o/s));if(l===n&&u===o)break;n=l,o=u,this.videoStages.push(this.createFramebuffer(n,o,!0))}if(this.videoStages.push(this.createFramebuffer(t,r,!0)),a>0){const l=this.highPrecisionInputRequested&&this.float32RenderTargets;for(let m=0;m<2;m++)this.videoHistory.push(this.gl2&&l?this.createSizedFramebuffer(t,r,this.gl2.RGBA32F):this.createFramebuffer(t,r,!0));const u=this.gl2?this.halfFloatRenderTargets:!!(this.halfFloatExt&&this.halfFloatLinearExt);this.videoHistoryStep=l?this.float32RenderTargets?0:1/255:u?1/1024:1/255}this.hasVideoHistory=!1,this.videoSourceWidth=e,this.videoSourceHeight=i,this.videoTargetsStale=!1}releaseVideoTargets(){for(const e of[...this.videoStages,...this.videoHistory])e.texture===this.activeSourceTexture?(this.releaseRetainedVideoFrame(),this.retainedVideoFrame=e):this.deleteFramebuffer(e);this.videoStages=[],this.videoHistory=[],this.videoSmoothingTarget=null,this.videoTargetsStale=!0}releaseRetainedVideoFrame(){!this.retainedVideoFrame||this.retainedVideoFrame.texture===this.activeSourceTexture||(this.deleteFramebuffer(this.retainedVideoFrame),this.retainedVideoFrame=null)}getSamplingPrograms(){if(this.samplingPrograms)return this.samplingPrograms;const e=this.gl,i=this.createProgram(d,L),t=this.createProgram(d,D);return this.samplingPrograms={downsample:i,smoothing:t,downsampleUniforms:{texture:e.getUniformLocation(i,"u_texture"),texelSize:e.getUniformLocation(i,"u_texelSize")},smoothingUniforms:{texture:e.getUniformLocation(t,"u_texture"),history:e.getUniformLocation(t,"u_history"),response:e.getUniformLocation(t,"u_response"),minStep:e.getUniformLocation(t,"u_minStep")}},this.samplingPrograms}drawDownsample(e,i){const t=this.gl,r=this.getSamplingPrograms();t.useProgram(r.downsample),this.setupAttributes(),t.bindFramebuffer(t.FRAMEBUFFER,i.framebuffer),t.viewport(0,0,i.width,i.height),t.activeTexture(t.TEXTURE0),t.bindTexture(t.TEXTURE_2D,e),t.uniform1i(r.downsampleUniforms.texture,0),t.uniform2f(r.downsampleUniforms.texelSize,1/i.width,1/i.height),t.drawArrays(t.TRIANGLES,0,6)}drawSmoothing(e,i){const t=this.gl,r=this.getSamplingPrograms(),s=this.videoHistory[this.videoHistoryIndex];this.videoHistoryIndex=1-this.videoHistoryIndex;const a=this.videoHistory[this.videoHistoryIndex];return!s||!a?e:(t.useProgram(r.smoothing),this.setupAttributes(),t.bindFramebuffer(t.FRAMEBUFFER,a.framebuffer),t.viewport(0,0,a.width,a.height),t.activeTexture(t.TEXTURE1),t.bindTexture(t.TEXTURE_2D,s.texture),t.uniform1i(r.smoothingUniforms.history,1),t.activeTexture(t.TEXTURE0),t.bindTexture(t.TEXTURE_2D,e),t.uniform1i(r.smoothingUniforms.texture,0),t.uniform1f(r.smoothingUniforms.response,i),t.uniform1f(r.smoothingUniforms.minStep,this.videoHistoryStep),t.drawArrays(t.TRIANGLES,0,6),a.texture)}processNewImage(e=this.sourceTexture,i=!1){if(e===this.sourceTexture&&!i&&this.unloadVideo(),this.activeSourceTexture=e,this.releaseRetainedVideoFrame(),!this.hasImage){this.blurSourceInto(this.nextAlbumFBO),this.blurSourceInto(this.currentAlbumFBO),this.hasImage=!0,this.isTransitioning=!1;return}const t=this.currentAlbumFBO;this.currentAlbumFBO=this.nextAlbumFBO,this.nextAlbumFBO=t,this.blurSourceInto(this.nextAlbumFBO),this.isTransitioning=!0,this.transitionStartTime=performance.now()}reblurCurrentImage(){this.blurSourceInto(this.nextAlbumFBO)}blurSourceInto(e){const i=this.gl;i.useProgram(this.tintProgram),this.setupAttributes(),i.bindFramebuffer(i.FRAMEBUFFER,this.blurFBO1.framebuffer),i.viewport(0,0,128,128),i.activeTexture(i.TEXTURE0),i.bindTexture(i.TEXTURE_2D,this.activeSourceTexture),i.uniform1i(this.uniforms.tint.texture,0),i.uniform3fv(this.uniforms.tint.tintColor,this._tintColor),i.uniform1f(this.uniforms.tint.tintIntensity,this._tintIntensity),i.drawArrays(i.TRIANGLES,0,6),i.useProgram(this.blurProgram),this.setupAttributes(),i.uniform2f(this.uniforms.blur.resolution,128,128),i.uniform1i(this.uniforms.blur.texture,0);let t=this.blurFBO1,r=this.blurFBO2;for(let s=0;s<this._blurPasses;s++){i.bindFramebuffer(i.FRAMEBUFFER,r.framebuffer),i.viewport(0,0,128,128),i.bindTexture(i.TEXTURE_2D,t.texture),i.uniform1f(this.uniforms.blur.offset,s+.5),i.drawArrays(i.TRIANGLES,0,6);const a=t;t=r,r=a}i.bindFramebuffer(i.FRAMEBUFFER,e.framebuffer),i.viewport(0,0,128,128),i.bindTexture(i.TEXTURE_2D,t.texture),i.uniform1f(this.uniforms.blur.offset,0),i.drawArrays(i.TRIANGLES,0,6)}resize(){const e=Math.max(1,this.canvas.width),i=Math.max(1,this.canvas.height);(this.warpFBO.width!==e||this.warpFBO.height!==i)&&(this.warpFBO&&this.deleteFramebuffer(this.warpFBO),this.warpFBO=this.createFramebuffer(e,i,!0))}start(){this.disposed||this.isPlaying||(this.isPlaying=!0,this.lastFrameTime=performance.now(),this.video&&(this.video.removeEventListener("pause",this.resumeVideoCallbacks),this.requestVideoFrame(),this.videoFramePending&&(this.videoFramePending=!1,this.processVideoFrame(this.lastFrameTime,this.video.currentTime))),this.animationId=requestAnimationFrame(this.renderLoop))}stop(){this.isPlaying=!1,this.animationId!==null&&(cancelAnimationFrame(this.animationId),this.animationId=null)}renderFrame(e){const i=performance.now();if(e!==void 0)this.render(e,i);else{const t=(i-this.lastFrameTime)/1e3;this.lastFrameTime=i,this._animationSpeed+=(this._targetAnimationSpeed-this._animationSpeed)*.05,this.accumulatedTime+=t*this._animationSpeed,this.render(this.accumulatedTime,i)}}dispose(){if(this.disposed)return;this.disposed=!0,this.stop(),this.unloadVideo();const e=this.gl;this.retainedVideoFrame&&this.deleteFramebuffer(this.retainedVideoFrame);for(const i of this.sampleTargets)this.deleteFramebuffer(i);this.samplingPrograms&&(e.deleteProgram(this.samplingPrograms.downsample),e.deleteProgram(this.samplingPrograms.smoothing)),this.gl2?.deleteBuffer(this.samplePixelBuffer),e.deleteProgram(this.blurProgram),e.deleteProgram(this.blendProgram),e.deleteProgram(this.tintProgram),e.deleteProgram(this.warpProgram),e.deleteProgram(this.outputProgram),e.deleteBuffer(this.positionBuffer),e.deleteBuffer(this.texCoordBuffer),e.deleteTexture(this.sourceTexture),this.deleteFramebuffer(this.blurFBO1),this.deleteFramebuffer(this.blurFBO2),this.deleteFramebuffer(this.currentAlbumFBO),this.deleteFramebuffer(this.nextAlbumFBO),this.deleteFramebuffer(this.warpFBO)}renderLoop=e=>{if(!this.isPlaying)return;const i=(e-this.lastFrameTime)/1e3;this.lastFrameTime=e,this._animationSpeed+=(this._targetAnimationSpeed-this._animationSpeed)*.05,this.accumulatedTime+=i*this._animationSpeed,this.render(this.accumulatedTime,e),this.animationId=requestAnimationFrame(this.renderLoop)};render(e,i=performance.now()){if(this.disposed||!this.hasImage)return;this.advanceVideoSmoothing(i);const t=this.gl,r=Math.max(1,this.canvas.width),s=Math.max(1,this.canvas.height);(this.warpFBO.width!==r||this.warpFBO.height!==s)&&(this.deleteFramebuffer(this.warpFBO),this.warpFBO=this.createFramebuffer(r,s,!0));let a=1;if(this.isTransitioning){const o=Math.max(0,i-this.transitionStartTime);a=this._transitionDuration>0?Math.min(1,o/this._transitionDuration):1,a>=1&&(this.isTransitioning=!1)}let n;if(this.isTransitioning&&a<1){t.useProgram(this.blendProgram),this.setupAttributes(),t.bindFramebuffer(t.FRAMEBUFFER,this.blurFBO1.framebuffer),t.viewport(0,0,128,128),t.activeTexture(t.TEXTURE0),t.bindTexture(t.TEXTURE_2D,this.currentAlbumFBO.texture),t.uniform1i(this.uniforms.blend.texture1,0),t.activeTexture(t.TEXTURE1),t.bindTexture(t.TEXTURE_2D,this.nextAlbumFBO.texture),t.uniform1i(this.uniforms.blend.texture2,1);const o=.5-.5*Math.cos(a*Math.PI);t.uniform1f(this.uniforms.blend.blend,o),t.drawArrays(t.TRIANGLES,0,6),n=this.blurFBO1.texture}else n=this.nextAlbumFBO.texture;t.useProgram(this.warpProgram),this.setupAttributes(),t.bindFramebuffer(t.FRAMEBUFFER,this.warpFBO.framebuffer),t.viewport(0,0,r,s),t.activeTexture(t.TEXTURE0),t.bindTexture(t.TEXTURE_2D,n),t.uniform1i(this.uniforms.warp.texture,0),t.uniform1f(this.uniforms.warp.time,e),t.uniform1f(this.uniforms.warp.intensity,this._warpIntensity),t.drawArrays(t.TRIANGLES,0,6),t.useProgram(this.outputProgram),this.setupAttributes(),t.bindFramebuffer(t.FRAMEBUFFER,null),t.viewport(0,0,r,s),t.bindTexture(t.TEXTURE_2D,this.warpFBO.texture),t.uniform1i(this.uniforms.output.texture,0),t.uniform1f(this.uniforms.output.saturation,this._saturation),t.uniform1f(this.uniforms.output.dithering,this._dithering),t.uniform1f(this.uniforms.output.time,e),t.uniform1f(this.uniforms.output.scale,this._scale),t.uniform2f(this.uniforms.output.resolution,r,s),t.drawArrays(t.TRIANGLES,0,6)}setupAttributes(){const e=this.gl;e.bindBuffer(e.ARRAY_BUFFER,this.positionBuffer),e.enableVertexAttribArray(this.attribs.position),e.vertexAttribPointer(this.attribs.position,2,e.FLOAT,!1,0,0),e.bindBuffer(e.ARRAY_BUFFER,this.texCoordBuffer),e.enableVertexAttribArray(this.attribs.texCoord),e.vertexAttribPointer(this.attribs.texCoord,2,e.FLOAT,!1,0,0)}createShader(e,i){const t=this.gl,r=t.createShader(e);if(!r)throw new Error("Failed to create shader");if(t.shaderSource(r,this.gl2&&e===t.FRAGMENT_SHADER?`precision highp sampler2D;
${i}`:i),t.compileShader(r),!t.getShaderParameter(r,t.COMPILE_STATUS)){const s=t.getShaderInfoLog(r);throw t.deleteShader(r),new Error(`Shader compile error: ${s}`)}return r}createProgram(e,i){const t=this.gl,r=this.createShader(t.VERTEX_SHADER,e),s=this.createShader(t.FRAGMENT_SHADER,i),a=t.createProgram();if(!a)throw new Error("Failed to create program");if(t.attachShader(a,r),t.attachShader(a,s),t.linkProgram(a),!t.getProgramParameter(a,t.LINK_STATUS)){const n=t.getProgramInfoLog(a);throw t.deleteProgram(a),new Error(`Program link error: ${n}`)}return t.deleteShader(r),t.deleteShader(s),a}createBuffer(e){const i=this.gl,t=i.createBuffer();if(!t)throw new Error("Failed to create buffer");return i.bindBuffer(i.ARRAY_BUFFER,t),i.bufferData(i.ARRAY_BUFFER,e,i.STATIC_DRAW),t}createTexture(){const e=this.gl,i=e.createTexture();if(!i)throw new Error("Failed to create texture");return e.bindTexture(e.TEXTURE_2D,i),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_S,e.CLAMP_TO_EDGE),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_T,e.CLAMP_TO_EDGE),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MIN_FILTER,e.LINEAR),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MAG_FILTER,e.LINEAR),i}createFramebuffer(e,i,t=!1){if(this.gl2)return this.createSizedFramebuffer(e,i,t&&this.halfFloatRenderTargets?this.gl2.RGBA16F:this.gl2.RGBA8);const r=this.gl,s=this.createTexture(),n=t&&this.halfFloatExt&&this.halfFloatLinearExt?this.halfFloatExt.HALF_FLOAT_OES:r.UNSIGNED_BYTE;r.texImage2D(r.TEXTURE_2D,0,r.RGBA,e,i,0,r.RGBA,n,null);const o=r.createFramebuffer();if(!o)throw new Error("Failed to create framebuffer");return r.bindFramebuffer(r.FRAMEBUFFER,o),r.framebufferTexture2D(r.FRAMEBUFFER,r.COLOR_ATTACHMENT0,r.TEXTURE_2D,s,0),{framebuffer:o,texture:s,width:e,height:i}}createSizedFramebuffer(e,i,t){const r=this.gl2,s=this.createTexture(),a=t===r.RGBA32F?r.FLOAT:t===r.RGBA16F?r.HALF_FLOAT:r.UNSIGNED_BYTE;t===r.RGBA32F&&!this.floatLinearFiltering&&(r.texParameteri(r.TEXTURE_2D,r.TEXTURE_MIN_FILTER,r.NEAREST),r.texParameteri(r.TEXTURE_2D,r.TEXTURE_MAG_FILTER,r.NEAREST)),r.texImage2D(r.TEXTURE_2D,0,t,e,i,0,r.RGBA,a,null);const n=r.createFramebuffer();if(!n)throw new Error("Failed to create framebuffer");return r.bindFramebuffer(r.FRAMEBUFFER,n),r.framebufferTexture2D(r.FRAMEBUFFER,r.COLOR_ATTACHMENT0,r.TEXTURE_2D,s,0),t!==r.RGBA8&&r.checkFramebufferStatus(r.FRAMEBUFFER)!==r.FRAMEBUFFER_COMPLETE&&(t===r.RGBA32F?this.float32RenderTargets=!1:this.halfFloatRenderTargets=!1,r.texParameteri(r.TEXTURE_2D,r.TEXTURE_MIN_FILTER,r.LINEAR),r.texParameteri(r.TEXTURE_2D,r.TEXTURE_MAG_FILTER,r.LINEAR),r.texImage2D(r.TEXTURE_2D,0,r.RGBA8,e,i,0,r.RGBA,r.UNSIGNED_BYTE,null)),{framebuffer:n,texture:s,width:e,height:i}}applyFloatDrawingBuffer(){const e=this.gl2;!e?.drawingBufferStorage||!this.halfFloatRenderTargets||(e.drawingBufferStorage(e.RGBA16F,Math.max(1,this.canvas.width),Math.max(1,this.canvas.height)),this._highPrecisionOutput=e.drawingBufferFormat===e.RGBA16F)}deleteFramebuffer(e){this.gl.deleteFramebuffer(e.framebuffer),this.gl.deleteTexture(e.texture)}}var C=T;return R(O);})();
	return __lmK.Kawarp;
})();
    const bg = document.createElement('div');
    bg.id = 'lc-dynamic-bg';
    Object.assign(bg.style, {
        position: 'fixed',
        top: '-10%',
        left: '-10%',
        width: '120vw',
        height: '120vh',
        zIndex: '-2',
        backgroundSize: 'cover',
        backgroundPosition: 'center',
        filter: 'blur(calc(var(--sc-bg-blur, 80) * 1px)) brightness(var(--sc-bg-brightness, 0.4))',
        transition: 'background-image 0.8s ease-in-out',
        pointerEvents: 'none'
    });
    document.body.appendChild(bg);
    const fluid = document.createElement('canvas');
    bg.appendChild(fluid);
    let renderer, coverUrl, frame, settleUntil;
    let pendingCover = Promise.resolve();
    let backdropMode = 'fluid';
    const setBackdropMode = (mode) => {
        backdropMode = mode;
        bg.dataset.mode = mode;
        if (mode === 'animated') renderer?.start();
        else {
            renderer?.stop();
            if (mode === 'fluid') settle();
        }
    };
    const settle = () => {
        if (!renderer) return;
        settleUntil = performance.now() + renderer.transitionDuration + 150;
        cancelAnimationFrame(frame);
        const draw = () => {
            renderer.renderFrame();
            if (performance.now() < settleUntil) frame = requestAnimationFrame(draw);
        };
        frame = requestAnimationFrame(draw);
    };
    const sizeFluid = () => {
        fluid.width = Math.max(1, Math.round(innerWidth / 2));
        fluid.height = Math.max(1, Math.round(innerHeight / 2));
        renderer?.resize();
        settle();
    };
    const showCover = url => {
        if (url === coverUrl) return;
        coverUrl = url;
        bg.style.backgroundImage = 'url(' + JSON.stringify(url) + ')';
        pendingCover = pendingCover.then(async () => {
            if (coverUrl !== url) return;
            try {
                if (!renderer) {
                    sizeFluid();
                    renderer = new ArtworkRenderer(fluid, { warpIntensity:1, blurPasses:8, animationSpeed:.1,
                        saturation:1.5, dithering:.008, tintIntensity:0, scale:1, transitionDuration:500 });
                    window.addEventListener('resize', sizeFluid);
                }
                await renderer.loadImage(url);
                if (coverUrl !== url) return;
                bg.classList.add('lc-fluid-ready');
                setBackdropMode(backdropMode);
            } catch {
                if (coverUrl === url) bg.classList.remove('lc-fluid-ready');
            }
        });
    };

    const updateBackground = () => {
        const panelCover = document.querySelector('#sc-lyrics .sc-ly-npv-art');
        const artEl = document.querySelector('.playControls__soundBadge .playbackSoundBadge__avatar span.sc-artwork');
        if (panelCover?.complete && panelCover.naturalWidth && (!artEl || getComputedStyle(artEl).backgroundImage === 'none')) showCover(panelCover.currentSrc);
        if (artEl) {
            let bgImg = window.getComputedStyle(artEl).backgroundImage;
            if (bgImg && bgImg !== 'none') {
                // badge art is only 50x50, swap to a bigger size so the blur isn't muddy
                bgImg = bgImg.replace('-t50x50', '-t500x500');
                const art = bgImg.match(/url\(["']?(.+?)["']?\)/);
                if (art) {
                    showCover(art[1]);
                    updateAccent(art[1].replace('-t500x500', '-t120x120'));
                }
            }
        }
    };

    /* ---------- Profile badge (top bar) ---------- */
    let profileResolved = false;
    const updateProfileBadge = () => {
        if (profileResolved) return;

        const profileImg = document.getElementById('sc-user-profile-img');
        const profileName = document.querySelector('.sc-top-profile-name');
        const profileBtn = document.querySelector('.sc-top-profile-btn');
        if (!profileImg) return;

        // Only trust SoundCloud's own "me" record (the user/profile record is whoever's page you're on)
        const hydration = pageHydration();
        if (Array.isArray(hydration)) {
            const me = hydration.find(item => item && (item.hydratable === 'meUser' || item.hydratable === 'me') && item.data);
            if (me) {
                if (me.data.avatar_url) profileImg.src = me.data.avatar_url.replace('-large', '-t120x120');
                if (profileName && me.data.username) profileName.innerText = me.data.username;
                if (profileBtn && me.data.permalink) profileBtn.href = `/${me.data.permalink}`;
                profileResolved = true;
            }
        }
    };

    /* ---------- Sidebar library ----------
       Filled from SoundCloud's own library API: your playlists, liked playlists / albums, and the artists
       you follow. (The old version scraped the Library page, which also picked up recently played tracks.) */
    const meData = () => {
        const hydration = pageHydration();
        const me = Array.isArray(hydration) && hydration.find(item => item && (item.hydratable === 'meUser' || item.hydratable === 'me') && item.data);
        return me ? me.data : null;
    };

    const collectPages = async (path, max) => {
        let items = [];
        let next = path;
        while (next && items.length < max) {
            const res = await api(next);
            items = items.concat(res.collection || []);
            next = res.next_href || null;
        }
        return items.slice(0, max);
    };

    const loadLibraryData = async (container) => {
        const me = meData();
        if (!me || !oauthToken()) return; // logged out: nothing to list

        const likedSub = document.getElementById('sc-lib-liked-sub');
        if (likedSub) likedSub.textContent = `Playlist • ${me.username}`;

        const [items, follows] = await Promise.all([
            collectPages('/me/library/all?limit=50', 150).catch(() => []),
            collectPages(`/users/${me.id}/followings?limit=50`, 150).catch(() => [])
        ]);

        const addRow = (href, title, imgUrl, type, sub) => {
            const row = document.createElement('a');
            row.className = 'sc-sidebar-row';
            row.href = href;
            row.title = title;
            row.dataset.type = type;
            row.innerHTML = `
                <div class="sc-sidebar-icon-box">
                    <img class="sc-sidebar-thumb ${type === 'artist' ? 'circle' : ''}" alt="" />
                </div>
                <div class="sc-sidebar-text-wrap">
                    <div class="sc-sidebar-title"></div>
                    <div class="sc-sidebar-item-sub"></div>
                </div>
            `;
            // set as properties, not markup, so a title with < or " in it can't break the row
            if (imgUrl) row.querySelector('img').src = imgUrl.replace('-large', '-t200x200');
            row.querySelector('.sc-sidebar-title').textContent = title;
            row.querySelector('.sc-sidebar-item-sub').textContent = sub;
            container.appendChild(row);
        };

        container.textContent = '';
        const seen = new Set();
        items.forEach((item) => {
            const list = item.playlist || item.system_playlist;
            if (!list || !list.permalink_url) return;
            const href = new URL(list.permalink_url).pathname;
            if (seen.has(href)) return;
            seen.add(href);
            const art = list.artwork_url || list.calculated_artwork_url ||
                (list.tracks && list.tracks[0] && list.tracks[0].artwork_url) || (list.user && list.user.avatar_url) || '';
            const kind = list.is_album ? (list.set_type === 'ep' ? 'EP' : list.set_type === 'single' ? 'Single' : 'Album') : 'Playlist';
            addRow(href, list.title, art, 'playlist', `${kind} • ${list.user ? list.user.username : 'SoundCloud'}`);
        });
        follows.forEach((user) => {
            if (user && user.permalink) addRow(`/${user.permalink}`, user.username, user.avatar_url || '', 'artist', 'Artist');
        });
    };

    /* ---------- Floating main panel ----------
       #app is a fixed, rounded box that scrolls on its own (so it can stop short of the bottom like Spotify's
       panels). SoundCloud only loads more items when the *window* scrolls, so every scroll is passed on. */
    const scrollArea = () => document.getElementById('app');

    const setupScrollArea = () => {
        const app = scrollArea();
        if (!app || app.dataset.scScroll) return;
        app.dataset.scScroll = '1';
        let queued = false;
        app.addEventListener('scroll', () => {
            if (queued) return;
            queued = true;
            requestAnimationFrame(() => {
                queued = false;
                W.dispatchEvent(new Event('scroll'));
            });
        }, { passive: true });
    };

    let lastScrollPath = location.pathname;
    let keepScrollPath = null; // set for navigations that should not jump back to the top (profile tabs)
    const resetScrollOnNavigate = () => {
        if (location.pathname === lastScrollPath) return;
        lastScrollPath = location.pathname;
        if (keepScrollPath === location.pathname) { keepScrollPath = null; return; }
        const app = scrollArea();
        if (app) app.scrollTop = 0;
        if (PHONE) window.scrollTo(0, 0); // on a phone the page itself scrolls (see PHONE_CSS)
    };

    /* ---------- Your own data, kept on this computer ----------
       Listening (how much of each song you actually heard), when songs were added to playlists (SoundCloud
       doesn't keep that), and each playlist's track list and track lengths, so opening a playlist again only
       asks SoundCloud about songs it hasn't seen. Kept in the userscript manager's storage (Tampermonkey: not
       readable by the page, and it survives clearing the site's data); localStorage where there is none.
       Nothing here is sent anywhere. */
    const lcStore = {
        get: async (key, fallback) => {
            try {
                if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
                if (typeof GM !== 'undefined' && GM && typeof GM.getValue === 'function') return await GM.getValue(key, fallback);
            } catch (e) {}
            try { const raw = localStorage.getItem('sc-lc-' + key); return raw === null ? fallback : JSON.parse(raw); } catch (e) { return fallback; }
        },
        set: async (key, value) => {
            try {
                if (typeof GM_setValue === 'function') { GM_setValue(key, value); return; }
                if (typeof GM !== 'undefined' && GM && typeof GM.setValue === 'function') { await GM.setValue(key, value); return; }
            } catch (e) {}
            try { localStorage.setItem('sc-lc-' + key, JSON.stringify(value)); } catch (e) {}
        }
    };

    /* Listening. A play counts once you've heard 30 s of a song (half of it, for songs under a minute), as
       Spotify counts them. Time heard is wall-clock time while the player says it's playing, so it keeps
       counting in a background tab. Every playthrough also goes in a log ([start, song, seconds, counted]),
       for totals by day, month or year. Saved every 20 s and when the page is left; each save adds to what is
       stored, so two SoundCloud tabs don't overwrite each other. */
    const LISTEN_LOG_MAX = 100000;
    const listen = { path: null, lastPos: 0, lastWall: 0, wasPlaying: false, heard: 0, counted: false, start: 0, pending: { tracks: {}, log: [], hist: [] }, saving: false, histSeen: null, histBusy: false };
    const playThreshold = (dur) => (dur > 0 ? Math.min(30, dur / 2) : 30);
    const nowPlayingPath = () => {
        const a = document.querySelector('.playbackSoundBadge__titleLink');
        return a ? (a.getAttribute('href') || '').split('?')[0] : null;
    };
    const pendingTrack = (path, np) => {
        const now = Date.now();
        const t = listen.pending.tracks[path] || (listen.pending.tracks[path] = { t: '', a: '', d: 0, plays: 0, secs: 0, first: now, last: now });
        if (np) { t.t = np.title || t.t; t.a = np.artist || t.a; t.d = np.duration || t.d; }
        return t;
    };
    const endPlaythrough = () => {
        if (listen.path && listen.heard >= 1) listen.pending.log.push([listen.start, listen.path, Math.round(listen.heard), listen.counted ? 1 : 0]);
        listen.heard = 0;
        listen.counted = false;
        listen.start = Date.now();
    };
    const tickListening = () => {
        const np = nowPlaying();
        const path = nowPlayingPath();
        const wall = Date.now();
        const playing = !!document.querySelector('.playControls__play.playing');
        if (!np || !path) { listen.wasPlaying = false; return; }
        if (path !== listen.path) {
            endPlaythrough();
            listen.path = path;
            listen.lastPos = np.position;
            listen.lastWall = wall;
            listen.wasPlaying = playing;
            return;
        }
        // started over (repeat, or back to the start): a new playthrough
        if (np.position < 5 && listen.lastPos - np.position > 10 && listen.heard >= playThreshold(np.duration)) endPlaythrough();
        const elapsed = (wall - listen.lastWall) / 1000;
        if (playing && listen.wasPlaying && elapsed > 0 && elapsed < 90) {
            const t = pendingTrack(path, np);
            t.secs += elapsed;
            t.last = wall;
            listen.heard += elapsed;
            if (!listen.counted && listen.heard >= playThreshold(np.duration)) { listen.counted = true; t.plays++; }
        }
        listen.lastPos = np.position;
        listen.lastWall = wall;
        listen.wasPlaying = playing;
    };
    // histSeen: the newest SoundCloud history entry already taken in (see importPlayHistory)
    const emptyListens = (histSeen = 0) => ({ v: 1, since: Date.now(), tracks: {}, log: [], histSeen });
    const readListens = async () => {
        const data = await lcStore.get('listens', null);
        return data && data.tracks ? data : emptyListens();
    };
    const saveListening = async (final) => {
        if (final) endPlaythrough();
        const pending = listen.pending;
        if (listen.saving || (!Object.keys(pending.tracks).length && !pending.log.length && !pending.hist.length)) return;
        listen.saving = true;
        listen.pending = { tracks: {}, log: [], hist: [] };
        try {
            const data = await readListens();
            Object.entries(pending.tracks).forEach(([path, p]) => {
                const t = data.tracks[path] || (data.tracks[path] = { t: '', a: '', d: 0, plays: 0, secs: 0, first: p.first, last: p.last });
                t.t = p.t || t.t; t.a = p.a || t.a; t.d = p.d || t.d;
                t.plays += p.plays;
                t.secs = Math.round((t.secs + p.secs) * 10) / 10;
                t.first = Math.min(t.first || p.first, p.first);
                t.last = Math.max(t.last || 0, p.last);
            });
            data.log = data.log.concat(pending.log);
            // plays from SoundCloud's history; another tab may have taken some of them in already
            const seen = data.histSeen || 0;
            const once = new Set();
            const fresh = pending.hist.filter((h) => { const k = h.e[0] + '|' + h.e[1]; if (h.mark || h.e[0] <= seen || once.has(k)) return false; once.add(k); return true; });
            fresh.forEach(({ e, info }) => {
                const t = data.tracks[e[1]] || (data.tracks[e[1]] = { t: '', a: '', d: 0, plays: 0, secs: 0, first: e[0], last: e[0] });
                t.t = t.t || info.t; t.a = t.a || info.a; t.d = t.d || info.d;
                t.plays += e[3];
                t.secs = Math.round((t.secs + e[2]) * 10) / 10;
                t.first = Math.min(t.first || e[0], e[0]);
                t.last = Math.max(t.last || 0, e[0]);
                data.log.push(e);
            });
            if (pending.hist.length) {
                data.histSeen = Math.max(seen, ...pending.hist.map(h => h.e[0]));
                if (fresh.length) data.histFrom = Math.min(data.histFrom || Infinity, ...fresh.map(h => h.e[0]));
                data.log.sort((a, b) => a[0] - b[0]);
            }
            listen.histSeen = Math.max(listen.histSeen || 0, data.histSeen || 0);
            if (data.log.length > LISTEN_LOG_MAX) data.log = data.log.slice(-LISTEN_LOG_MAX);
            await lcStore.set('listens', data);
        } catch (e) {
            // put it back for the next try
            Object.entries(pending.tracks).forEach(([path, p]) => {
                const t = pendingTrack(path);
                t.t = t.t || p.t; t.a = t.a || p.a; t.d = t.d || p.d;
                t.plays += p.plays; t.secs += p.secs; t.first = Math.min(t.first, p.first);
            });
            listen.pending.log = pending.log.concat(listen.pending.log);
            listen.pending.hist = pending.hist.concat(listen.pending.hist);
        }
        listen.saving = false;
    };

    /* Plays on your phone (or anywhere else). SoundCloud keeps a history of what your account played
       (/me/play-history/tracks: the song and when it started), but only your latest play of each song:
       playing a song again moves it to the top. So this checks every few minutes while SoundCloud is open
       here, and when you come back it takes in everything played since. Each entry is heard until the next
       one started, at most the song's length; the 30-second rule then decides whether it was a play or a
       skip. Plays LiquidCloud measured itself on this computer are left out. Log entries from here have a
       fifth field, 1. What this can't see: a song repeated while nothing was checking counts once, and
       time paused shows up as time heard. */
    const HISTORY_PAGES_FIRST = 30; // first time: up to 3000 entries back
    const HISTORY_PAGES = 10;
    const importPlayHistory = async () => {
        if (listen.histBusy || !oauthToken()) return;
        listen.histBusy = true;
        try {
            const data = await readListens();
            const seen = Math.max(listen.histSeen || 0, data.histSeen || 0);
            const entries = []; // newest first, as SoundCloud gives them
            let next = '/me/play-history/tracks?limit=100&linked_partitioning=1';
            for (let page = 0; next && page < (seen ? HISTORY_PAGES : HISTORY_PAGES_FIRST); page++) {
                const res = await api(next).catch(() => null);
                if (!res || !Array.isArray(res.collection)) break;
                res.collection.forEach((h) => {
                    const ts = new Date(h && h.played_at).getTime();
                    const t = h && h.track;
                    if (!ts || !t || !t.permalink_url) return;
                    let path;
                    try { path = new URL(t.permalink_url).pathname; } catch (e) { return; }
                    entries.push({ ts, path, dur: (t.duration || 0) / 1000, t: t.title || '', a: (t.user && t.user.username) || '' });
                });
                const last = entries[entries.length - 1];
                if (last && last.ts <= seen) break; // reached what was taken in before
                next = res.next_href || null;
            }
            if (!entries.length) return;
            // what this computer measured itself, to leave out
            const local = {};
            const addLocal = (ts, path) => { (local[path] || (local[path] = [])).push(ts); };
            const oldest = entries[entries.length - 1].ts - 600000;
            data.log.forEach((e) => { if (!e[4] && e[0] >= oldest) addLocal(e[0], e[1]); });
            listen.pending.log.forEach(e => addLocal(e[0], e[1]));
            if (listen.path) addLocal(listen.start, listen.path);
            const measuredHere = (h) => (local[h.path] || []).some(ts => Math.abs(ts - h.ts) < 180000);
            const now = Date.now();
            entries.forEach((h, i) => {
                if (h.ts <= seen) return;
                const newer = i > 0 ? entries[i - 1].ts : 0;
                // the newest one may still be playing: wait until the next song starts or it has surely ended
                if (!newer && now - h.ts < (h.dur || 600) * 1000 + 60000) return;
                const heard = Math.max(0, Math.min(((newer || now) - h.ts) / 1000, h.dur || Infinity));
                if (measuredHere(h)) {
                    listen.pending.hist.push({ e: null, skip: true, ts: h.ts });
                    return;
                }
                if (heard < 1) return;
                const counted = heard >= playThreshold(h.dur) ? 1 : 0;
                listen.pending.hist.push({ e: [h.ts, h.path, Math.round(heard), counted, 1], info: { t: h.t, a: h.a, d: h.dur } });
            });
            // entries measured here only move the "seen" mark on
            const skips = listen.pending.hist.filter(h => h.skip);
            listen.pending.hist = listen.pending.hist.filter(h => !h.skip);
            if (skips.length) {
                const mark = Math.max(...skips.map(h => h.ts));
                listen.pending.hist.push({ e: [mark, '', 0, 0, 1], info: {}, mark: true });
            }
            await saveListening(false);
        } finally {
            listen.histBusy = false;
        }
    };
    const setupListening = () => {
        if (document.body.dataset.scListening) return;
        document.body.dataset.scListening = '1';
        setInterval(tickListening, 1000);
        setInterval(() => saveListening(false), 20000);
        // the playthrough so far goes in the log too, so leaving the page loses nothing
        window.addEventListener('pagehide', () => { tickListening(); saveListening(true); });
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) { tickListening(); saveListening(false); }
            else importPlayHistory();
        });
        // plays from your phone and other devices
        setTimeout(importPlayHistory, 15000);
        setInterval(importPlayHistory, 3 * 60 * 1000);
    };

    /* Playlists. Each playlist's track list is kept; a song that appears in it later is dated then. Songs
       already there the first time LiquidCloud saw a playlist have no date (SoundCloud doesn't say). Your
       own playlists are checked every half hour while SoundCloud is open (one request for up to 50), so a
       song added on your phone is dated within about half an hour of you next opening SoundCloud here.
       Track paths and lengths are kept too, so a playlist opens from what is saved and only new songs are
       looked up. */
    let playlistStore = null; // playlist id -> { path, modified, since, ids: [track id], added: { track id: ms or 0 }, user_id, avatar }
    let trackInfo = null;     // track id -> [path, length in ms]
    let storesReady = null;
    const loadStores = () => storesReady || (storesReady = (async () => {
        playlistStore = (await lcStore.get('playlists', null)) || {};
        trackInfo = (await lcStore.get('trackinfo', null)) || {};
    })());
    let storeSaveTimer = 0;
    const savePlaylistStores = () => {
        clearTimeout(storeSaveTimer);
        storeSaveTimer = setTimeout(() => { lcStore.set('playlists', playlistStore); lcStore.set('trackinfo', trackInfo); }, 1500);
    };
    const noteTrackInfo = (t) => {
        if (!t || !t.id || !t.permalink_url) return;
        trackInfo[t.id] = [new URL(t.permalink_url).pathname, t.duration || 0];
    };
    // a fresh copy of a playlist from SoundCloud: its order, and dates for songs not there before
    const snapshotPlaylist = (playlist) => {
        if (!playlist || !playlist.id || !Array.isArray(playlist.tracks)) return;
        const ids = playlist.tracks.map(t => t.id).filter(Boolean);
        const complete = !playlist.track_count || ids.length === playlist.track_count;
        const now = Date.now();
        let entry = playlistStore[playlist.id];
        if (!entry) {
            entry = playlistStore[playlist.id] = { since: now, added: {} };
            ids.forEach((id) => { entry.added[id] = 0; }); // already there: date unknown
        } else {
            ids.forEach((id) => { if (!(id in entry.added)) entry.added[id] = now; });
            // removed songs lose their date, so adding one back dates it again
            if (complete) { const keep = new Set(ids); Object.keys(entry.added).forEach((id) => { if (!keep.has(Number(id))) delete entry.added[id]; }); }
        }
        if (complete) entry.ids = ids;
        if (playlist.permalink_url) entry.path = new URL(playlist.permalink_url).pathname;
        entry.modified = playlist.last_modified || entry.modified;
        entry.user_id = playlist.user_id;
        if (playlist.user && playlist.user.avatar_url) entry.avatar = playlist.user.avatar_url;
        playlist.tracks.forEach(noteTrackInfo);
        savePlaylistStores();
    };
    // your own playlists, a page of 50 at a time
    let lastPlaylistSweep = 0;
    const sweepOwnPlaylists = async () => {
        const me = meData();
        if (!me || !me.id || Date.now() - lastPlaylistSweep < 25 * 60 * 1000) return;
        lastPlaylistSweep = Date.now();
        await loadStores();
        let next = `/users/${me.id}/playlists_without_albums?limit=50&linked_partitioning=1`;
        for (let page = 0; next && page < 20; page++) {
            const res = await api(next).catch(() => null);
            if (!res || !Array.isArray(res.collection)) break;
            res.collection.forEach((p) => { if (p && p.kind === 'playlist' && p.user_id === me.id) snapshotPlaylist(p); });
            next = res.next_href || null;
        }
    };
    const setupPlaylistSweep = () => {
        if (document.body.dataset.scSweep) return;
        document.body.dataset.scSweep = '1';
        setTimeout(sweepOwnPlaylists, 10000);
        setInterval(sweepOwnPlaylists, 5 * 60 * 1000); // runs at most every 25 minutes
    };
    const addedDateText = (ms) => {
        if (!ms) return '';
        const days = Math.floor((Date.now() - ms) / 86400000);
        if (days < 1) { const hours = Math.floor((Date.now() - ms) / 3600000); return hours < 1 ? 'Just now' : `${hours} hour${hours === 1 ? '' : 's'} ago`; }
        if (days < 7) return `${days} day${days === 1 ? '' : 's'} ago`;
        return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    };

    /* ---------- Playlist pages: header row, creator avatar, track lengths ---------- */
    const makeRowHead = () => {
        const head = document.createElement('div');
        head.className = 'sc-tp-head';
        head.innerHTML = `
            <span class="sc-tp-num">#</span>
            <span>Title</span>
            <div class="sc-row-right">
                <span class="sc-row-album">Album</span>
                <span class="sc-row-added">Date added</span>
                <span class="sc-row-dur">${ICONS.clock}</span>
            </div>
        `;
        return head;
    };

    const playlistCache = new Map(); // path -> { playlist, durations, ids, added } | false | pending promise
    // what a playlist page needs, from the saved track list and track info
    const playlistData = (entry, playlist) => {
        const durations = new Map(); // track path -> ms
        const ids = new Map();       // track path -> id (used when reordering and removing)
        const titles = new Map();    // SoundCloud can replace the playing row's title node
        (playlist.tracks || []).forEach((track) => {
            if (track?.permalink_url && track.title) {
                try { titles.set(new URL(track.permalink_url).pathname, track.title.trim()); } catch (_) {}
            }
        });
        (entry.ids || []).forEach((id) => {
            const info = trackInfo[id];
            if (!info) return;
            ids.set(info[0], id);
            if (info[1]) durations.set(info[0], info[1]);
        });
        return { playlist, durations, ids, titles, added: entry.added || {} };
    };
    // one request for the playlist; then only songs never seen before are looked up (50 a request)
    const fetchPlaylist = async (path) => {
        await loadStores();
        const playlist = await api(`/resolve?url=${encodeURIComponent('https://soundcloud.com' + path)}`);
        if (!playlist || playlist.kind !== 'playlist') return false;
        snapshotPlaylist(playlist);
        const entry = playlistStore[playlist.id];
        if (!entry.ids) entry.ids = (playlist.tracks || []).map(t => t.id).filter(Boolean);
        const missing = entry.ids.filter(id => !trackInfo[id]);
        for (let i = 0; i < missing.length; i += 50) {
            const batch = await api(`/tracks?ids=${missing.slice(i, i + 50).join(',')}`).catch(() => []);
            (Array.isArray(batch) ? batch : []).forEach(noteTrackInfo);
        }
        if (missing.length) savePlaylistStores();
        return playlistData(entry, playlist);
    };
    const loadPlaylist = (path) => {
        if (!playlistCache.has(path)) {
            playlistCache.set(path, (async () => {
                await loadStores();
                const saved = Object.entries(playlistStore).find(([, e]) => e.path === path && e.ids);
                if (saved) {
                    // straight from what is saved; then one quick request to SoundCloud for changes
                    const [id, e] = saved;
                    const data = playlistData(e, { id: Number(id), kind: 'playlist', user_id: e.user_id, user: { avatar_url: e.avatar || '' } });
                    playlistCache.set(path, data);
                    fetchPlaylist(path).then((fresh) => {
                        if (!fresh) return;
                        playlistCache.set(path, fresh);
                        if (currentPath() === path) updatePlaylistPage();
                    }).catch(() => {});
                    return data;
                }
                const data = await fetchPlaylist(path);
                playlistCache.set(path, data);
                return data;
            })().catch(() => { playlistCache.delete(path); return false; }));
        }
        return playlistCache.get(path);
    };

    const playlistRowObservers = new WeakMap();
    const watchPlaylistRows = (list) => {
        const host = list.closest('.listenDetails') || list.parentElement;
        if (!host || playlistRowObservers.has(host)) return;
        let scheduled = false;
        const observer = new MutationObserver(() => {
            const current = host.querySelector('.listenDetails__trackList');
            if (scheduled || !current || !Array.from(current.querySelectorAll('.trackItem__additional'))
                .some((right) => !right.querySelector('.sc-track-album')?.textContent?.trim())) return;
            scheduled = true;
            requestAnimationFrame(() => {
                scheduled = false;
                if (host.isConnected) updatePlaylistPage();
            });
        });
        observer.observe(host, { childList: true, characterData: true, subtree: true });
        playlistRowObservers.set(host, observer);
    };

    const updatePlaylistPage = () => {
        if (navFrozen) return;
        if (reorder.on && reorder.path !== currentPath()) setReorderMode(false); // left the playlist mid-reorder
        const list = document.querySelector('.listenDetails__trackList');
        const parts = location.pathname.split('/').filter(Boolean);
        if (!list || parts.length !== 3 || parts[1] !== 'sets') return;
        watchPlaylistRows(list);
        const path = currentPath();
        const play = document.querySelector('.fullHero .soundTitle__playButton');
        const playlistActions = () => document.querySelector('.listenEngagement__footer .soundActions,.listenEngagement__footer .sc-button-group,.listenEngagement__footer');
        if (play && !play.querySelector('.lc-set-tools') && !document.documentElement.classList.contains('sc-phone')) {
            const tools = document.createElement('div');
            tools.className = 'lc-set-tools';
            const art = list.querySelector('.trackItem__image img,.trackItem__image .sc-artwork') || document.querySelector('.fullHero__artwork img,.fullHero__artwork .sc-artwork');
            const imageUrl = art && (art.currentSrc || getComputedStyle(art).backgroundImage.match(/url\(["']?(.*?)["']?\)/)?.[1]);
            if (imageUrl) {
                const cover = new Image();
                cover.alt = ''; cover.className = 'lc-cover'; cover.src = imageUrl;
                tools.append(cover);
            }
            for (const [label, selector, drawing] of [
                ['Shuffle', '.shuffleControl', '<path d="M3 6h3c5 0 7 12 12 12h3m-4-4 4 4-4 4M3 18h3c2 0 4-3 5-5m2-3c2-3 3-4 5-4h3m-4-4 4 4-4 4"/>'],
                ['Download', '.sc-button-download', '<circle cx="12" cy="12" r="10"/><path d="M12 6v12m-5-5 5 5 5-5"/>'],
                ['Share playlist', '.sc-button-share', '<circle cx="15" cy="8" r="4"/><path d="M7 21c0-8 5-6 5-10m6 0c0 4 5 4 5 10H7M4 3v7M1 6h7"/>']
            ]) {
                const button = document.createElement('button');
                button.type = 'button'; button.title = label; button.setAttribute('aria-label', label);
                button.innerHTML = strokeIcon(drawing);
                const target = () => label === 'Shuffle' ? document.querySelector(selector) : playlistActions()?.querySelector(selector);
                button.dataset.nativeTarget = selector; button.onclick = () => target()?.click();
                tools.append(button);
            }
            const more = document.createElement('details');
            more.innerHTML = '<summary aria-label="More playlist actions"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="4" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="20" cy="12" r="1.6"/></svg></summary><div></div>';
            more.addEventListener('toggle', () => {
                if (!more.open) return;
                const menu = more.querySelector('div'); menu.replaceChildren();
                for (const native of playlistActions()?.querySelectorAll('button,.sc-button') || []) {
                    const name = native.title || native.getAttribute('aria-label') || native.textContent.trim();
                    if (!name) continue;
                    const entry = document.createElement('button'); entry.type = 'button'; entry.textContent = name;
                    entry.onclick = () => { more.open = false; native.click(); };
                    menu.append(entry);
                }
            });
            tools.append(more); play.append(tools);
        }
        for (const button of play?.querySelectorAll('[data-native-target]') || []) {
            const scope = button.dataset.nativeTarget === '.shuffleControl' ? document : playlistActions();
            button.disabled = !scope?.querySelector(button.dataset.nativeTarget);
        }

        if (!list.querySelector('.sc-tp-head')) list.prepend(makeRowHead());

        const data = loadPlaylist(path);
        if (!data) return;
        if (typeof data.then === 'function') { data.then(() => { if (currentPath() === path) updatePlaylistPage(); }); return; }

        const link = document.querySelector('.fullHero .soundTitle__username a');
        const owner = data.playlist.user;
        const toolbar = play?.querySelector('.lc-set-tools');
        if (toolbar && !toolbar.querySelector('.lc-cover')) {
            const src = data.playlist.artwork_url || data.playlist.tracks?.find(track => track.artwork_url)?.artwork_url;
            if (src) {
                const cover = new Image();
                cover.className = 'lc-cover'; cover.alt = ''; cover.src = src;
                toolbar.prepend(cover);
            }
        }
        if (link && owner && owner.avatar_url && !link.querySelector('.sc-hero-avatar')) {
            const img = document.createElement('img');
            img.className = 'sc-hero-avatar';
            img.alt = '';
            img.src = owner.avatar_url.replace('-large', '-t120x120');
            link.prepend(img);
        }
        // Spotify's public-playlist hero uses an explicit public label and a
        // compact add/follow affordance immediately before the owner avatar.
        const hero = document.querySelector('.fullHero');
        if (hero) {
            const heroTitle = hero.querySelector('.soundTitle__title');
            if (heroTitle) { heroTitle.style.setProperty('font-size', '36px', 'important'); heroTitle.style.setProperty('font-weight', '700', 'important'); heroTitle.style.setProperty('letter-spacing', '-0.02em', 'important'); }
            const walker = document.createTreeWalker(hero, NodeFilter.SHOW_TEXT);
            let textNode;
            while ((textNode = walker.nextNode())) {
                if (textNode.nodeValue.trim() === 'Playlist') textNode.nodeValue = textNode.nodeValue.replace('Playlist', 'Public Playlist');
            }
            if (link && !link.querySelector('.lc-hero-plus')) {
                const plus = document.createElement('span');
                plus.className = 'lc-hero-plus';
                plus.textContent = '+';
                plus.setAttribute('aria-hidden', 'true');
                link.prepend(plus);
            }

            // Replace SoundCloud's native "tracks / duration / updated" trio
            // with Spotify's compact public-playlist summary.  Keep the owner
            // link and avatar native so navigation and accessibility remain
            // intact, while the wording and duration are deterministic.
            const tracks = Array.isArray(data.playlist.tracks) ? data.playlist.tracks : [];
            const trackCount = Number(data.playlist.track_count) || tracks.length;
            const totalMs = tracks.reduce((sum, track) => sum + (Number(track?.duration) || 0), 0);
            const totalMinutes = Math.max(1, Math.round(totalMs / 60000));
            const hours = Math.floor(totalMinutes / 60);
            const minutes = totalMinutes % 60;
            const durationLabel = hours ? `${hours} hr ${minutes} min` : `${minutes} min`;
            let summary = hero.querySelector('.lc-spotify-meta');
            if (!summary) {
                summary = document.createElement('span');
                summary.className = 'lc-spotify-meta';
                const anchor = hero.querySelector('.soundTitle__username');
                (anchor?.parentElement || hero.querySelector('.fullHero__foreground'))?.append(summary);
            }
            summary.textContent = `${trackCount} songs, about ${durationLabel}`;
            hero.querySelectorAll('.fullHero__tracksSummary,.fullHero__info').forEach((el) => {
                el.setAttribute('aria-hidden', 'true');
                el.style.setProperty('display', 'none', 'important');
            });
        }

        // your own playlists: rows can be dragged into a new order (setupTrackReorder)
        const me = meData();
        if (me && data.playlist.user_id === me.id) {
            ensureReorderBar(list);
            // rows that load while reorder mode is on become draggable too
            if (reorder.on) list.querySelectorAll('li').forEach((li) => { if (!li.draggable && li.querySelector('.trackItem')) li.draggable = true; });
        }

        // checked on every pass: SoundCloud rebuilds a row's right-hand side when it starts playing
        list.querySelectorAll('.trackItem').forEach((item) => {
            const title = item.querySelector('.trackItem__trackTitle');
            const right = item.querySelector('.trackItem__additional');
            if (!title || !right) return;
            const trackPath = (title.getAttribute('href') || '').split('?')[0];
            let album = right.querySelector('.sc-track-album');
            if (!album) {
                album = document.createElement('span');
                album.className = 'sc-track-album';
                right.prepend(album);
            }
            const albumTitle = data.titles.get(trackPath) || title.textContent.trim() || item.dataset.lcAlbumTitle;
            if (albumTitle) {
                item.dataset.lcAlbumTitle = albumTitle;
                if (album.textContent !== albumTitle) album.textContent = albumTitle;
            }
            // when it was added (kept by LiquidCloud: see snapshotPlaylist)
            const trackId = data.ids.get(trackPath);
            const addedAt = (trackId && data.added && data.added[trackId]) || 0;
            const addedText = addedDateText(addedAt);
            let added = right.querySelector('.sc-track-added');
            if (!added) { added = document.createElement('span'); added.className = 'sc-track-added'; right.appendChild(added); }
            if (added.textContent !== addedText) {
                added.textContent = addedText;
                added.title = addedAt ? new Date(addedAt).toLocaleString() : 'Already in the playlist when LiquidCloud started keeping dates';
            }
            if (right.querySelector('.sc-track-dur')) return;
            const ms = data.durations.get(trackPath);
            if (!ms) return;
            const span = document.createElement('span');
            span.className = 'sc-track-dur';
            span.textContent = formatDuration(ms);
            right.appendChild(span);
        });
    };

    /* ---------- Song page: comments ---------- */
    const timeAgo = (iso) => {
        const secs = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
        const units = [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]];
        for (const [name, size] of units) {
            if (secs >= size) { const n = Math.floor(secs / size); return `${n} ${name}${n === 1 ? '' : 's'} ago`; }
        }
        return 'just now';
    };

    // Seeking and volume work by sending SoundCloud's own sliders the mouse events of a drag. SoundCloud
    // turns the pointer position into a value using the bar's normal size, so while the events are sent the
    // player bar is put (invisibly, within one frame) into its normal open shape. Otherwise, with the bar
    // shrunk to its "On hover" capsule or hidden in fullscreen, every seek landed near 0:00 and every
    // volume change read as maximum.
    const withBarGeometry = (fn) => {
        const body = document.body;
        body.classList.add('sc-bar-measure');
        try { return fn(); }
        finally {
            body.classList.remove('sc-bar-measure');
            body.classList.add('sc-bar-notrans'); // go back without animating from the open shape
            void body.offsetWidth;
            setTimeout(() => body.classList.remove('sc-bar-notrans'), 80);
        }
    };

    const seekTo = (seconds) => withBarGeometry(() => {
        const bar = document.querySelector('.playbackTimeline__progressWrapper');
        if (!bar) return;
        const max = Number(bar.getAttribute('aria-valuemax')) || 0;
        if (!max) return;
        const rect = bar.getBoundingClientRect();
        const x = rect.left + rect.width * Math.min(0.999, Math.max(0, seconds / max));
        const fire = (el, type) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: rect.top + 2, button: 0, buttons: 1 }));
        fire(bar, 'mousedown');
        fire(document, 'mousemove');
        fire(document, 'mouseup');
    });

    const loadComments = async (page, track, path, url) => {
        const box = page.querySelector('.sc-tp-comments');
        if (!box) return;
        const list = box.querySelector('.sc-comment-list');
        const more = box.querySelector('.sc-tp-textbtn');
        more.style.display = 'none';
        let res;
        try { res = await api(url || `/tracks/${track.id}/comments?threaded=0&filter_replies=1&limit=20&offset=0&linked_partitioning=1`); }
        catch (e) { return; }
        if (page.dataset.for !== path) return;
        (res.collection || []).forEach((c) => {
            const user = c.user || {};
            const row = document.createElement('div');
            row.className = 'sc-comment';
            row.innerHTML = `
                <img alt="" />
                <div>
                    <div class="sc-comment-head"><a></a> at <button type="button" class="sc-comment-time"></button> · <span></span></div>
                    <div class="sc-comment-body"></div>
                </div>
            `;
            row.querySelector('img').src = (user.avatar_url || '').replace('-large', '-t120x120');
            const name = row.querySelector('.sc-comment-head a');
            name.textContent = user.username || 'Unknown';
            name.href = `/${user.permalink || ''}`;
            const stamp = row.querySelector('.sc-comment-time');
            stamp.textContent = formatDuration(c.timestamp || 0);
            stamp.title = 'Jump to this moment';
            stamp.addEventListener('click', () => { if (isCurrentTrack(path)) seekTo((c.timestamp || 0) / 1000); });
            row.querySelector('.sc-comment-head span').textContent = timeAgo(c.created_at);
            row.querySelector('.sc-comment-body').textContent = c.body || '';
            list.appendChild(row);
        });
        if (!list.children.length) { box.style.display = 'none'; return; }
        if (res.next_href) {
            more.style.display = '';
            more.onclick = () => loadComments(page, track, path, res.next_href);
        }
    };

    /* ---------- Lyrics (LRCLIB) ----------
       Looks the playing track up on lrclib.net, shows synced lines in the right-hand panel, highlights
       the current one and lets you click a line to jump there. Falls back to plain text when a song has
       no timestamps. */
    const lyrics = { key: null, lines: null, synced: false, active: -1, lastWheel: 0, frameState: null };
    const lyricsCache = new Map(); // key -> { synced, lines } | null

    const nowPlaying = () => {
        const title = document.querySelector('.playbackSoundBadge__titleLink');
        const artist = document.querySelector('.playbackSoundBadge__lightLink');
        const bar = document.querySelector('.playbackTimeline__progressWrapper');
        if (!title || !bar) return null;
        return {
            title: title.getAttribute('title') || '',
            artist: artist ? (artist.getAttribute('title') || artist.textContent || '') : '',
            duration: Number(bar.getAttribute('aria-valuemax')) || 0,
            position: Number(bar.getAttribute('aria-valuenow')) || 0
        };
    };

    // The one place promo junk is stripped from a title: "(prod. x)", "[OUT NOW]", "*new*", "w/ someone",
    // "OUT EVERYWHERE"... Used for track rows, the fullscreen title and the lyrics search.
    const cleanTitle = (text) => (text || '')
        .replace(/^\d+[\s\.\·]+/, '')
        .replace(/\s*\([^)]*\)/g, '')
        .replace(/\s*\[[^\]]*\]/g, '')
        .replace(/\s*\*[^^*]*\*/g, '')
        .replace(/\s+\*?(NOW\s+ON\s+ALL|OUT\s+EVERYWHERE|MUSIC\s+VID(?:EO)?|OUT\s+ON\s+YT)\b.*$/i, '')
        .replace(/\s+w\/\s+.*/i, '')
        .trim();

    // Lyrics search starts from cleanTitle and also drops trailing credits and hashtags, which never
    // appear in LRCLIB's song names
    const cleanSongTitle = (text, artist = '') => {
        let title = cleanTitle(text)
            .replace(/\s+(prod\.?|ft\.?|feat\.?)\s.*$/i, '')
            .replace(/\s*#\S+/g, '')
            .trim();
        const by = title.match(/\s+by\s+(.+)$/i);
        if (by && artist && plainKey(by[1]) === plainKey(cleanArtistName(artist)))
            title = title.slice(0, by.index).trim();
        return title;
    };
    const cleanArtistName = (text) => text.replace(/\s*\(@[^)]*\)/g, '').replace(/\s*@\S+/g, '').trim();

    const parseLrc = (lrc) => {
        const lines = [];
        lrc.split('\n').forEach((raw) => {
            const m = raw.match(/^\s*\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/);
            if (m) lines.push({ t: Number(m[1]) * 60 + Number(m[2]), text: m[3].trim() });
        });
        return lines;
    };

    const pickLyrics = (results, duration) => {
        let best = null;
        let bestScore = 0;
        (Array.isArray(results) ? results : []).forEach((r) => {
            if (r.instrumental || (!r.syncedLyrics && !r.plainLyrics)) return;
            let score = r.syncedLyrics ? 100 : 40;
            if (r.duration && duration) {
                const diff = Math.abs(r.duration - duration);
                if (diff > 8) return;         // a different recording
                score += 50 - diff * 5;
            }
            if (score > bestScore) { bestScore = score; best = r; }
        });
        return best;
    };

    const fetchLyrics = async (np) => {
        const artist = cleanArtistName(np.artist);
        const candidates = [{ track: cleanSongTitle(np.title, artist), artist }];
        // uploads titled "Artist - Song"
        const dash = np.title.split(/\s+[-–—]\s+/);
        if (dash.length === 2) candidates.push({ track: cleanSongTitle(dash[1]), artist: cleanArtistName(dash[0]) });
        for (const c of candidates) {
            if (!c.track) continue;
            const url = new URL('https://lrclib.net/api/search');
            url.searchParams.set('track_name', c.track);
            if (c.artist) url.searchParams.set('artist_name', c.artist);
            let results = [];
            try { const res = await fetch(url); if (res.ok) results = await res.json(); } catch (e) {}
            const hit = pickLyrics(results, np.duration);
            if (hit) {
                if (hit.syncedLyrics) {
                    const lines = parseLrc(hit.syncedLyrics);
                    if (lines.length) return { synced: true, lines };
                }
                if (hit.plainLyrics) return { synced: false, lines: hit.plainLyrics.split('\n').map(text => ({ t: 0, text: text.trim() })) };
            }
        }
        // nothing synced anywhere: plain lyrics from Genius
        return fetchGeniusLyrics(np).catch(() => null);
    };

    /* ---------- Genius (last resort, never time-synced) ----------
       Genius has no lyrics API, so this searches its site and reads the lyrics off the song's page. That
       is a cross-site request the page itself may not make; the userscript manager makes it (gmRequest). */
    const gmGet = (url) => new Promise((resolve, reject) => {
        gmRequest({ method: 'GET', url, timeout: 12000, onload: resolve, onerror: reject, ontimeout: reject });
    });

    const plainKey = (text) => (text || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');

    const fetchGeniusLyrics = async (np) => {
        const pairs = [[cleanSongTitle(np.title, np.artist), cleanArtistName(np.artist)]];
        const dash = np.title.split(/\s+[-\u2013\u2014]\s+/);
        if (dash.length === 2) pairs.push([cleanSongTitle(dash[1]), cleanArtistName(dash[0])]);
        for (const [title, artist] of pairs) {
            if (!title) continue;
            const search = await gmGet(`https://genius.com/api/search/multi?per_page=5&q=${encodeURIComponent(`${artist} ${title}`)}`);
            let sections = [];
            try { sections = JSON.parse(search.responseText).response.sections || []; } catch (e) {}
            const songs = sections.flatMap(sec => sec.hits || []).filter(hit => hit.type === 'song' && hit.result).map(hit => hit.result);
            // only accept a hit whose title and artist both line up, so a wrong song's lyrics are never shown
            const wantTitle = plainKey(title);
            const wantArtist = plainKey(artist);
            const hit = songs.find((song) => {
                const gotTitle = plainKey(song.title);
                const gotArtist = plainKey(song.primary_artist && song.primary_artist.name);
                const titleOk = gotTitle === wantTitle || (wantTitle.length > 3 && (gotTitle.includes(wantTitle) || wantTitle.includes(gotTitle)));
                const artistOk = !wantArtist || gotArtist.includes(wantArtist) || wantArtist.includes(gotArtist);
                return titleOk && artistOk && gotTitle && gotArtist;
            });
            if (!hit || !hit.url) continue;
            const page = await gmGet(hit.url);
            const doc = new DOMParser().parseFromString(page.responseText, 'text/html');
            const blocks = [...doc.querySelectorAll('[data-lyrics-container="true"]')];
            if (!blocks.length) continue;
            const text = blocks.map((block) => {
                block.querySelectorAll('[data-exclude-from-selection="true"]').forEach(el => el.remove()); // page furniture
                block.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
                return block.textContent;
            }).join('\n');
            const lines = text.split('\n').map(line => ({ t: 0, text: line.trim() }));
            while (lines.length && !lines[0].text) lines.shift();
            if (lines.some(line => line.text)) return { synced: false, lines, credit: 'Lyrics from Genius' };
        }
        return null;
    };

    const lyricsPanel = () => {
        let panel = document.getElementById('sc-lyrics');
        if (!panel) {
            panel = document.createElement('div');
            panel.id = 'sc-lyrics';
            panel.innerHTML = `
                <div class="sc-ly-npv">
                    <div class="sc-ly-npv-top"><span>Now Playing</span><button type="button" class="sc-ly-npv-more" aria-label="More options">•••</button></div>
                    <img class="sc-ly-npv-art" alt="" />
                    <div class="sc-ly-npv-title"></div>
                    <div class="sc-ly-npv-artist"></div>
                    <div class="sc-ly-npv-tabs"><span>Lyrics</span><span class="sc-ly-npv-rule"></span></div>
                </div>
                <div class="sc-ly-body"></div>
                <button type="button" class="sc-ly-fs-btn" title="Full screen lyrics">${strokeIcon('<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/>')}</button>
            `;
            panel.addEventListener('wheel', () => { lyrics.lastWheel = Date.now(); }, { passive: true });
            panel.querySelector('.sc-ly-fs-btn').addEventListener('click', () => openLyricsFull());
            document.body.appendChild(panel);
        }
        if (!PHONE && !document.getElementById('lc-pane-grip')) {
            document.body.dataset.lcSplit = '';
            const root = document.documentElement;
            const grip = document.createElement('div');
            grip.id = 'lc-pane-grip';
            grip.tabIndex = 0;
            grip.setAttribute('role', 'separator');
            grip.setAttribute('aria-controls', panel.id);
            grip.setAttribute('aria-label', 'Resize Now Playing');
            grip.setAttribute('aria-orientation', 'vertical');
            const width = () => Math.round(panel.getBoundingClientRect().width);
            const setWidth = n => root.style.setProperty('--lc-requested-pane', Math.max(240, Math.min(640,n)) + 'px');
            try { const saved = Number(localStorage.getItem('lc-pane-width')); if (saved > 0) setWidth(saved); } catch {}
            const save = () => { try { localStorage.setItem('lc-pane-width', String(width())); } catch {} };
            let origin, initial;
            grip.onpointerdown = e => {
                if (e.button !== 0) return;
                origin = e.clientX; initial = width(); grip.setPointerCapture(e.pointerId); e.preventDefault();
            };
            grip.onpointermove = e => { if (grip.hasPointerCapture(e.pointerId)) setWidth(initial + origin - e.clientX); };
            grip.onlostpointercapture = save;
            grip.onkeydown = e => {
                if (!['ArrowLeft','ArrowRight'].includes(e.key)) return;
                e.preventDefault(); setWidth(width() + (e.key === 'ArrowLeft' ? 16 : -16)); save();
            };
            new ResizeObserver(() => grip.setAttribute('aria-valuenow', String(width()))).observe(panel);
            document.body.append(grip);
        }
        return panel;
    };

    const updateLyricsPanelMeta = (np) => {
        const panel = lyricsPanel();
        const art = document.querySelector('.playControls__soundBadge .playbackSoundBadge__avatar span.sc-artwork');
        const m = art && window.getComputedStyle(art).backgroundImage.match(/url\(["']?(.+?)["']?\)/);
        const url = m ? m[1].replace(/-t\d+x\d+/, '-t500x500') : '';
        const image = panel.querySelector('.sc-ly-npv-art');
        if (image && image.src !== url) image.src = url;
        panel.querySelector('.sc-ly-npv-title').textContent = np ? (cleanTitle(np.title) || np.title) : 'Nothing playing';
        panel.querySelector('.sc-ly-npv-artist').textContent = np ? np.artist : '';
    };

    // Only the visible view needs timing and animation updates.
    const lyricsTargets = () => {
        const full = document.querySelector('#sc-ly-full.sc-open .sc-lyf-lyrics');
        if (full) return [{ box:full, plainOn:full }];
        const panel = lyricsPanel();
        return [{ box:panel.querySelector('.sc-ly-body'), plainOn:panel }];
    };

    /* ---------- Bridged Spices (optional, word-by-word timing) ----------
       Bridged Spices is the user's local Spicy Lyrics compatibility service. */
    const lyricKeys = (() => {
        try { const v = JSON.parse(localStorage.getItem('sc-lc-lyrics-keys') || '{}') || {}; return { bridged: String(v.bridged || v.spicy || '') }; }
        catch (e) { return { bridged: '' }; }
    })();
    const saveLyricKeys = () => { try { localStorage.setItem('sc-lc-lyrics-keys', JSON.stringify(lyricKeys)); } catch (e) {} };
    let lyricSourceStatus = ''; // last thing that happened with the Bridged Spices lookup, shown in settings

    const spicyToLyrics = (body) => {
        const who = body.UploadAttribution && body.UploadAttribution.Uploader ? ` • synced by ${body.UploadAttribution.Uploader.username}` : '';
        const provider = { spicy_lyrics: 'Spicy Lyrics', apple_music: 'Apple Music (via Spicy Lyrics)', spotify: 'Spotify (via Spicy Lyrics)' }[body.source] || 'Spicy Lyrics';
        const credit = `Lyrics from ${provider}${body.source === 'spicy_lyrics' ? who : ''}`;
        if (body.Type === 'Syllable') {
            const lines = (body.Content || []).filter(l => l.Lead && l.Lead.Syllables && l.Lead.Syllables.length).map((l) => {
                const toWords = (group, bg) => (group.Syllables || []).map(s => ({ t: s.StartTime, e: s.EndTime, text: s.Text, glue: !!s.IsPartOfWord, bg }));
                // lead vocal first, then each backing-vocal group (bg = which group; drawn smaller underneath)
                let words = toWords(l.Lead, 0);
                let start = l.Lead.StartTime;
                let end = l.Lead.EndTime;
                (l.Background || []).forEach((group, n) => {
                    const extra = toWords(group, n + 1);
                    if (!extra.length) return;
                    words = words.concat(extra);
                    start = Math.min(start, extra[0].t);
                    end = Math.max(end, extra[extra.length - 1].e);
                });
                // the line counts as "being sung" from its first syllable to its last, lead or backing
                return { t: start, end, seek: l.Lead.StartTime, right: !!l.OppositeAligned, words, text: words.filter(w => !w.bg).map(w => w.text + (w.glue ? '' : ' ')).join('').trim() };
            });
            return lines.length ? { synced: true, exactWords: true, lines, credit } : null;
        }
        if (body.Type === 'Line') {
            const lines = (body.Content || []).map(l => ({ t: l.StartTime, end: l.EndTime, right: !!l.OppositeAligned, text: l.Text || '' }));
            return lines.length ? { synced: true, lines, credit } : null;
        }
        if (body.Type === 'Static') {
            const lines = (body.Lines || []).map(l => ({ t: 0, text: l.Text || '' }));
            return lines.length ? { synced: false, lines, credit } : null;
        }
        return null;
    };

    // Spotify track ids we already know, per song: pasted by hand, or found automatically.
    // key "artist|title" -> { id, source: 'manual' | 'musicbrainz' | 'listenbrainz' | 'apple' }
    const spotifyIds = (() => {
        try { return JSON.parse(localStorage.getItem('sc-lc-track-ids') || '{}') || {}; }
        catch (e) { return {}; }
    })();
    const saveSpotifyIds = () => { try { localStorage.setItem('sc-lc-track-ids', JSON.stringify(spotifyIds)); } catch (e) {} };
    const spotifyLookups = new Map(); // songs already looked up this session: key -> { ids, source } | null

    // accepts https://open.spotify.com/track/<id>?..., spotify:track:<id>, or a bare 22-character id
    const parseSpotifyTrackId = (text) => {
        // an album, playlist or artist link is not a track
        if (/spotify/i.test(text || '') && !/track/i.test(text)) return null;
        const m = (text || '').trim().match(/(?:track[\/:])?([A-Za-z0-9]{22})(?:[?#\s]|$)/);
        return m ? m[1] : null;
    };

    // [title, artist] as the uploader wrote them, plus the other reading of uploads titled "Artist - Song"
    const songNamePairs = (np) => {
        const pairs = [[cleanSongTitle(np.title), cleanArtistName(np.artist)]];
        const dash = np.title.split(/\s+[-\u2013\u2014]\s+/);
        if (dash.length === 2) pairs.push([cleanSongTitle(dash[1]), cleanArtistName(dash[0])]);
        return pairs.filter(([title, artist]) => title && artist);
    };

    // MusicBrainz is an open music database. It asks for at most one request a second.
    const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    let mbNextAt = 0;
    const mbGet = async (url) => {
        for (let attempt = 0; ; attempt++) {
            const wait = mbNextAt - Date.now();
            if (wait > 0) await pause(wait);
            mbNextAt = Date.now() + 1100;
            const res = await fetch(url);
            if (res.ok) return res.json();
            // 503 is MusicBrainz saying "slow down": wait and ask again, twice at most
            if (res.status !== 503 || attempt >= 2) throw new Error(`MusicBrainz answered ${res.status}`);
            await pause(2000 * (attempt + 1));
        }
    };

    // recordings with this title and artist that are the same length as what is playing
    const findMusicBrainzRecordings = async (np) => {
        const quote = (text) => `"${text.replace(/["\\]/g, ' ')}"`;
        for (const [title, artist] of songNamePairs(np)) {
            const query = `recording:${quote(title)} AND artist:${quote(artist)}`;
            const found = await mbGet(`https://musicbrainz.org/ws/2/recording?fmt=json&limit=8&query=${encodeURIComponent(query)}`);
            // same recording = close in length (or MusicBrainz has no length for it)
            const ids = (found.recordings || [])
                .filter(r => !np.duration || !r.length || Math.abs(r.length / 1000 - np.duration) <= 4)
                .slice(0, 4).map(r => r.id);
            if (ids.length) return ids;
        }
        return [];
    };

    // a few MusicBrainz recordings carry a link to the same track on Spotify
    const spotifyLinksOnMusicBrainz = async (recordings) => {
        for (const id of recordings) {
            const detail = await mbGet(`https://musicbrainz.org/ws/2/recording/${id}?fmt=json&inc=url-rels`);
            for (const rel of detail.relations || []) {
                const m = rel.url && rel.url.resource && rel.url.resource.match(/open\.spotify\.com\/track\/([A-Za-z0-9]{22})/);
                if (m) return [m[1]];
            }
        }
        return [];
    };

    // ListenBrainz (MusicBrainz's sister project) keeps a table of which Spotify tracks are which songs.
    // kind 'mbid': rows of { recording_mbid }.  kind 'metadata': rows of { artist_name, release_name, track_name }.
    const lbSpotifyIds = async (kind, rows) => {
        if (!rows.length) return [];
        const res = await fetch(`https://labs.api.listenbrainz.org/spotify-id-from-${kind}/json`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(rows)
        });
        if (!res.ok) throw new Error(`ListenBrainz answered ${res.status}`);
        const data = await res.json();
        return (Array.isArray(data) ? data : []).flatMap(row => row.spotify_track_ids || []);
    };

    // Apple's public song search forgives spelling and stage names ("Les" by Donald Glover finds "L.E.S."
    // by Childish Gambino). Its hit supplies the official artist / album / track names to ask ListenBrainz with.
    const findOnAppleSearch = async (np) => {
        for (const [title, artist] of songNamePairs(np)) {
            const res = await fetch(`https://itunes.apple.com/search?entity=song&limit=8&term=${encodeURIComponent(`${artist} ${title}`)}`);
            if (!res.ok) throw new Error(`Apple search answered ${res.status}`);
            const want = plainKey(title);
            const hit = ((await res.json()).results || []).find((r) => {
                const got = plainKey(r.trackName);
                if (!got || !(got === want || (want.length > 3 && (got.includes(want) || want.includes(got))))) return false;
                // same recording = close in length; with no length to go on, the artist has to match instead
                if (np.duration && r.trackTimeMillis) return Math.abs(r.trackTimeMillis / 1000 - np.duration) <= 4;
                return plainKey(r.artistName).includes(plainKey(artist));
            });
            if (hit) return [
                { artist_name: hit.artistName, release_name: hit.collectionName || '', track_name: hit.trackName },
                { artist_name: hit.artistName, release_name: '', track_name: hit.trackName }
            ];
        }
        return [];
    };

    // Which Spotify track is this song? A link you pasted wins. Otherwise, in order: MusicBrainz recordings
    // looked up on ListenBrainz, ListenBrainz by name, Apple's search + ListenBrainz, and last (it is slow)
    // the Spotify links stored on MusicBrainz itself. Returns { ids, source }: one song can be on Spotify
    // under several ids, and Spicy Lyrics may only know one of them.
    const resolveSpotifyId = async (np) => {
        const key = `${np.artist}|${np.title}`;
        if (spotifyIds[key] && spotifyIds[key].id) return { ids: [spotifyIds[key].id], source: spotifyIds[key].source, saved: true };
        if (spotifyLookups.has(key)) return spotifyLookups.get(key);
        let recordings = [];
        const steps = [
            ['musicbrainz', async () => { recordings = await findMusicBrainzRecordings(np); return lbSpotifyIds('mbid', recordings.map(id => ({ recording_mbid: id }))); }],
            ['listenbrainz', () => lbSpotifyIds('metadata', songNamePairs(np).map(([title, artist]) => ({ artist_name: artist, release_name: '', track_name: title })))],
            ['apple', async () => lbSpotifyIds('metadata', await findOnAppleSearch(np))],
            ['musicbrainz', () => spotifyLinksOnMusicBrainz(recordings)]
        ];
        let lookupFailed = false; // a failed lookup is retried next time; only a clean "not there" is remembered
        for (const [source, step] of steps) {
            try {
                const ids = [...new Set(await step())].slice(0, 4);
                if (ids.length) { const match = { ids, source }; spotifyLookups.set(key, match); return match; }
            } catch (e) { lookupFailed = true; }
        }
        if (!lookupFailed) spotifyLookups.set(key, null);
        return null;
    };

    const bridgedLyricsRequest = (id, token) => new Promise((resolve, reject) => {
        const request = typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : (typeof GM !== 'undefined' && typeof GM.xmlHttpRequest === 'function' ? GM.xmlHttpRequest : null);
        if (!request) { reject(new Error('Tampermonkey request bridge is unavailable')); return; }
        request({
            method: 'GET',
            url: `http://127.0.0.1:8881/v1/lyrics/${id}`,
            headers: { Authorization: `Bearer ${token}` },
            timeout: 30000,
            onload: (r) => resolve({ status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => JSON.parse(r.responseText || '{}') }),
            onerror: () => reject(new Error('Bridged Spices could not be reached')),
            ontimeout: () => reject(new Error('Bridged Spices request timed out'))
        });
    });

    const fetchSpicyLyrics = async (np) => {
        if (!lyricKeys.bridged) { lyricSourceStatus = ''; return null; }
        try {
            const match = await resolveSpotifyId(np);
            if (!match) { lyricSourceStatus = 'Last song: no Spotify match found. Paste its Spotify link below to use Bridged Spices for it.'; return null; }
            const how = { manual: 'your link', musicbrainz: 'MusicBrainz', listenbrainz: 'ListenBrainz', apple: 'Apple search' }[match.source] || match.source;
            for (const id of match.ids) {
                const res = await bridgedLyricsRequest(id, lyricKeys.bridged);
                if (res.status === 404) continue;
                if (!res.ok) throw new Error(`Bridged Spices answered ${res.status}`);
                const data = await res.json();
                const lyricsData = data && data.Body ? spicyToLyrics(data.Body) : null;
                if (!lyricsData) continue;
                // remember the id that worked, so the lookup is not repeated next time
                if (!match.saved) { spotifyIds[`${np.artist}|${np.title}`] = { id, source: match.source }; saveSpotifyIds(); }
                lyricSourceStatus = lyricsData.synced
                    ? `Last song: loaded from Bridged Spices (matched via ${how}).`
                    : `Last song: Bridged Spices (matched via ${how}) only has untimed text for it, so timed lyrics from LRCLIB are shown instead when there are any.`;
                return lyricsData;
            }
            lyricSourceStatus = `Last song: matched via ${how}, but Bridged Spices has no lyrics for it.`;
            return null;
        } catch (e) {
            // Spicy Lyrics' error replies (a wrong or deleted key, too many requests) lack the header that lets
            // this page read them, so the browser only reports a failed request
            lyricSourceStatus = e instanceof TypeError
                ? 'Last song: Bridged Spices refused the request. Check that the local service is running and the key is correct.'
                : `Last song: ${String((e && e.message) || e)}.`;
            return null;
        }
    };

    // Lines without word timings (LRCLIB) get estimated ones: the line's time is shared out by word length
    const addEstimatedWords = (lines) => {
        lines.forEach((line, i) => {
            if (line.words || !line.text) return;
            const parts = line.text.split(/\s+/).filter(Boolean);
            const next = lines[i + 1];
            const span = Math.min(next ? Math.max(0.4, next.t - line.t) : 4, Math.max(1.2, parts.length * 0.55));
            const total = parts.reduce((sum, w) => sum + w.length + 1, 0);
            let at = line.t;
            line.words = parts.map((text) => {
                const len = span * (text.length + 1) / total;
                const word = { t: at, e: at + len, text, glue: false };
                at += len;
                return word;
            });
        });
        return lines;
    };

    let visibleLyricScroll = null;
    let lyricFitVersion = 1;
    const invalidateLyricFit = () => { lyricFitVersion++; };
    window.addEventListener('resize', invalidateLyricFit);
    document.fonts?.addEventListener('loadingdone', invalidateLyricFit);
    const titlePhraseHits = (words, title) => {
        const normalize = (text) => String(text || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
            .toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
        const phrase = String(title || '').replace(/[\u2010-\u2015-]/g, ' ').split(/\s+/).map(normalize).filter(Boolean);
        if (!phrase.length) return new Set();
        const groups = [];
        let indices = [];
        words.forEach((word, i) => {
            indices.push(i);
            if (!word.glue) {
                groups.push({ text: normalize(indices.map(n => words[n].text).join('')), indices });
                indices = [];
            }
        });
        if (indices.length) groups.push({ text: normalize(indices.map(n => words[n].text).join('')), indices });
        const hits = new Set();
        const matches = (part, actual) => actual === part ||
            (part.length > 1 && actual.startsWith(part) &&
                Array.from(actual.slice(part.length)).every(char => char === part.at(-1)));
        for (let i = 0; i <= groups.length - phrase.length; i++) {
            if (phrase.every((part, n) => matches(part, groups[i + n].text)))
                for (let n = 0; n < phrase.length; n++) groups[i + n].indices.forEach(index => hits.add(index));
        }
        return hits;
    };
    const fillLyrics = (target, content) => {
        const { box, plainOn } = target;
        visibleLyricScroll = null;
        if (typeof content === 'string') {
            plainOn.classList.remove('sc-ly-plain');
            box.innerHTML = '<div class="sc-ly-empty"></div>';
            box.firstChild.textContent = content;
            return;
        }
        plainOn.classList.toggle('sc-ly-plain', !content.synced);
        box.innerHTML = '<div class="sc-ly-scroll"></div>';
        const scroll = box.firstChild;
        visibleLyricScroll = scroll;
        scroll._lines = [];
        scroll.addEventListener('wheel', () => { lyrics.lastWheel = Date.now(); }, { passive: true });
        const np = nowPlaying();
        const songTitle = cleanSongTitle(np?.title || '', np?.artist || '');
        content.lines.forEach((line) => {
            const el = document.createElement('div');
            el.className = 'sc-ly-line' + (line.right ? ' sc-ly-right' : '');
            if (content.synced && line.words && line.words.length) {
                const titleHits = titlePhraseHits(line.words, songTitle);
                let titleLetterIndex = 0;
                // one span per word (or syllable) so each can light up as it is sung
                el._words = [];
                let holder = el;      // the lead line itself, or a backing-vocal block inside it
                let group = 0;
                let joined = null;    // wrapper keeping the syllables of one word on the same row
                line.words.forEach((word, n) => {
                    if ((word.bg || 0) !== group) {
                        group = word.bg || 0;
                        holder = document.createElement('div');
                        holder.className = 'sc-ly-bg';
                        el.appendChild(holder);
                        joined = null;
                    }
                    const span = document.createElement('span');
                    span.className = 'sc-w';
                    if (titleHits.has(n)) span.classList.add('sc-title-hit');
                    // one inline span per letter, so each lights up and lifts in turn
                    const letters = Array.from(word.text || '').map((ch) => {
                        const l = document.createElement('span');
                        l.className = 'sc-l';
                        if (titleHits.has(n)) l.style.setProperty('--title-delay', `${(-0.7 * titleLetterIndex++).toFixed(2)}s`);
                        l.textContent = ch;
                        span.appendChild(l);
                        return { el: l, shown: '' };
                    });
                    el._words.push({ span, letters });
                    const prev = line.words[n - 1];
                    const continues = prev && prev.glue && (prev.bg || 0) === group;
                    if (word.glue || continues) {
                        if (!continues) { joined = document.createElement('span'); joined.className = 'sc-word'; holder.appendChild(joined); }
                        joined.appendChild(span);
                    } else {
                        holder.appendChild(span);
                    }
                    if (!word.glue) holder.appendChild(document.createTextNode(' '));
                });
            } else {
                el.textContent = line.text || (content.synced ? '♪' : ' ');
            }
            if (content.synced) el.addEventListener('click', () => { lyrics.lastWheel = 0; seekTo(Math.max(0, (typeof line.seek === 'number' ? line.seek : line.t) + lyricsOffset()) + 0.05); });
            scroll.appendChild(el);
            scroll._lines.push(el);
        });
        const note = document.createElement('div');
        note.className = 'sc-ly-note';
        note.textContent = (content.credit || 'Lyrics from LRCLIB') + (content.synced ? (content.exactWords ? '' : ' • word timing estimated') : ' • not time-synced for this song');
        scroll.appendChild(note);
        scroll.scrollTop = 0;
    };

    // what is currently shown: a status message, or { synced, lines }
    let lyricsShown = 'Play something to see its lyrics';
    const showLyrics = (content) => {
        lyricsShown = content;
        lyrics.active = -1;
        lyricsTargets().forEach(target => fillLyrics(target, content));
    };

    /* ---------- Fullscreen lyrics ----------
       LYF_SCHEMA describes every option once: the settings panel is built from it, and applyLyfSettings()
       turns each value into a data-* attribute (switch / seg) or a CSS variable (range) on #sc-ly-full. */
    const VISIBILITY = [['always', 'Always'], ['hover', 'On hover'], ['off', 'Off']];
    // page: the Settings page the rows below it go on; group: the titled box they sit in; foot: the note under that box.
    // keys: extra words Settings search finds the row by. unit: shown after a slider's value.
    const LYF_SCHEMA = [
        // root: true = applies to the whole site (variable on <html>), not only the fullscreen view
        { page: 'look', group: 'Background', foot: 'The blurred cover art behind the whole site.' },
        { key: 'bgBrightness', type: 'range', label: 'Brightness', unit: '%', def: 40, min: 5, max: 100, cssVar: '--sc-bg-brightness', scale: 0.01, root: true, keys: 'dark light' },
        { key: 'bgBlur', type: 'range', label: 'Blur', unit: 'px', def: 80, min: 0, max: 140, cssVar: '--sc-bg-blur', scale: 1, root: true },
        // library, main page and lyrics panel together. Brightness = how see-through their dark tint is.
        { group: 'Glass panels', foot: 'The library, the page you are on and the lyrics panel.' },
        { key: 'panelBrightness', type: 'range', label: 'Brightness', unit: '%', def: 25, min: 0, max: 100, cssVar: '--sc-panel-alpha', map: v => (100 - v) / 100, root: true, keys: 'transparency see-through tint' },
        { key: 'panelBlur', type: 'range', label: 'Blur', unit: 'px', def: 30, min: 0, max: 60, cssVar: '--sc-panel-blur', scale: 1, root: true, keys: 'frosted' },
        { page: 'lyrics', group: 'Style', foot: 'In the lyrics panel and in full screen.' },
        { key: 'lyricGlow', type: 'range', label: 'Glow', unit: '%', def: 50, min: 0, max: 100, cssVar: '--sc-ly-glow', scale: 1, root: true },
        { key: 'lyricWeight', type: 'range', label: 'Weight', unit: '', def: 600, min: 400, max: 800, step: 100, cssVar: '--sc-ly-weight', scale: 1, root: true, keys: 'bold font thickness' },
        // which side lyric lines are set from (and grow from), in the panel and in fullscreen
        { key: 'lyricAlign', type: 'seg', label: 'Alignment', def: 'center', attr: 'lyAlign', root: true, options: [['left', 'Left'], ['center', 'Middle'], ['right', 'Right']] },
        // duets: the second singer's lines on the other side; off = every line follows the alignment
        { key: 'duetSides', type: 'switch', label: 'Second singer on the other side', def: true, attr: 'duetSides', root: true, keys: 'duet' },
        // the bounce of the words being sung (read every frame by animateLyricWords)
        { group: 'Bounce', foot: 'How the words being sung move.' },
        { key: 'lyricMotion', type: 'seg', label: 'Bounce', def: 'letter', options: [['letter', 'Each letter'], ['word', 'Each word']], keys: 'animation motion' },
        { key: 'letterBounce', type: 'range', label: 'Letter height', unit: '%', def: 100, min: 0, max: 200, keys: 'animation motion' },
        { key: 'letterLength', type: 'range', label: 'Letter length', unit: '%', def: 100, min: 40, max: 300, keys: 'animation motion duration' },
        { key: 'wordBounce', type: 'range', label: 'Word height', unit: '%', def: 100, min: 0, max: 200, keys: 'animation motion' },
        { key: 'wordLength', type: 'range', label: 'Word length', unit: '%', def: 100, min: 40, max: 300, keys: 'animation motion duration' },
        { page: 'full', group: 'Show' },
        { key: 'art', type: 'switch', label: 'Cover art', def: true, keys: 'artwork image' },
        { key: 'lyrics', type: 'switch', label: 'Lyrics', def: true },
        { key: 'showTitle', type: 'switch', label: 'Song title', def: true, attr: 'showTitle' },
        { key: 'showArtist', type: 'switch', label: 'Artist', def: true, attr: 'showArtist' },
        { group: 'Layout' },
        { key: 'layout', type: 'seg', label: 'Lyrics', def: 'right', options: [['left', 'Left'], ['right', 'Right'], ['below', 'Below']], keys: 'position side' },
        // which point of its half of the screen the cover + title block is pinned to ('' = follow the layout)
        { key: 'anchor', type: 'anchor', label: 'Cover position', def: 'mc', keys: 'anchor' },
        { key: 'textAlign', type: 'seg', label: 'Title and artist', def: 'left', attr: 'textAlign', options: [['left', 'Left'], ['center', 'Middle'], ['right', 'Right']], keys: 'alignment' },
        { key: 'centerNoLyrics', type: 'switch', label: 'Centre the cover when a song has no lyrics', def: true },
        { group: 'Size' },
        { key: 'artSize', type: 'range', label: 'Cover', unit: '%', def: 121, min: 40, max: 150, cssVar: '--lyf-art', scale: 0.01, keys: 'artwork' },
        { key: 'lyricSize', type: 'range', label: 'Lyrics', unit: '%', def: 125, min: 50, max: 180, cssVar: '--lyf-lyric', scale: 0.01, keys: 'text font' },
        { key: 'textSize', type: 'range', label: 'Title and artist', unit: '%', def: 146, min: 50, max: 250, cssVar: '--lyf-text', scale: 0.01, keys: 'text font' },
        { group: 'Background', foot: 'Behind full screen only. The site background is under Appearance.' },
        { key: 'brightness', type: 'range', label: 'Brightness', unit: '%', def: 45, min: 5, max: 100, cssVar: '--lyf-brightness', scale: 0.01 },
        { key: 'blurAmount', type: 'range', label: 'Blur', unit: 'px', def: 70, min: 0, max: 140, cssVar: '--lyf-blur', scale: 1 },
        { key: 'rotate', type: 'switch', label: 'Rotate while playing', def: false, keys: 'spin' },
        { key: 'rotateSpeed', type: 'range', label: 'Rotation speed', unit: '', def: 4, min: 1, max: 10, keys: 'spin' },
        { group: 'Controls' },
        { key: 'bar', type: 'seg', label: 'Player bar', def: 'hover', stack: true, options: VISIBILITY, keys: 'playback buttons' },
        { key: 'vol', type: 'seg', label: 'Volume', def: 'off', stack: true, options: VISIBILITY, keys: 'sound' },
        { key: 'volPos', type: 'seg', label: 'Volume position', def: 'screen-right', stack: true, keys: 'sound',
            options: [['screen-left', 'Screen left'], ['cover-left', 'Cover left'], ['cover-right', 'Cover right'], ['screen-right', 'Screen right']] }
    ];
    const LYF_OPTIONS = LYF_SCHEMA.filter(o => o.key);

    const lyfSettings = (() => {
        const settings = {};
        LYF_OPTIONS.forEach((o) => { settings[o.key] = o.def; });
        try {
            const saved = JSON.parse(localStorage.getItem('sc-lc-settings') || '{}');
            if (typeof saved.brightness === 'number' && saved.brightness <= 1) saved.brightness = Math.round(saved.brightness * 100); // older format
            if (saved.blur === false && saved.blurAmount === undefined) saved.blurAmount = 0; // blur used to be an on/off switch
            LYF_OPTIONS.forEach((o) => { if (typeof saved[o.key] === typeof o.def) settings[o.key] = saved[o.key]; });
        } catch (e) {}
        return settings;
    })();

    /* ---------- Lyrics timing offsets ----------
       Lyric timestamps are for the official release; a SoundCloud upload can start earlier or later.
       Offsets are in seconds: positive shows lyrics later, negative earlier. One applies to every song,
       and songs you add under Settings > Lyrics each keep their own. */
    const lyricTiming = (() => {
        const timing = { all: 0, songs: {} }; // songs: key -> { title, artist, art, offset }
        try {
            Object.assign(timing, JSON.parse(localStorage.getItem('sc-lc-lyrics-timing') || '{}'));
            // older format: one flat map of key -> seconds, with "*" for every song
            const old = JSON.parse(localStorage.getItem('sc-spotify-lyrics-offsets') || 'null');
            if (old && !localStorage.getItem('sc-lc-lyrics-timing')) {
                Object.keys(old).forEach((key) => {
                    if (key === '*') timing.all = Number(old[key]) || 0;
                    else { const [artist, title] = key.split('|'); timing.songs[key] = { title: title || key, artist: artist || '', art: '', offset: Number(old[key]) || 0 }; }
                });
            }
        } catch (e) {}
        if (!timing.songs || typeof timing.songs !== 'object') timing.songs = {};
        return timing;
    })();
    const saveLyricTiming = () => {
        try { localStorage.setItem('sc-lc-lyrics-timing', JSON.stringify(lyricTiming)); } catch (e) {}
        lyrics.active = -2; // re-evaluate the highlighted line straight away
    };

    const songOffsetKey = () => {
        const np = nowPlaying();
        return np && np.title ? `${np.artist}|${np.title}` : null;
    };

    const lyricsOffset = () => {
        const song = lyricTiming.songs[songOffsetKey()];
        return (Number(lyricTiming.all) || 0) + (song ? Number(song.offset) || 0 : 0);
    };

    // "- [ 0.0 ] +" : get / set read and write the number it edits
    const makeOffsetControl = (get, set) => {
        const wrap = document.createElement('div');
        wrap.className = 'sc-lyf-offset';
        wrap.innerHTML = `
            <button type="button" data-step="-0.1" title="Lyrics 0.1s earlier">${strokeIcon('<line x1="5" y1="12" x2="19" y2="12"/>')}</button>
            <input type="number" step="0.1" inputmode="decimal" title="Seconds. Positive = lyrics later" />
            <button type="button" data-step="0.1" title="Lyrics 0.1s later">${strokeIcon('<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>')}</button>
        `;
        const input = wrap.querySelector('input');
        const show = () => { if (document.activeElement !== input) input.value = (Number(get()) || 0).toFixed(1); };
        const store = (value) => { set(Math.round((Number(value) || 0) * 10) / 10); saveLyricTiming(); show(); };
        input.addEventListener('change', () => store(input.value));
        input.addEventListener('keydown', (e) => e.stopPropagation()); // keep SoundCloud's keyboard shortcuts out of it
        wrap.querySelectorAll('button').forEach(b => b.addEventListener('click', () => store((Number(get()) || 0) + Number(b.dataset.step))));
        show();
        return wrap;
    };

    // the list of songs that have their own timing (Settings > Lyrics)
    const renderTimingSongs = () => {
        const list = document.querySelector('#sc-settings .sc-timing-songs');
        if (!list) return;
        list.textContent = '';
        const current = songOffsetKey();
        Object.keys(lyricTiming.songs).forEach((key) => {
            const song = lyricTiming.songs[key];
            const card = document.createElement('div');
            card.className = 'sc-timing-song' + (key === current ? ' sc-current' : '');
            card.innerHTML = `
                <img alt="" />
                <div class="sc-timing-text"><div class="sc-timing-title"></div><div class="sc-timing-artist"></div></div>
            `;
            if (song.art) card.querySelector('img').src = song.art;
            card.querySelector('.sc-timing-title').textContent = cleanTitle(song.title) || song.title;
            card.querySelector('.sc-timing-artist').textContent = song.artist;
            card.appendChild(makeOffsetControl(() => song.offset, (v) => { song.offset = v; }));
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'sc-timing-remove';
            remove.title = 'Remove this song\'s timing';
            remove.innerHTML = strokeIcon('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>');
            remove.addEventListener('click', () => { delete lyricTiming.songs[key]; saveLyricTiming(); renderTimingSongs(); });
            card.appendChild(remove);
            list.appendChild(card);
        });
        if (!list.children.length) {
            const empty = document.createElement('div');
            empty.className = 'sc-lyf-hint';
            empty.textContent = 'No songs yet. Press + while a song is playing to give it its own timing.';
            list.appendChild(empty);
        }
    };

    const addCurrentSongTiming = () => {
        const np = nowPlaying();
        const key = songOffsetKey();
        if (!np || !key) { showToast('Play a song first, then press +', true); return; }
        if (!lyricTiming.songs[key]) {
            const artEl = document.querySelector('.playControls__soundBadge .playbackSoundBadge__avatar span.sc-artwork');
            const m = artEl && window.getComputedStyle(artEl).backgroundImage.match(/url\(["']?(.+?)["']?\)/);
            lyricTiming.songs[key] = { title: np.title, artist: np.artist, art: m ? m[1].replace(/-t\d+x\d+/, '-t120x120') : '', offset: 0 };
            saveLyricTiming();
        }
        renderTimingSongs();
    };

    const refreshOffsetRows = () => {
        const status = document.querySelector('#sc-settings .sc-lyric-status');
        if (status) status.textContent = lyricSourceStatus;
        const linkInput = document.querySelector('#sc-settings .sc-spotify-link');
        if (linkInput && document.activeElement !== linkInput) {
            const known = spotifyIds[songOffsetKey()];
            const shown = known && known.id ? `https://open.spotify.com/track/${known.id}` : '';
            if (linkInput.dataset.shown !== shown) { linkInput.dataset.shown = shown; linkInput.value = shown; }
        }
        // keep the "current song" highlight in step without rebuilding inputs someone may be typing in
        const current = songOffsetKey();
        const keys = Object.keys(lyricTiming.songs);
        document.querySelectorAll('#sc-settings .sc-timing-song').forEach((card, i) => card.classList.toggle('sc-current', keys[i] === current));
    };

    /* ---------- Fullscreen view ignores browser zoom ----------
       The overlay is scaled by 1/zoom so its sizes (and the background blur) look the same at any page zoom.
       devicePixelRatio = OS display scaling x browser zoom; the OS part is worked out once from the window. */
    let osScale = 0;
    const browserZoom = () => {
        if (PHONE) return 1; // a phone's screen scale and pinch zoom are not browser zoom
        const dpr = window.devicePixelRatio || 1;
        if (!osScale) {
            const steps = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
            const rough = window.outerWidth && window.innerWidth ? window.outerWidth / window.innerWidth : 1;
            const zoomNow = steps.reduce((a, b) => (Math.abs(b - rough) < Math.abs(a - rough) ? b : a));
            osScale = dpr / zoomNow;
        }
        return dpr / osScale;
    };

    const updateLyfZoom = () => {
        const full = document.getElementById('sc-ly-full');
        if (full) full.style.setProperty('--lyf-zoom', String(Math.round(browserZoom() * 1000) / 1000));
    };

    const noLyricsFound = () => typeof lyricsShown === 'string' && lyricsShown.startsWith('No lyrics');

    // the volume bar sits inside the cover (so it moves with it) or directly on the overlay (screen edges)
    const placeLyfVolume = (full) => {
        const vol = full.querySelector('.sc-lyf-vol');
        if (!vol) return;
        const artVisible = lyfSettings.art;
        let pos = lyfSettings.volPos;
        if (!artVisible && pos.startsWith('cover')) pos = pos.endsWith('left') ? 'screen-left' : 'screen-right';
        const home = pos.startsWith('cover') ? full.querySelector('.sc-lyf-cover') : full;
        if (vol.parentElement !== home) home.appendChild(vol);
        vol.dataset.pos = pos;
    };

    // Settings live in one panel (#sc-settings) opened from the top bar or from the fullscreen view.
    // Values are saved straight away; they are applied to the fullscreen view whenever it exists.
    const applyLyfSettings = () => {
        invalidateLyricFit();
        const full = document.getElementById('sc-ly-full');
        const panel = document.getElementById('sc-settings');
        LYF_OPTIONS.forEach((o) => {
            const value = lyfSettings[o.key];
            if (o.root) {
                if (o.type === 'range') document.documentElement.style.setProperty(o.cssVar, String(o.map ? o.map(value) : value * o.scale));
                else document.documentElement.dataset[o.attr || o.key] = value;
            } else if (full) {
                if (o.type === 'range') {
                    if (o.cssVar) full.style.setProperty(o.cssVar, String(value * o.scale));
                } else {
                    full.dataset[o.attr || o.key] = o.type === 'switch' ? (value ? 'on' : 'off') : value;
                }
            }
            const row = panel && panel.querySelector(`.sc-lyf-set[data-key="${o.key}"]`);
            if (!row) return;
            if (o.type === 'switch') row.querySelector('.sc-lyf-switch').classList.toggle('sc-on', !!value);
            else if (o.type === 'seg') row.querySelectorAll('.sc-lyf-seg button').forEach(b => b.classList.toggle('sc-on', b.dataset.value === value));
            else if (o.type === 'anchor') row.querySelectorAll('.sc-lyf-anchor button').forEach(b => b.classList.toggle('sc-on', b.dataset.value === value));
            else {
                row.querySelector('input').value = String(value);
                row.querySelector('.sc-set-value').textContent = `${value}${o.unit || ''}`;
            }
            row.classList.toggle('sc-changed', value !== o.def);
        });
        if (panel && panel._refresh) panel._refresh();
        document.body.dataset.lyfBar = lyfSettings.bar;
        if (full) {
            full.style.setProperty('--lyf-spin', `${Math.round(240 / lyfSettings.rotateSpeed)}s`); // 1 = 4 min per turn, 10 = 24 s
            full.dataset.nolyrics = lyfSettings.centerNoLyrics && lyfSettings.art && noLyricsFound() ? 'on' : 'off';
            placeLyfVolume(full);
        }
        try { localStorage.setItem('sc-lc-settings', JSON.stringify(lyfSettings)); } catch (e) {}
    };

    /* ---------- Settings > Listening: your own counts, from the log kept by tickListening ---------- */
    const listenTime = (secs) => {
        const h = Math.floor(secs / 3600), m = Math.round((secs % 3600) / 60);
        return h ? `${h} h ${m} min` : `${m} min`;
    };
    const downloadJson = (name, value) => {
        const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 1)], { type: 'application/json' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
    };
    const renderListening = async (box) => {
        await saveListening(false);
        const data = await readListens();
        const now = new Date();
        const periods = [
            ['month', 'This month', new Date(now.getFullYear(), now.getMonth(), 1).getTime()],
            ['year', 'This year', new Date(now.getFullYear(), 0, 1).getTime()],
            ['all', 'All time', 0]
        ];
        const period = periods.find(p => p[0] === box.dataset.period) || periods[1];
        const totals = {};
        let secs = 0, plays = 0, elsewhere = 0;
        data.log.forEach(([ts, path, s, counted, fromHistory]) => {
            if (ts < period[2] || !path) return;
            const t = totals[path] || (totals[path] = { plays: 0, secs: 0 });
            t.secs += s;
            secs += s;
            if (counted) { t.plays++; plays++; if (fromHistory) elsewhere++; }
        });
        box.textContent = '';

        const segRow = document.createElement('div');
        segRow.className = 'sc-lyf-set';
        segRow.innerHTML = '<span>Show</span><div class="sc-lyf-seg"></div>';
        periods.forEach(([value, text]) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = text;
            b.classList.toggle('sc-on', value === period[0]);
            b.addEventListener('click', () => { box.dataset.period = value; renderListening(box); });
            segRow.querySelector('.sc-lyf-seg').appendChild(b);
        });
        box.appendChild(segRow);

        const summary = document.createElement('div');
        summary.className = 'sc-listen-summary';
        summary.textContent = `${listenTime(secs)} listened · ${plays} play${plays === 1 ? '' : 's'} · ${Object.keys(totals).length} song${Object.keys(totals).length === 1 ? '' : 's'}`;
        box.appendChild(summary);
        if (elsewhere) {
            const split = document.createElement('div');
            split.className = 'sc-listen-split';
            split.textContent = `${plays - elsewhere} measured on this computer · ${elsewhere} from your SoundCloud history`;
            box.appendChild(split);
        }

        const top = Object.entries(totals).sort((a, b) => (b[1].plays - a[1].plays) || (b[1].secs - a[1].secs)).slice(0, 25);
        const head = document.createElement('h3');
        head.textContent = top.length ? 'Most played' : 'Nothing counted yet';
        box.appendChild(head);
        top.forEach(([path, t], i) => {
            const info = data.tracks[path] || {};
            const row = document.createElement('div');
            row.className = 'sc-listen-row';
            const num = document.createElement('span');
            num.className = 'sc-listen-num';
            num.textContent = String(i + 1);
            const name = document.createElement('div');
            name.className = 'sc-listen-name';
            const link = document.createElement('a');
            link.href = path;
            link.textContent = info.t || path.split('/').pop();
            const by = document.createElement('div');
            by.textContent = info.a || path.split('/')[1] || '';
            name.append(link, by);
            const count = document.createElement('span');
            count.className = 'sc-listen-count';
            count.textContent = `${t.plays} play${t.plays === 1 ? '' : 's'} · ${listenTime(t.secs)}`;
            row.append(num, name, count);
            box.appendChild(row);
        });

        const note = document.createElement('div');
        note.className = 'sc-lyf-hint';
        const day = (ms) => new Date(ms || Date.now()).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
        note.textContent = `Measured on this computer since ${day(data.since)}. A play counts after 30 seconds (half of songs under a minute). ` +
            (oauthToken() ? `Plays on your phone, other devices and before then come from your SoundCloud history${data.histFrom ? ` (back to ${day(data.histFrom)})` : ''}: their time is estimated, and a song repeated while SoundCloud wasn't open here counts once. ` : '') +
            'Kept only on this computer: nothing is sent anywhere.';
        box.appendChild(note);

        const buttons = document.createElement('div');
        buttons.className = 'sc-link-row sc-listen-buttons';
        const exportButton = document.createElement('button');
        exportButton.type = 'button';
        exportButton.textContent = 'Export (JSON)';
        exportButton.addEventListener('click', async () => {
            await loadStores();
            downloadJson(`liquidcloud-data-${new Date().toISOString().slice(0, 10)}.json`, { exported: new Date().toISOString(), listening: await readListens(), playlists: playlistStore, tracks: trackInfo });
        });
        const clearButton = document.createElement('button');
        clearButton.type = 'button';
        clearButton.textContent = 'Clear listening data';
        clearButton.addEventListener('click', async () => {
            if (!window.confirm('Delete everything LiquidCloud has counted about your listening? This cannot be undone (Export first to keep a copy).')) return;
            listen.pending = { tracks: {}, log: [], hist: [] };
            listen.heard = 0;
            listen.counted = false;
            listen.histSeen = Date.now();
            await lcStore.set('listens', emptyListens(listen.histSeen));
            renderListening(box);
        });
        buttons.append(exportButton, clearButton);
        box.appendChild(buttons);
    };

    /* ---------- Settings: a list of pages, like iOS Settings ----------
       The first page is a search field and one row per page, each with a short summary of what it is set to.
       A row slides its page in from the right; Back (or Esc) slides it out again. Each page remembers where it
       was scrolled to, and the panel reopens on the page last looked at. Every change applies straight away. */
    const SETTINGS_PAGES = [
        { id: 'look', title: 'Appearance', color: '#5e5ce6', keys: 'theme glass blur background colours',
            icon: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor"/>',
            sum: () => `Background ${lyfSettings.bgBrightness}% · Panels ${lyfSettings.panelBrightness}%` },
        { id: 'lyrics', title: 'Lyrics', color: 'var(--sc-accent)', keys: 'style bounce timing offset sync',
            icon: '<path d="M4 6h16M4 12h11M4 18h14"/>',
            sum: () => `Bounce ${lyfSettings.lyricMotion === 'word' ? 'each word' : 'each letter'} · Timing ${offsetText(lyricTiming.all)}` },
        { id: 'full', title: 'Full screen', color: '#30a2c7', keys: 'fullscreen cover layout controls',
            icon: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
            sum: () => {
                const shown = [lyfSettings.art && 'Cover', lyfSettings.lyrics && 'lyrics'].filter(Boolean).join(' and ');
                return shown + (lyfSettings.art && lyfSettings.lyrics ? ` · Lyrics ${lyfSettings.layout === 'below' ? 'below' : 'on the ' + lyfSettings.layout}` : '');
            } },
        { id: 'listening', title: 'Listening', color: '#30b158', keys: 'stats plays history wrapped export',
            icon: '<path d="M6 20V11M12 20V4M18 20v-6"/>',
            sum: () => 'Your plays and time listened' },
        { id: 'advanced', title: 'Advanced', color: '#7c7c84', gap: true, keys: 'bridged spices lyrics key ttml developer',
            icon: '<line x1="4" y1="7" x2="13" y2="7"/><line x1="19" y1="7" x2="20" y2="7"/><circle cx="16" cy="7" r="2.5"/><line x1="4" y1="17" x2="6" y2="17"/><line x1="12" y1="17" x2="20" y2="17"/><circle cx="9" cy="17" r="2.5"/>',
            sum: () => `Bridged Spices${lyricKeys.bridged ? ' key added' : ''} · Your TTML` }
    ];
    const offsetText = (v) => { const n = Number(v) || 0; return `${n > 0 ? '+' : ''}${n.toFixed(1)} s`; };
    const CHEVRON = '<polyline points="9 6 15 12 9 18"/>';
    const NAV_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';
    const NAV_MS = 380;

    const buildLyfSettings = (panel) => {
        panel.innerHTML = `
            <div class="sc-nav-head">
                <button type="button" class="sc-nav-back">${strokeIcon('<polyline points="15 6 9 12 15 18"/>')}<span>Settings</span></button>
                <div class="sc-nav-title">Settings</div>
                <button type="button" class="sc-nav-close" title="Close (Esc)">${strokeIcon('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>')}</button>
            </div>
            <div class="sc-nav-view"></div>`;
        const head = panel.querySelector('.sc-nav-head');
        const view = panel.querySelector('.sc-nav-view');
        const pages = {};
        const onEnter = {};
        const makePage = (id, title) => {
            const el = document.createElement('div');
            el.className = 'sc-nav-page';
            el.dataset.page = id;
            el.dataset.title = title;
            view.appendChild(el);
            pages[id] = el;
            return el;
        };
        // a titled box of rows on a page; returns the box rows go in
        const makeGroup = (page, title, foot) => {
            const group = document.createElement('section');
            group.className = 'sc-group';
            if (title) { const h = document.createElement('h3'); h.textContent = title; group.appendChild(h); }
            const box = document.createElement('div');
            box.className = 'sc-group-box';
            group.appendChild(box);
            if (foot) { const f = document.createElement('div'); f.className = 'sc-group-foot'; f.textContent = foot; group.appendChild(f); }
            page.appendChild(group);
            box.dataset.group = title || '';
            return box;
        };
        const searchable = (row, name, page, group, keys) => {
            row.dataset.name = name;
            row.dataset.crumb = [pages[page].dataset.title, group].filter(Boolean).join(' › ');
            row.dataset.find = `${name} ${row.dataset.crumb} ${keys || ''}`.toLowerCase();
        };

        /* the first page */
        const root = makePage('root', 'Settings');
        root.innerHTML = `
            <input type="search" class="sc-set-search" placeholder="Search settings" autocomplete="off" spellcheck="false" />
            <div class="sc-search-results"></div>
            <div class="sc-root-groups"></div>`;
        const search = root.querySelector('.sc-set-search');
        const results = root.querySelector('.sc-search-results');
        const rootGroups = root.querySelector('.sc-root-groups');
        let rootBox = null;
        const navRow = (title, sum, icon, color) => {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'sc-nav-row';
            row.innerHTML = `<span class="sc-nav-icon">${strokeIcon(icon)}</span><span class="sc-nav-text"><span class="sc-nav-label"></span><span class="sc-nav-sum"></span></span>${strokeIcon(CHEVRON, 'sc-nav-chev')}`;
            row.querySelector('.sc-nav-icon').style.background = color;
            row.querySelector('.sc-nav-label').textContent = title;
            row.querySelector('.sc-nav-sum').textContent = sum;
            return row;
        };
        SETTINGS_PAGES.forEach((p) => {
            makePage(p.id, p.title);
            if (!rootBox || p.gap) {
                const group = document.createElement('section');
                group.className = 'sc-group';
                rootBox = document.createElement('div');
                rootBox.className = 'sc-group-box';
                group.appendChild(rootBox);
                rootGroups.appendChild(group);
            }
            const row = navRow(p.title, '', p.icon, p.color);
            row.dataset.go = p.id;
            row.addEventListener('click', () => go(p.id));
            rootBox.appendChild(row);
        });
        // reset sits with Advanced, away from the everyday pages
        const reset = navRow('Reset appearance and layout…', 'Timing, keys and listening stats are kept', '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><polyline points="3 3 3 8 8 8"/>', '#e5483f');
        reset.classList.add('sc-danger');
        reset.querySelector('.sc-nav-chev').remove();
        reset.addEventListener('click', () => {
            if (!window.confirm('Put every Appearance, Lyrics style and Full screen setting back to its default?\n\nLyrics timing, your Spicy Lyrics key, TTML files and listening stats are kept.')) return;
            LYF_OPTIONS.forEach((o) => { lyfSettings[o.key] = o.def; });
            applyLyfSettings();
        });
        rootBox.appendChild(reset);

        /* the pages made from LYF_SCHEMA */
        let page = null, groupName = '', box = null;
        const schemaGroups = {};
        LYF_SCHEMA.forEach((o) => {
            if (o.group) {
                if (o.page) page = o.page;
                groupName = o.group;
                box = makeGroup(pages[page], o.group, o.foot);
                schemaGroups[`${page}/${o.group}`] = box;
                return;
            }
            const row = document.createElement('div');
            row.className = 'sc-lyf-set' + (o.stack ? ' sc-stack' : '') + (o.type === 'range' ? ' sc-range' : '');
            row.dataset.key = o.key;
            const label = document.createElement('span');
            label.className = 'sc-set-label';
            label.innerHTML = '<span></span><button type="button" class="sc-set-dot" title="Changed. Click to go back to the default"></button>';
            label.firstChild.textContent = o.label;
            label.querySelector('.sc-set-dot').addEventListener('click', () => { lyfSettings[o.key] = o.def; applyLyfSettings(); });
            row.appendChild(label);
            searchable(row, o.label, page, groupName, o.keys);
            if (o.type === 'switch') {
                const sw = document.createElement('button');
                sw.type = 'button';
                sw.className = 'sc-lyf-switch';
                const flip = () => {
                    lyfSettings[o.key] = !lyfSettings[o.key];
                    // never hide both the cover and the lyrics
                    if (!lyfSettings.art && !lyfSettings.lyrics) lyfSettings[o.key === 'art' ? 'lyrics' : 'art'] = true;
                    applyLyfSettings();
                };
                sw.addEventListener('click', (e) => { e.stopPropagation(); flip(); });
                // the whole row is the switch, as on iOS
                row.classList.add('sc-tap');
                row.addEventListener('click', (e) => { if (!e.target.closest('.sc-set-dot')) flip(); });
                row.appendChild(sw);
            } else if (o.type === 'seg') {
                const seg = document.createElement('div');
                seg.className = 'sc-lyf-seg';
                o.options.forEach(([value, text]) => {
                    const b = document.createElement('button');
                    b.type = 'button';
                    b.dataset.value = value;
                    b.textContent = text;
                    b.addEventListener('click', () => { lyfSettings[o.key] = value; applyLyfSettings(); });
                    seg.appendChild(b);
                });
                row.appendChild(seg);
            } else if (o.type === 'anchor') {
                // 3x3 grid, like the anchor picker in Motion Tools; click the chosen cell again to clear it
                const grid = document.createElement('div');
                grid.className = 'sc-lyf-anchor';
                ['tl', 'tc', 'tr', 'ml', 'mc', 'mr', 'bl', 'bc', 'br'].forEach((value) => {
                    const b = document.createElement('button');
                    b.type = 'button';
                    b.dataset.value = value;
                    b.title = { t: 'Top', m: 'Middle', b: 'Bottom' }[value[0]] + ' ' + { l: 'left', c: 'centre', r: 'right' }[value[1]];
                    b.addEventListener('click', () => { lyfSettings[o.key] = lyfSettings[o.key] === value ? '' : value; applyLyfSettings(); });
                    grid.appendChild(b);
                });
                row.appendChild(grid);
            } else {
                const value = document.createElement('span');
                value.className = 'sc-set-value';
                row.appendChild(value);
                const input = document.createElement('input');
                input.type = 'range';
                input.min = String(o.min);
                input.max = String(o.max);
                input.step = String(o.step || 1);
                input.addEventListener('input', () => { lyfSettings[o.key] = Number(input.value); applyLyfSettings(); });
                // see the real page while dragging a background or glass slider
                if (o.root && /Brightness|Blur/.test(o.key)) {
                    const peek = (on) => panel.classList.toggle('sc-peek', on);
                    input.addEventListener('pointerdown', () => peek(true));
                    ['pointerup', 'pointercancel', 'blur'].forEach(t => input.addEventListener(t, () => peek(false)));
                }
                row.appendChild(input);
            }
            box.appendChild(row);
        });

        /* Lyrics > Timing (first: it is what you change most, song by song) */
        const lyricPage = pages.lyrics;
        const timingBox = makeGroup(lyricPage, 'Timing', 'Seconds. Plus shows lyrics later, minus earlier. Songs you add keep their own timing on top of this.');
        lyricPage.insertBefore(timingBox.parentElement, lyricPage.firstChild);
        const allRow = document.createElement('div');
        allRow.className = 'sc-lyf-set';
        allRow.innerHTML = '<span class="sc-set-label">Every song</span>';
        allRow.appendChild(makeOffsetControl(() => lyricTiming.all, (v) => { lyricTiming.all = v; }));
        searchable(allRow, 'Timing for every song', 'lyrics', 'Timing', 'offset delay sync early late');
        timingBox.appendChild(allRow);
        const songsHead = document.createElement('div');
        songsHead.className = 'sc-lyf-set';
        songsHead.innerHTML = `<span class="sc-set-label">Songs with their own timing</span><button type="button" class="sc-timing-add" title="Add the song that is playing">${strokeIcon('<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>')}</button>`;
        songsHead.querySelector('button').addEventListener('click', addCurrentSongTiming);
        searchable(songsHead, 'Songs with their own timing', 'lyrics', 'Timing', 'offset delay sync per song');
        timingBox.appendChild(songsHead);
        const songList = document.createElement('div');
        songList.className = 'sc-timing-songs';
        timingBox.appendChild(songList);

        /* Advanced > Bridged Spices */
        const advanced = pages.advanced;
        const spicyBox = makeGroup(advanced, 'Bridged Spices (word by word)');
        const keyRow = document.createElement('div');
        keyRow.className = 'sc-lyf-set sc-stack';
        keyRow.innerHTML = '<span class="sc-set-label">Key</span><input type="password" class="sc-key-input" autocomplete="off" spellcheck="false" placeholder="Local Bridged Spices access token" />';
        const keyInput = keyRow.querySelector('input');
        keyInput.value = lyricKeys.bridged;
        keyInput.addEventListener('keydown', (e) => e.stopPropagation());
        keyInput.addEventListener('change', () => {
            lyricKeys.bridged = keyInput.value.trim();
            saveLyricKeys();
            lyricsCache.clear(); // look songs up again with the new key
            lyrics.key = null;
        });
        searchable(keyRow, 'Bridged Spices key', 'advanced', 'Bridged Spices', 'local token word by word');
        spicyBox.appendChild(keyRow);
        const linkRow = document.createElement('div');
        linkRow.className = 'sc-lyf-set sc-stack';
        linkRow.innerHTML = '<span class="sc-set-label">Spotify link for the song that is playing</span><div class="sc-link-row"><input type="text" class="sc-key-input sc-spotify-link" placeholder="https://open.spotify.com/track/…" autocomplete="off" spellcheck="false" /><button type="button" class="sc-link-search" title="Look this song up on Spotify">Search</button><button type="button" class="sc-link-save">Save</button><button type="button" class="sc-link-clear">Clear</button></div>';
        const linkInput = linkRow.querySelector('input');
        linkInput.addEventListener('keydown', (e) => e.stopPropagation());
        const refetch = () => { lyricsCache.clear(); spotifyLookups.clear(); lyrics.key = null; };
        linkRow.querySelector('.sc-link-search').addEventListener('click', () => {
            const np = nowPlaying();
            if (!np || !np.title) { showToast('Play the song first, then search for it', true); return; }
            const [title, artist] = songNamePairs(np)[0] || [cleanSongTitle(np.title) || np.title, ''];
            window.open(`https://open.spotify.com/search/${encodeURIComponent(`${title} ${artist}`.trim())}`, '_blank', 'noopener');
        });
        linkRow.querySelector('.sc-link-save').addEventListener('click', () => {
            const key = songOffsetKey();
            const id = parseSpotifyTrackId(linkInput.value);
            if (!key) { showToast('Play the song first, then paste its link', true); return; }
            if (!id) { showToast('That does not look like a Spotify track link', true); return; }
            spotifyIds[key] = { id, source: 'manual' };
            saveSpotifyIds();
            refetch();
            showToast('Linked. Looking for Bridged Spices…');
        });
        linkRow.querySelector('.sc-link-clear').addEventListener('click', () => {
            const key = songOffsetKey();
            if (key && spotifyIds[key]) { delete spotifyIds[key]; saveSpotifyIds(); }
            linkInput.value = '';
            refetch();
        });
        searchable(linkRow, 'Spotify link for the song that is playing', 'advanced', 'Bridged Spices', 'match track');
        spicyBox.appendChild(linkRow);
        const status = document.createElement('div');
        status.className = 'sc-group-foot sc-lyric-status';
        spicyBox.parentElement.appendChild(status);

        /* Advanced > Your TTML (see parseTtml) */
        const ttmlBox = makeGroup(advanced, 'Your TTML', 'Check a TTML file against the song before submitting it to Spicy Lyrics: play the song, then load the file. Temporary lasts until the song changes; Keep uses it every time this song plays.');
        const ttmlRow = document.createElement('div');
        ttmlRow.className = 'sc-lyf-set';
        ttmlRow.innerHTML = '<div class="sc-lyf-seg sc-ttml-mode"><button type="button" data-mode="temp" class="sc-on">Temporary</button><button type="button" data-mode="keep">Keep</button></div><button type="button" class="sc-link-save sc-ttml-load">Load TTML…</button><input type="file" accept=".ttml,.xml,application/ttml+xml" hidden />';
        let ttmlMode = 'temp';
        ttmlRow.querySelectorAll('.sc-ttml-mode button').forEach(b => b.addEventListener('click', () => {
            ttmlMode = b.dataset.mode;
            ttmlRow.querySelectorAll('.sc-ttml-mode button').forEach(x => x.classList.toggle('sc-on', x === b));
        }));
        const ttmlInput = ttmlRow.querySelector('input');
        ttmlRow.querySelector('.sc-ttml-load').addEventListener('click', () => {
            const np = nowPlaying();
            if (!np || !np.title) { showToast('Play the song first, then load its TTML', true); return; }
            ttmlInput.value = '';
            ttmlInput.click();
        });
        searchable(ttmlRow, 'Load a TTML file', 'advanced', 'Your TTML', 'lyrics file test check');
        ttmlBox.appendChild(ttmlRow);
        const ttmlStatus = document.createElement('div');
        ttmlStatus.className = 'sc-lyf-hint sc-ttml-status';
        ttmlBox.appendChild(ttmlStatus);
        const ttmlKept = document.createElement('div');
        ttmlKept.className = 'sc-ttml-kept';
        ttmlBox.appendChild(ttmlKept);

        const renderTtmlKept = () => {
            ttmlKept.textContent = '';
            Object.entries(ttmlLibrary).forEach(([key, entry]) => {
                const row = document.createElement('div');
                row.className = 'sc-lyf-set';
                const label = document.createElement('span');
                label.className = 'sc-set-label';
                const [artist, title] = key.split('|');
                label.textContent = `${title} — ${artist} (${entry.name})`;
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'sc-link-clear';
                remove.textContent = 'Remove';
                remove.addEventListener('click', () => {
                    delete ttmlLibrary[key];
                    saveTtmlLibrary();
                    lyrics.key = null; // the song's normal lyrics come back
                    renderTtmlKept();
                });
                row.append(label, remove);
                ttmlKept.appendChild(row);
            });
        };
        renderTtmlKept();

        ttmlInput.addEventListener('change', async () => {
            const file = ttmlInput.files && ttmlInput.files[0];
            const np = nowPlaying();
            if (!file || !np || !np.title) return;
            const text = await file.text();
            const result = parseTtml(text, file.name);
            const lines = result.data ? result.data.lines.length : 0;
            ttmlStatus.textContent = result.fatal
                ? `Not loaded: ${result.problems.join(' ')}`
                : `${file.name}: ${lines} lines, ${result.data.exactWords ? 'word' : result.data.synced ? 'line' : 'no'} timing` +
                  (result.problems.length ? `. Check: ${result.problems.slice(0, 6).join(' ')}${result.problems.length > 6 ? ` (+${result.problems.length - 6} more)` : ''}` : '. No problems found.');
            if (result.fatal) return;
            const key = ttmlSongKey(np);
            if (ttmlMode === 'keep') {
                ttmlLibrary[key] = { name: file.name, text, at: Date.now() };
                if (!saveTtmlLibrary()) return;
                ttmlTemporary = null;
                renderTtmlKept();
            } else {
                ttmlTemporary = { key, name: file.name, text };
            }
            lyrics.key = null; // show it straight away
            showToast(`Showing ${file.name} for this song${ttmlMode === 'keep' ? ' (kept)' : ''}`);
        });
        renderTimingSongs();

        /* Listening: what LiquidCloud has counted (see tickListening), kept on this computer */
        const listenBox = document.createElement('div');
        listenBox.className = 'sc-listen';
        pages.listening.appendChild(listenBox);
        onEnter.listening = () => renderListening(listenBox);

        /* search: every row above, and the pages themselves */
        SETTINGS_PAGES.forEach((p) => {
            const row = rootGroups.querySelector(`[data-go="${p.id}"]`);
            row.dataset.find = `${p.title} ${p.keys}`.toLowerCase();
        });
        const runSearch = () => {
            const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
            results.textContent = '';
            root.classList.toggle('sc-searching', words.length > 0);
            if (!words.length) return;
            const hits = [];
            SETTINGS_PAGES.forEach((p) => {
                const row = rootGroups.querySelector(`[data-go="${p.id}"]`);
                if (words.every(w => row.dataset.find.includes(w))) hits.push({ name: p.title, crumb: 'Page', page: p.id, row: null });
            });
            view.querySelectorAll('.sc-nav-page:not([data-page="root"]) [data-find]').forEach((row) => {
                if (words.every(w => row.dataset.find.includes(w))) hits.push({ name: row.dataset.name, crumb: row.dataset.crumb, page: row.closest('.sc-nav-page').dataset.page, row });
            });
            const box = document.createElement('div');
            box.className = 'sc-group-box';
            hits.slice(0, 14).forEach((hit) => {
                const p = SETTINGS_PAGES.find(x => x.id === hit.page);
                const row = navRow(hit.name, hit.crumb, p.icon, p.color);
                row.addEventListener('click', () => go(hit.page, hit.row));
                box.appendChild(row);
            });
            if (!hits.length) {
                const none = document.createElement('div');
                none.className = 'sc-search-none';
                none.textContent = `Nothing matches “${search.value.trim()}”. Try a word like blur, timing, cover or volume.`;
                results.appendChild(none);
                return;
            }
            results.appendChild(box);
        };
        search.addEventListener('input', runSearch);
        search.addEventListener('keydown', (e) => {
            e.stopPropagation(); // keep SoundCloud's keyboard shortcuts out of it
            if (e.key === 'Enter') { const first = results.querySelector('.sc-nav-row'); if (first) first.click(); }
            if (e.key === 'Escape' && search.value) { e.preventDefault(); search.value = ''; runSearch(); }
        });

        /* moving between pages */
        const scrolls = {};
        let settle = null; // finishes the slide that is running, if any
        const show = (id, dir) => {
            if (settle) settle();
            const from = view.querySelector('.sc-nav-page.sc-on');
            const to = pages[id] || pages.root;
            if (from === to) return;
            if (from) scrolls[from.dataset.page] = panel.scrollTop;
            const oldHeight = view.offsetHeight;
            to.classList.add('sc-on');
            if (onEnter[to.dataset.page]) onEnter[to.dataset.page]();
            if (to === root) refreshSummaries();
            panel.dataset.depth = to === root ? '0' : '1';
            head.querySelector('.sc-nav-title').textContent = to.dataset.title;
            try { localStorage.setItem('sc-lc-settings-page', to.dataset.page); } catch (e) {}
            const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            if (!from || !dir || reduce || !panel.classList.contains('sc-open') || !to.animate) {
                if (from) from.classList.remove('sc-on');
                panel.scrollTop = dir < 0 ? (scrolls[to.dataset.page] || 0) : 0;
                return;
            }
            // the old page leaves the flow but stays where it was on screen while it slides away
            from.classList.add('sc-leaving');
            panel.scrollTop = dir < 0 ? (scrolls[to.dataset.page] || 0) : 0;
            from.style.top = `${panel.scrollTop - (scrolls[from.dataset.page] || 0)}px`;
            const timing = { duration: NAV_MS, easing: NAV_EASE };
            const under = [{ transform: 'translateX(0)', opacity: 1 }, { transform: 'translateX(-30%)', opacity: 0.3 }];
            const over = [{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }];
            const anims = dir > 0
                ? [to.animate(over, timing), from.animate(under, timing)]
                : [to.animate(under.slice().reverse(), timing), from.animate(over.slice().reverse(), timing)];
            from.classList.toggle('sc-above', dir < 0);
            const newHeight = view.offsetHeight;
            if (newHeight !== oldHeight) anims.push(view.animate([{ height: `${oldHeight}px` }, { height: `${newHeight}px` }], timing));
            const done = () => {
                if (settle !== done) return;
                settle = null;
                anims.forEach(a => a.cancel());
                from.classList.remove('sc-on', 'sc-leaving', 'sc-above');
                from.style.top = '';
            };
            settle = done;
            anims[0].onfinish = done;
            setTimeout(done, NAV_MS + 150); // a hidden tab can pause animations
        };
        const go = (id, row) => {
            show(id, 1);
            if (!row) return;
            setTimeout(() => {
                row.scrollIntoView({ block: 'center', behavior: 'smooth' });
                row.classList.remove('sc-flash');
                void row.offsetWidth;
                row.classList.add('sc-flash');
            }, NAV_MS);
        };
        const back = () => show('root', -1);
        head.querySelector('.sc-nav-back').addEventListener('click', back);
        head.querySelector('.sc-nav-close').addEventListener('click', () => toggleSettings(false));
        panel.addEventListener('scroll', () => head.classList.toggle('sc-scrolled', panel.scrollTop > 2), { passive: true });
        // Esc: back one page, or close from the first page (before the fullscreen view sees it)
        window.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || !panel.classList.contains('sc-open')) return;
            if (e.target === search && search.value) return;
            e.preventDefault();
            e.stopPropagation();
            if (panel.dataset.depth === '1') back(); else toggleSettings(false);
        }, true);

        const refreshSummaries = () => {
            SETTINGS_PAGES.forEach((p) => {
                const row = rootGroups.querySelector(`[data-go="${p.id}"] .sc-nav-sum`);
                if (row) row.textContent = p.sum();
            });
        };
        panel._refresh = refreshSummaries;

        let last = 'root';
        try { last = localStorage.getItem('sc-lc-settings-page') || 'root'; } catch (e) {}
        show(pages[last] ? last : 'root', 0);
        refreshSummaries();
    };

    const APPEARANCE_CHOICES = [
        ['Mode', 'mode', [['default','Default'],['system','System'],['dark','Dark'],['light','Light']]],
        ['Glass', 'glass', [['frosted','Frosted'],['liquid','Liquid'],['clear','Clear']]],
        ['Background', 'background', [['blur','Blur'],['fluid','Fluid'],['animated','Animated']]],
        ['Controls', 'controls', [['left','Left'],['centre','Centre']]],
        ['Player', 'player', [['pill','Pill'],['wide','Wide']]]
    ];
    const appearanceDefaults = { mode:'default', glass:'frosted', background:'fluid', controls:'left', player:'pill' };
    const appearancePrefs = { ...appearanceDefaults };
    try {
        const saved = JSON.parse(localStorage.getItem('sc-lc-appearance') || '{}');
        for (const [, key, choices] of APPEARANCE_CHOICES) {
            if (choices.some(([value]) => value === saved[key])) appearancePrefs[key] = saved[key];
        }
    } catch (e) {}
    const systemTheme = matchMedia('(prefers-color-scheme: light)');
    const applyAppearance = () => {
        const theme = appearancePrefs.mode === 'system' ? (systemTheme.matches ? 'light' : 'dark')
            : appearancePrefs.mode === 'light' ? 'light' : 'dark';
        Object.assign(document.documentElement.dataset, {
            lcTheme: theme, lcGlass: appearancePrefs.glass,
            lcControls: appearancePrefs.controls, lcPlayer: appearancePrefs.player
        });
        setBackdropMode(appearancePrefs.background);
        const modal = document.getElementById('lc-appearance-modal');
        if (modal) {
            const preview = modal.querySelector('.lc-appearance-preview');
            Object.assign(preview.dataset, { theme, glass:appearancePrefs.glass,
                background:appearancePrefs.background, controls:appearancePrefs.controls, player:appearancePrefs.player });
            modal.querySelectorAll('.lc-appearance-segments button').forEach((button) => {
                button.setAttribute('aria-checked', String(appearancePrefs[button.dataset.key] === button.dataset.value));
            });
        }
        try { localStorage.setItem('sc-lc-appearance', JSON.stringify(appearancePrefs)); } catch (e) {}
    };
    systemTheme.addEventListener('change', () => { if (appearancePrefs.mode === 'system') applyAppearance(); });
    applyAppearance();
    const toggleAppearanceMenu = (force) => {
        let modal = document.getElementById('lc-appearance-modal');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'lc-appearance-modal';
            modal.innerHTML = `<div id="lc-appearance-dialog" role="dialog" aria-modal="true" aria-label="LiquidCloud appearance">
                <div class="lc-appearance-head"><strong>LiquidCloud</strong><button type="button" class="lc-appearance-close" aria-label="Close">×</button></div>
                <div class="lc-appearance-layout">
                    <div class="lc-appearance-preview" aria-hidden="true"><div class="lc-appearance-art"></div>
                        <div class="lc-preview-pane side"><i></i><i></i><i></i></div>
                        <div class="lc-preview-pane main"><i></i><i></i><i></i><i></i></div>
                        <div class="lc-preview-player"><span class="lc-preview-controls"><i></i><i></i><i></i></span>
                            <span class="lc-preview-song"><i class="lc-preview-cover"></i><span class="lc-preview-title">LiquidCloud</span></span></div>
                    </div><div class="lc-appearance-choices"></div>
                </div></div>`;
            document.body.appendChild(modal);
            const choices = modal.querySelector('.lc-appearance-choices');
            for (const [label, key, options] of APPEARANCE_CHOICES) {
                const row = document.createElement('div'); row.className = 'lc-appearance-row';
                const name = document.createElement('span'); name.className = 'lc-appearance-label'; name.textContent = label;
                const group = document.createElement('div'); group.className = 'lc-appearance-segments';
                group.setAttribute('role', 'radiogroup'); group.setAttribute('aria-label', label);
                for (const [value, text] of options) {
                    const button = document.createElement('button'); button.type = 'button';
                    button.dataset.key = key; button.dataset.value = value;
                    button.setAttribute('role', 'radio'); button.textContent = text;
                    button.addEventListener('click', () => { appearancePrefs[key] = value; applyAppearance(); });
                    group.appendChild(button);
                }
                row.append(name, group); choices.append(row);
            }
            const actions = document.createElement('div'); actions.className = 'lc-appearance-actions';
            const reset = document.createElement('button'); reset.type = 'button'; reset.textContent = 'Reset';
            reset.addEventListener('click', () => { Object.assign(appearancePrefs, appearanceDefaults); applyAppearance(); });
            const more = document.createElement('button'); more.type = 'button'; more.textContent = 'More settings';
            more.addEventListener('click', () => { toggleAppearanceMenu(false); toggleSettings(true); });
            actions.append(reset, more); choices.append(actions);
            modal.querySelector('.lc-appearance-close').addEventListener('click', () => toggleAppearanceMenu(false));
            modal.addEventListener('mousedown', (event) => { if (event.target === modal) toggleAppearanceMenu(false); });
            document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && modal.classList.contains('open')) toggleAppearanceMenu(false); });
        }
        const open = typeof force === 'boolean' ? force : !modal.classList.contains('open');
        modal.classList.toggle('open', open);
        if (open) {
            toggleSettings(false);
            applyAppearance();
            const art = bg.style.backgroundImage;
            modal.querySelectorAll('.lc-appearance-art,.lc-preview-cover').forEach((el) => { el.style.backgroundImage = art; });
            modal.querySelector('.lc-preview-title').textContent = document.querySelector('.playbackSoundBadge__title')?.textContent?.trim() || 'LiquidCloud';
            modal.querySelector('.lc-appearance-close').focus();
        }
    };

    const toggleSettings = (force) => {
        let panel = document.getElementById('sc-settings');
        if (!panel) {
            panel = document.createElement('div');
            panel.id = 'sc-settings';
            panel.className = 'sc-lyf-settings';
            document.body.appendChild(panel);
            buildLyfSettings(panel);
            // click anywhere else closes it
            document.addEventListener('mousedown', (e) => {
                if (!panel.classList.contains('sc-open')) return;
                if (panel.contains(e.target) || (e.target.closest && e.target.closest('[data-act="settings"]'))) return;
                panel.classList.remove('sc-open');
            });
        }
        const open = typeof force === 'boolean' ? force : !panel.classList.contains('sc-open');
        panel.classList.toggle('sc-open', open);
        if (open) { applyLyfSettings(); renderTimingSongs(); refreshOffsetRows(); if (panel._refresh) panel._refresh(); }
        if (open && document.getElementById('sc-notes')) document.getElementById('sc-notes').classList.remove('sc-open');
    };

    /* ---------- Notifications ----------
       SoundCloud's own bell lives in its header, which this script hides. This replaces it: a bell in the top
       bar with a count of new activity, and a panel listing it, from the same API SoundCloud's notifications
       page uses (api-v2 /activities, /activities/<filter> for one kind). "New" means newer than the last time
       the panel was opened, remembered in this browser. */
    const NOTE_FILTERS = [['all', 'All'], ['likes', 'Likes'], ['reposts', 'Reposts'], ['follows', 'Follows'], ['comments', 'Comments']];
    const notes = { filter: 'all', items: [], next: null, loading: false, unread: 0, seen: 0, seenBefore: 0, request: 0 };
    try { notes.seen = Number(localStorage.getItem('sc-notes-seen')) || 0; } catch (e) {}
    const noteTime = (a) => new Date(a.created_at).getTime() || 0;
    const pathOf = (url) => { try { return new URL(url).pathname; } catch (e) { return null; } };

    // what happened, and what it happened to
    const describeNote = (a) => {
        switch (a.type) {
            case 'track-like': return ['liked your track', a.track];
            case 'playlist-like': return ['liked your playlist', a.playlist];
            case 'track-repost': return ['reposted your track', a.track];
            case 'playlist-repost': return ['reposted your playlist', a.playlist];
            case 'comment': return ['commented on', a.comment && a.comment.track];
            case 'mention': return ['mentioned you on', a.comment && a.comment.track];
            case 'affiliation': return ['started following you', null];
            default: return [String(a.type || 'did something').replace(/-/g, ' '), a.track || a.playlist || null];
        }
    };

    const renderNoteBadge = () => {
        const badge = document.querySelector('.sc-note-badge');
        if (!badge) return;
        badge.textContent = notes.unread > 9 ? '9+' : String(notes.unread);
        badge.classList.toggle('sc-on', notes.unread > 0);
    };

    // count what is new since the panel was last opened (every two minutes, and when the page loads)
    const checkNotes = async () => {
        if (!oauthToken()) return;
        try {
            const data = await api('activities?limit=20&linked_partitioning=1');
            const items = data.collection || [];
            const newest = items.length ? Math.max(...items.map(noteTime)) : 0;
            if (!notes.seen) { notes.seen = newest; try { localStorage.setItem('sc-notes-seen', String(newest)); } catch (e) {} }
            notes.unread = items.filter(a => noteTime(a) > notes.seen).length;
            renderNoteBadge();
        } catch (e) {}
    };

    const noteLink = (text, url, cls) => {
        const a = document.createElement('a');
        a.className = cls;
        a.textContent = text || '';
        const path = url && pathOf(url);
        if (path) {
            a.href = path;
            a.addEventListener('click', (e) => { e.preventDefault(); toggleNotes(false); navigate(path); });
        }
        return a;
    };

    const noteRow = (a) => {
        const [verb, target] = describeNote(a);
        const user = a.user || {};
        const row = document.createElement('div');
        row.className = 'sc-note' + (noteTime(a) > notes.seenBefore ? ' sc-new' : '');
        const avatar = document.createElement('img');
        avatar.className = 'sc-note-avatar';
        avatar.alt = '';
        if (user.avatar_url) avatar.src = user.avatar_url.replace('-large', '-t50x50');
        row.appendChild(avatar);
        const text = document.createElement('div');
        text.className = 'sc-note-body';
        const line = document.createElement('div');
        line.className = 'sc-note-line';
        line.appendChild(noteLink(user.username || 'Someone', user.permalink_url, 'sc-note-user'));
        line.appendChild(document.createTextNode(` ${verb} `));
        if (target) line.appendChild(noteLink(target.title, target.permalink_url, 'sc-note-target'));
        text.appendChild(line);
        if ((a.type === 'comment' || a.type === 'mention') && a.comment && a.comment.body) {
            const quote = document.createElement('div');
            quote.className = 'sc-note-quote';
            quote.textContent = a.comment.body;
            text.appendChild(quote);
        }
        const when = document.createElement('div');
        when.className = 'sc-note-time';
        when.textContent = timeAgo(a.created_at);
        text.appendChild(when);
        row.appendChild(text);
        const art = target && (target.artwork_url || (target.user && target.user.avatar_url));
        if (art) {
            const img = document.createElement('img');
            img.className = 'sc-note-art';
            img.alt = '';
            img.src = art.replace('-large', '-t50x50');
            row.appendChild(img);
        }
        return row;
    };

    const renderNotes = () => {
        const panel = document.getElementById('sc-notes');
        if (!panel) return;
        panel.querySelectorAll('.sc-note-filters button').forEach(b => b.classList.toggle('sc-on', b.dataset.filter === notes.filter));
        const list = panel.querySelector('.sc-note-list');
        list.textContent = '';
        notes.items.forEach(a => list.appendChild(noteRow(a)));
        const foot = document.createElement('div');
        foot.className = 'sc-note-empty';
        foot.textContent = !oauthToken() ? 'Sign in to see your notifications.'
            : notes.loading ? 'Loading\u2026'
            : notes.error ? 'Could not load notifications. Try again in a moment.'
            : !notes.items.length ? 'Nothing here yet.' : '';
        if (foot.textContent) list.appendChild(foot);
    };

    const loadNotes = async (more) => {
        if (!oauthToken()) { renderNotes(); return; }
        if (notes.loading || (more && !notes.next)) return;
        const request = ++notes.request;
        notes.loading = true;
        notes.error = false;
        if (!more) { notes.items = []; notes.next = null; }
        renderNotes();
        try {
            const data = await api(more ? notes.next : `activities${notes.filter === 'all' ? '' : '/' + notes.filter}?limit=25&linked_partitioning=1`);
            if (request !== notes.request) return;
            notes.items = notes.items.concat(data.collection || []);
            notes.next = data.next_href || null;
        } catch (e) {
            if (request === notes.request) notes.error = true;
        }
        if (request !== notes.request) return;
        notes.loading = false;
        renderNotes();
    };

    const toggleNotes = (force) => {
        let panel = document.getElementById('sc-notes');
        if (!panel) {
            panel = document.createElement('div');
            panel.id = 'sc-notes';
            panel.innerHTML = '<div class="sc-set-caption">Notifications</div><div class="sc-note-filters"></div><div class="sc-note-list"></div><a class="sc-note-all" href="/notifications">Open the notifications page</a>';
            const filters = panel.querySelector('.sc-note-filters');
            NOTE_FILTERS.forEach(([value, text]) => {
                const b = document.createElement('button');
                b.type = 'button';
                b.dataset.filter = value;
                b.textContent = text;
                b.addEventListener('click', () => { if (notes.filter !== value) { notes.filter = value; loadNotes(false); } });
                filters.appendChild(b);
            });
            const list = panel.querySelector('.sc-note-list');
            list.addEventListener('scroll', () => {
                if (list.scrollTop + list.clientHeight > list.scrollHeight - 120) loadNotes(true);
            }, { passive: true });
            panel.querySelector('.sc-note-all').addEventListener('click', (e) => { e.preventDefault(); toggleNotes(false); navigate('/notifications'); });
            document.body.appendChild(panel);
            document.addEventListener('mousedown', (e) => {
                if (!panel.classList.contains('sc-open')) return;
                if (panel.contains(e.target) || (e.target.closest && e.target.closest('[data-act="notes"]'))) return;
                panel.classList.remove('sc-open');
            });
        }
        const open = typeof force === 'boolean' ? force : !panel.classList.contains('sc-open');
        panel.classList.toggle('sc-open', open);
        if (!open) return;
        toggleSettings(false);
        // everything listed now counts as seen; it stays highlighted until the panel is opened again
        notes.seenBefore = notes.seen;
        notes.seen = Date.now();
        try { localStorage.setItem('sc-notes-seen', String(notes.seen)); } catch (e) {}
        notes.unread = 0;
        renderNoteBadge();
        loadNotes(false);
    };

    /* ---------- Small dialogs (import notice, new playlist) ---------- */
    const showDialog = ({ title, text, build, confirmText, onConfirm }) => {
        const backdrop = document.createElement('div');
        backdrop.className = 'sc-dialog-backdrop';
        backdrop.innerHTML = `
            <div class="sc-dialog" role="dialog" aria-modal="true">
                <h2></h2>
                <p></p>
                <div class="sc-dialog-body"></div>
                <div class="sc-dialog-error"></div>
                <div class="sc-dialog-actions">
                    <button type="button" class="sc-dialog-cancel">Cancel</button>
                    <button type="button" class="sc-dialog-ok"></button>
                </div>
            </div>
        `;
        backdrop.querySelector('h2').textContent = title;
        backdrop.querySelector('p').textContent = text || '';
        const ok = backdrop.querySelector('.sc-dialog-ok');
        ok.textContent = confirmText;
        const error = backdrop.querySelector('.sc-dialog-error');
        const close = () => backdrop.remove();
        if (build) build(backdrop.querySelector('.sc-dialog-body'));
        backdrop.querySelector('.sc-dialog-cancel').addEventListener('click', close);
        backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(); });
        backdrop.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') close(); });
        ok.addEventListener('click', async () => {
            ok.disabled = true;
            error.textContent = '';
            try {
                const done = await onConfirm(backdrop);
                if (done !== false) close();
            } catch (e) {
                error.textContent = String((e && e.message) || e);
            }
            ok.disabled = false;
        });
        document.body.appendChild(backdrop);
        const first = backdrop.querySelector('input') || ok;
        first.focus();
    };

    const openImportDialog = () => showDialog({
        title: 'Import your music',
        text: 'You are about to leave SoundCloud for TuneMyMusic, a separate service that copies playlists from other music apps into SoundCloud. It opens in a new tab and will ask you to connect your accounts there.',
        confirmText: 'Continue to TuneMyMusic',
        onConfirm: () => { window.open('https://www.tunemymusic.com/transfer', '_blank', 'noopener'); }
    });

    // SoundCloud has no "new playlist" page; its own site creates playlists with this same API call
    const openCreatePlaylistDialog = () => showDialog({
        title: 'Create playlist',
        text: 'Makes a new, empty playlist on your SoundCloud account.',
        confirmText: 'Create',
        build: (body) => {
            body.innerHTML = `
                <input type="text" class="sc-dialog-input" maxlength="100" placeholder="Playlist name" />
                <label class="sc-dialog-check"><input type="checkbox" checked /> <span>Public</span></label>
            `;
            body.querySelector('.sc-dialog-input').addEventListener('keydown', (e) => {
                if (e.key === 'Enter') body.closest('.sc-dialog').querySelector('.sc-dialog-ok').click();
            });
        },
        onConfirm: async (dialog) => {
            const title = dialog.querySelector('.sc-dialog-input').value.trim();
            if (!title) throw new Error('Give the playlist a name first.');
            const token = oauthToken();
            const hydration = pageHydration();
            const client = Array.isArray(hydration) && hydration.find(item => item && item.hydratable === 'apiClient' && item.data);
            if (!token || !client) throw new Error('You need to be signed in to SoundCloud.');
            const res = await fetch(`https://api-v2.soundcloud.com/playlists?client_id=${client.data.id}`, {
                method: 'POST',
                headers: { Authorization: `OAuth ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ playlist: { title, sharing: dialog.querySelector('.sc-dialog-check input').checked ? 'public' : 'private', tracks: [] } })
            });
            if (!res.ok) throw new Error(`SoundCloud refused the request (${res.status}).`);
            const playlist = await res.json();
            const container = document.getElementById('sc-sidebar-dynamic-container');
            if (container) loadLibraryData(container).catch(() => {});
            if (playlist && playlist.permalink_url) navigate(new URL(playlist.permalink_url).pathname);
        }
    });

    const setupLyfVolume = (vol) => {
        const apply = (e) => {
            const rect = vol.getBoundingClientRect();
            const level = Math.min(1, Math.max(0, 1 - (e.clientY - rect.top) / rect.height));
            vol.querySelector('.sc-lyf-vol-fill').style.height = `${level * 100}%`;
            vol.querySelector('.sc-lyf-vol-knob').style.bottom = `${level * 100}%`;
            setVolume(level);
        };
        vol.addEventListener('pointerdown', (e) => { vol.classList.add('sc-dragging'); vol.setPointerCapture(e.pointerId); apply(e); });
        vol.addEventListener('pointermove', (e) => { if (vol.classList.contains('sc-dragging')) apply(e); });
        const end = () => { vol.classList.remove('sc-dragging'); setTimeout(syncVolume, 300); };
        vol.addEventListener('pointerup', end);
        vol.addEventListener('pointercancel', end);
    };

    const closeLyricsFull = () => {
        const full = document.getElementById('sc-ly-full');
        if (!full?.classList.contains('sc-open')) return;
        full.classList.remove('sc-open');
        document.body.classList.remove('sc-lyf-open');
        fillLyrics(lyricsTargets()[0], lyricsShown);
        lyrics.active = -1;
        toggleSettings(false);
    };

    const openLyricsFull = () => {
        let full = document.getElementById('sc-ly-full');
        if (!full) {
            full = document.createElement('div');
            full.id = 'sc-ly-full';
            full.innerHTML = `
                <div class="sc-lyf-bg"></div>
                <div class="sc-lyf-stage">
                    <div class="sc-lyf-art">
                        <div class="sc-lyf-cover"><img alt="" /></div>
                        <div class="sc-lyf-title"></div>
                        <div class="sc-lyf-artist"></div>
                    </div>
                    <div class="sc-lyf-lyrics"></div>
                </div>
                <div class="sc-lyf-vol" title="Volume"><div class="sc-lyf-vol-track"><div class="sc-lyf-vol-fill"></div><div class="sc-lyf-vol-knob"></div></div></div>
                <div class="sc-lyf-top">
                    <button type="button" data-act="settings" title="Settings">${strokeIcon('<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>')}</button>
                    <button type="button" data-act="close" title="Close (Esc)">${strokeIcon('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>')}</button>
                </div>
            `;
            setupLyfVolume(full.querySelector('.sc-lyf-vol'));
            full.querySelector('[data-act="close"]').addEventListener('click', closeLyricsFull);
            full.querySelector('[data-act="settings"]').addEventListener('click', () => toggleSettings());
            document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLyricsFull(); });
            window.addEventListener('resize', updateLyfZoom); // zooming the page fires resize
            document.body.appendChild(full);
        }
        full.classList.add('sc-open');
        document.body.classList.add('sc-lyf-open');
        full.dataset.track = '';
        updateLyfZoom();
        applyLyfSettings();
        refreshOffsetRows();
        fillLyrics({ box: full.querySelector('.sc-lyf-lyrics'), plainOn: full.querySelector('.sc-lyf-lyrics') }, lyricsShown);
        lyrics.active = -1; // force the highlight + scroll to be re-applied in the new view
        updateLyricsFullMeta();
        syncVolume();
    };

    const updateLyricsFullMeta = (playingNp) => {
        const full = document.querySelector('#sc-ly-full.sc-open');
        if (!full) return;
        full.classList.toggle('sc-playing', !!document.querySelector('.playControls__play.playing'));
        const noLyrics = lyfSettings.centerNoLyrics && lyfSettings.art && noLyricsFound() ? 'on' : 'off';
        if (full.dataset.nolyrics !== noLyrics) full.dataset.nolyrics = noLyrics;
        const np = playingNp || nowPlaying();
        const key = np ? `${np.artist}|${np.title}` : '';
        if (full.dataset.track === key) return;
        full.dataset.track = key;
        const art = document.querySelector('.playControls__soundBadge .playbackSoundBadge__avatar span.sc-artwork');
        const m = art && window.getComputedStyle(art).backgroundImage.match(/url\(["']?(.+?)["']?\)/);
        const url = m ? m[1].replace(/-t\d+x\d+/, '-t500x500') : '';
        full.querySelector('.sc-lyf-cover img').src = url;
        full.querySelector('.sc-lyf-bg').style.backgroundImage = url ? `url("${url}")` : 'none';
        full.querySelector('.sc-lyf-title').textContent = np ? (cleanTitle(np.title) || np.title) : '';
        refreshOffsetRows();
        full.querySelector('.sc-lyf-artist').textContent = np ? np.artist : '';
    };

    // aria-valuenow only ticks once a second, so estimate the time in between
    let lyricsClock = { value: -1, at: 0 };
    const estimatePosition = (np, playingOverride) => {
        if (np.position !== lyricsClock.value) lyricsClock = { value: np.position, at: performance.now() };
        const playing = playingOverride === undefined
            ? !!document.querySelector('.playControls__play.playing')
            : playingOverride;
        return np.position + (playing ? Math.min((performance.now() - lyricsClock.at) / 1000, 1) : 0);
    };

    // Every line needs an end time. Sources with real end times (Spicy Lyrics) can have lines that overlap,
    // e.g. a lead and a backing vocal; LRCLIB lines simply last until the next one starts.
    const finishLineTimes = (lines) => {
        lines.forEach((line, i) => {
            if (typeof line.end !== 'number' || line.end <= line.t) {
                const next = lines[i + 1];
                line.end = next ? Math.max(next.t, line.t + 0.2) : line.t + 8;
            }
        });
        return lines;
    };

    /* ---------- Your own TTML (Settings > Lyrics > Your TTML) ----------
       Like Spicy Lyrics' Lyrics Manager: load a .ttml file to check it against the song before submitting it.
       Temporary lasts until the song changes; Keep stores it in this browser for that song and uses it every time
       the song plays, until it is removed. Either way it beats Spicy Lyrics and LRCLIB for that song.
       TTML as Spicy Lyrics / Apple Music write it: <p begin end ttm:agent> lines of <span begin end> words or
       syllables (spans with no space between them are one word), backing vocals in <span ttm:role="x-bg">, a
       second singer as another ttm:agent, songwriters in the head's metadata. Line-timed and untimed files work too. */
    const ttmlSongKey = (np) => `${np.artist}|${np.title}`;
    const ttmlLibrary = (() => {
        try { return JSON.parse(localStorage.getItem('sc-ttml-library') || '{}') || {}; }
        catch (e) { return {}; }
    })();
    const saveTtmlLibrary = () => {
        try { localStorage.setItem('sc-ttml-library', JSON.stringify(ttmlLibrary)); return true; }
        catch (e) { showToast('Could not keep the TTML: the browser\u2019s storage is full', true); return false; }
    };
    let ttmlTemporary = null; // { key, name, text }

    // "1:02.345", "01:02:03.4", "62.345s", "62.345" -> seconds
    const ttmlTime = (value) => {
        if (value == null || value === '') return null;
        const v = String(value).trim();
        if (/^[\d.]+s$/.test(v)) return parseFloat(v);
        const parts = v.split(':').map(Number);
        if (parts.some(n => Number.isNaN(n))) return null;
        return parts.reduce((total, n) => total * 60 + n, 0);
    };

    // -> { data, problems: [text], fatal: bool }
    const parseTtml = (text, fileName) => {
        const doc = new DOMParser().parseFromString(text, 'application/xml');
        if (doc.getElementsByTagName('parsererror').length) return { data: null, problems: ['The file is not valid XML (TTML), so it could not be read.'], fatal: true };
        const all = (root, name) => Array.from(root.getElementsByTagNameNS('*', name));
        const attr = (el, name) => el.getAttribute(name) ?? el.getAttribute(name.split(':').pop());
        const problems = [];
        let fatal = false;

        // the first person among the voices sings on the normal side; any other voice goes opposite
        const agents = all(doc, 'agent').map(a => a.getAttribute('xml:id') || a.getAttributeNS('http://www.w3.org/XML/1998/namespace', 'id')).filter(Boolean);
        const writers = all(doc, 'songwriter').map(w => w.textContent.trim()).filter(Boolean);
        let lead = agents[0] || null;

        let wordTimed = false, lineTimed = false;
        const lines = [];
        all(doc, 'p').forEach((pEl, i) => {
            const n = i + 1;
            const agent = attr(pEl, 'ttm:agent');
            if (!lead && agent) lead = agent;
            const words = [];
            let group = 0;
            const walk = (node, bg) => {
                node.childNodes.forEach((child) => {
                    if (child.nodeType === 3) {
                        // a space between two words; no space between spans = syllables of one word
                        if (/\S/.test(child.textContent) && !words.length && bg === 0) return; // line text, handled below
                        if (/\s/.test(child.textContent) && words.length) words[words.length - 1].glue = false;
                        return;
                    }
                    if (child.nodeType !== 1 || child.localName !== 'span') return;
                    if (attr(child, 'ttm:role') === 'x-bg') { group += 1; walk(child, group); return; }
                    const begin = ttmlTime(attr(child, 'begin'));
                    const end = ttmlTime(attr(child, 'end'));
                    const wordText = child.textContent;
                    if (begin == null || end == null) {
                        if (/\S/.test(wordText)) problems.push(`Line ${n}: \u201c${wordText.trim()}\u201d has no timing.`);
                        return;
                    }
                    // a space inside the span ("Word ") also ends the word
                    words.push({ t: begin, e: end, text: wordText.trim(), glue: !/\s$/.test(wordText), bg });
                });
            };
            walk(pEl, 0);
            // the last syllable of a group never joins the next group's first
            words.forEach((w, k) => { if (k === words.length - 1 || words[k + 1].bg !== w.bg) w.glue = false; });

            const lineText = pEl.textContent.replace(/\s+/g, ' ').trim();
            if (!lineText) { problems.push(`Line ${n} is empty (Spicy Lyrics will not load a file with empty lines).`); fatal = true; return; }
            const begin = ttmlTime(attr(pEl, 'begin'));
            const end = ttmlTime(attr(pEl, 'end'));
            const right = !!(agent && lead && agent !== lead);
            if (words.length) {
                wordTimed = true;
                const leadWords = words.filter(w => !w.bg);
                const first = leadWords.length ? leadWords[0].t : words[0].t;
                lines.push({
                    t: Math.min(...words.map(w => w.t)),
                    end: Math.max(...words.map(w => w.e)),
                    seek: first,
                    right,
                    words,
                    text: leadWords.map(w => w.text + (w.glue ? '' : ' ')).join('').trim()
                });
            } else if (begin != null) {
                lineTimed = true;
                lines.push({ t: begin, end: end ?? undefined, right, text: lineText });
            } else {
                lines.push({ t: 0, text: lineText });
            }
        });

        if (!lines.length && !fatal) { problems.push('The file has no lyric lines (<p> elements).'); fatal = true; }
        const credit = `Your TTML (${fileName || 'file'})` + (writers.length ? ` \u2022 written by ${writers.join(', ')}` : '');
        const timed = wordTimed || lineTimed;
        if (timed) lines.sort((a, b) => a.t - b.t);
        const data = fatal ? null : { synced: timed, exactWords: wordTimed && !lineTimed, lines, credit, own: true };
        return { data, problems, fatal };
    };

    // the TTML to use for this song, if any (parsed fresh each time: the lyrics code adds to what it gets)
    const ownTtml = (np) => {
        const key = ttmlSongKey(np);
        const entry = ttmlTemporary && ttmlTemporary.key === key ? ttmlTemporary : ttmlLibrary[key];
        if (!entry) return null;
        const result = parseTtml(entry.text, entry.name);
        return result.data;
    };

    const updateLyrics = () => {
        lyricsPanel();
        const np = nowPlaying();
        const playing = !!document.querySelector('.playControls__play.playing');
        lyrics.frameState = np ? { np, playing } : null;
        if (document.querySelector('#sc-ly-full.sc-open')) updateLyricsFullMeta(np);
        else updateLyricsPanelMeta(np);
        if (!np || !np.title) {
            if (lyrics.key !== '') { lyrics.key = ''; lyrics.lines = null; showLyrics('Play something to see its lyrics'); }
            return;
        }
        // SoundCloud can report a song's length late (0 at first) or shift it by a second: still the same song,
        // so its lyrics stay. Looking again with the new length could lose them (LRCLIB's versions that differ
        // by more than 8 s are skipped), and Genius' plain text took the place of synced lyrics mid-song.
        const song = `${np.artist}|${np.title}|`;
        let key = song + np.duration;
        if (lyrics.key && lyrics.key.startsWith(song)) {
            const was = Number(lyrics.key.slice(song.length)) || 0;
            if (!was || !np.duration || Math.abs(was - np.duration) <= 8) key = lyrics.key;
        }
        if (key !== lyrics.key) {
            lyrics.key = key;
            lyrics.lines = null;
            const apply = (data) => {
                if (lyrics.key !== key) return;
                if (!data) { showLyrics('No lyrics found for this song'); return; }
                lyrics.lines = data.lines;
                lyrics.synced = data.synced;
                showLyrics(data);
            };
            // your own TTML for this song comes first
            const own = ownTtml(np);
            if (own) {
                if (own.synced) { addEstimatedWords(own.lines); finishLineTimes(own.lines); }
                apply(own);
                return;
            }
            if (ttmlTemporary && ttmlTemporary.key !== ttmlSongKey(np)) ttmlTemporary = null; // temporary: until the song changes
            if (lyricsCache.has(key)) apply(lyricsCache.get(key));
            else {
                showLyrics('Looking for lyrics…');
                // Two sources answer in their own time; whichever is better stays on screen. Timed words beat
                // timed lines, timed lines beat plain text, and on a tie Spicy Lyrics wins (bonus).
                let shown = -1;
                const offer = (data, bonus) => {
                    const rank = (!data ? 0 : !data.synced ? 1 : data.exactWords ? 3 : 2) + (data ? bonus : 0);
                    if (rank <= shown) return;
                    shown = rank;
                    if (data && data.synced) { addEstimatedWords(data.lines); finishLineTimes(data.lines); }
                    lyricsCache.set(key, data);
                    apply(data);
                };
                fetchLyrics(np).then(data => offer(data, 0));
                fetchSpicyLyrics(np).then((data) => { if (data) offer(data, 0.5); });
            }
            return;
        }
        if (!lyrics.lines || !lyrics.synced) return;

        const time = estimatePosition(np, playing) + 0.2 - lyricsOffset();
        // all lines being sung right now (more than one when they overlap), plus the latest one started
        const activeNow = [];
        let low = 0, high = lyrics.lines.length;
        while (low < high) {
            const mid = (low + high) >> 1;
            if (lyrics.lines[mid].t <= time) low = mid + 1;
            else high = mid;
        }
        const latest = low - 1;
        let first = latest;
        while (first > 0 && lyrics.lines[first - 1].end > time) first--;
        for (let i = Math.max(0, first); i <= latest; i++) {
            if (time < lyrics.lines[i].end) activeNow.push(i);
        }
        lyrics.activeNow = activeNow; // read by animateLyricWords()
        const signature = activeNow.join(',') + '|' + latest;
        const linesChanged = signature !== lyrics.active;
        lyrics.active = signature;
        // follow playback unless the user scrolled the lyrics themselves a moment ago
        const follow = Date.now() - lyrics.lastWheel > 3000;

        {
            const scroll = visibleLyricScroll;
            if (!scroll || !linesChanged) return;
            const els = scroll._lines;
            if (linesChanged) {
                const activeSet = new Set(activeNow);
                const nearest = activeNow.length ? activeNow[0] : Math.max(0, latest);
                els.forEach((el, i) => {
                    const line = lyrics.lines[i];
                    el.classList.toggle('sc-active', activeSet.has(i));
                    el.classList.toggle('sc-past', !!line && time >= line.end);
                    el.style.setProperty('--d', String(Math.abs(nearest - i)));
                });
                const target = els[activeNow.length ? activeNow[0] : Math.max(0, latest)];
                if (follow && target) {
                    // In the right-hand Spotify-style card the lyric stream starts
                    // directly below the card header; keep the playing line near
                    // the top instead of centering it in the frame.
                    const isSideCard = !!scroll.closest('#sc-lyrics');
                    const top = isSideCard
                        ? Math.max(0, target.offsetTop - 76)
                        : target.offsetTop - scroll.clientHeight * 0.38;
                    if (isSideCard) scroll.scrollTop = top;
                    else scroll.scrollTo({ top, behavior: 'smooth' });
                }
            }
        }
    };

    /* ---------- Desktop lyrics ----------
       Sends the playing song's lyrics and position to Pretzel's Lyrics Overlay on this computer
       (127.0.0.1:8766), which floats them on the desktop; all of its settings are in the overlay itself. The
       lyrics go once per song (the app answers with the version it holds); the position goes about five times
       a second. When the app is not running this only checks back every few seconds. */
    const desktopLyrics = { session: Math.random().toString(36).slice(2), count: 0, sent: undefined, ver: '', appVer: null, busy: false, next: 0 };
    const syncDesktopLyrics = () => {
        if (desktopLyrics.busy || Date.now() < desktopLyrics.next ) return;
        const np = nowPlaying();
        // SoundCloud updates its player badge before the lyric lookup runs. Do not
        // send the previous track's lyric object with the new track's metadata.
        const currentSong = np && np.title && lyrics.key.startsWith(`${np.artist}|${np.title}|`);
        const content = np && np.title ? (currentSong ? lyricsShown : 'Looking for lyrics…') : 'Play something to see its lyrics';
        if (content !== desktopLyrics.sent) {
            desktopLyrics.sent = content;
            desktopLyrics.ver = `${desktopLyrics.session}:${++desktopLyrics.count}`;
        }
        const state = { ver: desktopLyrics.ver, at: Date.now(), hold: 200 };
        const sentAt = Date.now();
        if (np && np.title) {
            Object.assign(state, {
                title: cleanTitle(np.title),
                artist: np.artist,
                pos: estimatePosition(np) - lyricsOffset(), // with the timing offsets from settings applied
                playing: !!document.querySelector('.playControls__play.playing'),
                palette: artPalette,
                cover: playingCover(),
                // for the SoundCloud app's Discord status
                duration: np.duration,
                url: (document.querySelector('.playbackSoundBadge__titleLink') || {}).href || ''
            });
        }
        if (desktopLyrics.appVer !== desktopLyrics.ver) {
            state.lyrics = content && typeof content === 'object'
                ? { synced: !!content.synced, lines: content.lines, credit: content.credit || 'Lyrics from LRCLIB' }
                : { message: String(content || '') };
        }
        desktopLyrics.busy = true;
        gmRequest({
            method: 'POST',
            url: 'http://127.0.0.1:8766/state',
            headers: { 'Content-Type': 'application/json' },
            data: JSON.stringify(state),
            timeout: 2000,
            onload: (res) => {
                desktopLyrics.busy = false;
                let ok = res.status === 200;
                try { desktopLyrics.appVer = JSON.parse(res.responseText).ver; } catch (e) { ok = false; }
                desktopLyrics.next = Date.now() + (ok ? 200 : 5000);
                // the app held the reply 200 ms: send the next one now, without a timer (a background tab's timers
                // can run as rarely as once a minute; network replies arrive straight away). An older app answers
                // at once, and then the timer paces it.
                if (ok && Date.now() - sentAt >= 150) { desktopLyrics.next = 0; syncDesktopLyrics(); }
            },
            onerror: () => { desktopLyrics.busy = false; desktopLyrics.appVer = null; desktopLyrics.next = Date.now() + 5000; },
            ontimeout: () => { desktopLyrics.busy = false; desktopLyrics.appVer = null; desktopLyrics.next = Date.now() + 5000; }
        });
    };

    // the playing song's cover, from the player bar's badge, at a size the overlay can show sharply
    const playingCover = () => {
        const el = document.querySelector('.playControls__soundBadge .playbackSoundBadge__avatar span.sc-artwork');
        const m = el && getComputedStyle(el).backgroundImage.match(/url\(["']?(.+?)["']?\)/);
        return m ? m[1].replace(/-t\d+x\d+/, '-t200x200') : '';
    };

    /* ---------- Word animation (every frame) ----------
       updateLyrics() decides which lines are active a few times a second. This runs on every screen frame
       and moves the words of those lines: while a word is sung its gradient fills, it grows and lifts and
       its glow rises; when it ends it eases back down, keeping a little glow that fades out.
       Values go into CSS variables on each word (--p fill, --s scale, --y lift, --g glow); see CSS 38. */
    let lyricSmoothTime = 0;
    let lyricFrameAt = 0;
    const easeOut = (x) => 1 - (1 - x) * (1 - x);

    // Letters as boxes move smoothly but lose the font's kerning, so their kerned places are measured as
    // plain inline text and each box gets a margin (in em, right at any size) that puts it back there.
    // Done when the lyrics are visible and again whenever the font or weight changes.
    const fitLyricLetters = (line) => {
        if (line._fitVersion === lyricFitVersion || !line._words?.length) return;
        if (!line.offsetWidth) return;
        line._fitVersion = lyricFitVersion;
        line.classList.remove('sc-fitted');
        const words = line._words.map(entry => entry.span);
        const inline = words.map(w => [...w.children].map(l => l.getBoundingClientRect().width));
        const sizes = words.map(w => parseFloat(getComputedStyle(w).fontSize) || 1);
        line.classList.add('sc-fitted');
        const boxed = words.map(w => [...w.children].map(l => l.getBoundingClientRect().width));
        words.forEach((w, i) => [...w.children].forEach((l, k) => {
            const gap = (inline[i][k] - boxed[i][k]) / sizes[i];
            l.style.marginRight = Math.abs(gap) > 0.0005 ? `${gap.toFixed(4)}em` : '';
        }));
    };

    // lines that stop being sung (they ended, the next one began, or a seek) may stop mid-bounce: they ease
    // back down over 0.3 s and end with every letter at rest
    const lyricSettle = { lines: null, was: [], since: new Map() };

    const animateLyricWords = (now) => {
        requestAnimationFrame(animateLyricWords);
        const dt = Math.min(0.1, (now - lyricFrameAt) / 1000) || 0;
        lyricFrameAt = now;
        const active = (lyrics.lines && lyrics.synced && lyrics.activeNow) || [];
        if (lyricSettle.lines !== lyrics.lines) { lyricSettle.lines = lyrics.lines; lyricSettle.was = []; lyricSettle.since.clear(); }
        lyricSettle.was.forEach((i) => { if (!active.includes(i)) lyricSettle.since.set(i, now); });
        active.forEach((i) => lyricSettle.since.delete(i));
        lyricSettle.was = active.slice();
        // [line, f]: f is 1 while sung, easing to 0 while settling
        const moving = active.map((i) => [i, 1]);
        lyricSettle.since.forEach((since, i) => {
            const k = Math.min(1, (now - since) / 300);
            moving.push([i, 1 - easeOut(k)]);
            if (k >= 1) lyricSettle.since.delete(i);
        });
        if (!lyrics.lines || !lyrics.synced || !moving.length) return;
        const frameState = lyrics.frameState;
        if (!frameState) return;
        const np = frameState.np;

        // The player only reports whole seconds, so keep a clock of our own that runs between reports and
        // is gently pulled toward the reported time (snapping only after a seek).
        const target = estimatePosition(np, frameState.playing) + 0.2 - lyricsOffset();
        const playing = frameState.playing;
        if (Math.abs(target - lyricSmoothTime) > 0.6) lyricSmoothTime = target;
        else lyricSmoothTime += (playing ? dt : 0) + (target - lyricSmoothTime) * 0.06;
        const time = lyricSmoothTime;

        {
            const scroll = visibleLyricScroll;
            if (!scroll) return;
            const els = scroll._lines;
            moving.forEach(([i, f]) => {
                const el = els[i];
                const words = lyrics.lines[i] && lyrics.lines[i].words;
                if (!el || !el._words || !words) return;
                fitLyricLetters(el);
                el._words.forEach((entry, w) => {
                    const word = words[w];
                    if (!word || !entry.letters.length) return;
                    // The bounce, by letter or by word (settings: style, and for each style a height and a length).
                    // Letter: each letter rises as the sweep reaches it and settles as the sweep leaves, a smooth bump centred
                    // on the sweep crossing it, as wide as the sweep takes to cross about two letters (times the length).
                    // Word: the whole word rises while it's sung and settles after it (over 0.7 s times the length).
                    const byWord = lyfSettings.lyricMotion === 'word';
                    const height = (byWord ? lyfSettings.wordBounce : lyfSettings.letterBounce) / 100;
                    const stretch = (byWord ? lyfSettings.wordLength : lyfSettings.letterLength) / 100;
                    let wordLift = 0, wordScale = 1, wordGlow = 0;
                    if (byWord) {
                        const p = Math.min(1, Math.max(0, (time - word.t) / Math.max(0.08, word.e - word.t)));
                        const since = time - word.e;
                        let s, y, g;
                        if (time < word.t) { s = 0.965; y = 0.6; g = 0; }
                        else if (since <= 0) { const k = easeOut(p); s = 0.965 + 0.075 * k; y = 0.6 - 3.2 * k; g = 0.25 + 0.75 * k; }
                        else { const back = easeOut(Math.min(1, since / (0.7 * stretch))); s = 1.04 - 0.04 * back; y = -2.6 + 2.6 * back; g = 1 - 0.8 * back; }
                        wordScale = 1 + (s - 1) * height * f; wordLift = y * height * f; wordGlow = g;
                    }
                    const wordKey = `${Math.round(wordScale * 1000)}|${Math.round(wordLift * 50)}`;
                    if (entry.shown !== wordKey) {
                        entry.shown = wordKey;
                        entry.span.style.setProperty('--ws', wordScale.toFixed(4));
                        entry.span.style.setProperty('--wy', wordLift.toFixed(2));
                    }
                    const share = Math.max(0.01, (word.e - word.t) / entry.letters.length);
                    const half = Math.max(1.1 * share, 0.12) * stretch;
                    entry.letters.forEach((letter, n) => {
                        const start = word.t + share * n;
                        const progress = Math.min(1, Math.max(0, (time - start) / share));
                        if (entry.span.classList.contains('sc-title-hit')) letter.el.classList.toggle('sc-title-lit', progress > 0);
                        let scale = 1, lift = 0, glow = wordGlow;
                        if (!byWord) {
                            const u = (time - (start + share / 2)) / half;
                            const bump = Math.abs(u) >= 1 ? 0 : (1 + Math.cos(Math.PI * u)) / 2;
                            scale = 1 + 0.06 * bump * height * f;
                            lift = -3.4 * bump * height * f;
                            // sung letters keep a soft glow; the one under the sweep glows brightest
                            glow = Math.max(bump * f, progress >= 1 ? 0.3 : progress * 0.3);
                        }
                        const key = `${Math.round(progress * 100)}|${Math.round(scale * 1000)}|${Math.round(lift * 50)}|${Math.round(glow * 100)}`;
                        if (letter.shown === key) return;
                        letter.shown = key;
                        const style = letter.el.style;
                        style.setProperty('--p', (progress * 100).toFixed(1));
                        style.setProperty('--s', scale.toFixed(4));
                        style.setProperty('--y', lift.toFixed(2));
                        style.setProperty('--g', glow.toFixed(3));
                    });
                });
            });
        }
    };

    /* ---------- Accent colour from the playing song's artwork ---------- */
    const rgbToHsl = (r, g, b) => {
        r /= 255; g /= 255; b /= 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        const l = (max + min) / 2;
        if (max === min) return [0, 0, l];
        const d = max - min;
        const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        let h;
        if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        return [h * 60, s, l];
    };

    let accentFor = '';
    let artPalette = []; // up to three '#rrggbb' colours from the artwork, for Pretzel's Lyrics Overlay's aura

    const hslToHex = (h, s, l) => {
        const f = (n) => {
            const k = (n + h / 30) % 12;
            const c = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
            return Math.round(c * 255).toString(16).padStart(2, '0');
        };
        return `#${f(0)}${f(8)}${f(4)}`;
    };
    const vividTitleColor = (hex) => {
        const [h, s] = rgbToHsl(...[1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)));
        return hslToHex(h, s < 0.08 ? 0 : Math.min(1, Math.max(0.78, s * 1.4)), 0.78);
    };

    // The artwork's main colours, as they look: its pixels are grouped into five colour clusters (k-means),
    // ranked by how much of the cover they fill (near-black counts for little, it cannot glow). Each keeps
    // its hue and saturation; very dark ones are lifted just enough to show as light.
    const paletteFrom = (px) => {
        const pts = [];
        for (let i = 0; i < px.length; i += 4) {
            const [, , l] = rgbToHsl(px[i], px[i + 1], px[i + 2]);
            if (l > 0.06 && l < 0.97) pts.push([px[i], px[i + 1], px[i + 2]]);
        }
        if (pts.length < 12) return ['#e6e6e6', '#9a9a9a', '#ffffff'];
        const dist = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
        const sorted = pts.slice().sort((a, b) => (a[0] + a[1] + a[2]) - (b[0] + b[1] + b[2]));
        let groups = [0, 1, 2, 3, 4].map(k => ({ c: sorted[Math.floor((k + 0.5) * sorted.length / 5)].slice(), n: 0 }));
        for (let round = 0; round < 10; round++) {
            const sums = groups.map(() => [0, 0, 0, 0]);
            pts.forEach((p) => {
                let best = 0;
                groups.forEach((g, k) => { if (dist(p, g.c) < dist(p, groups[best].c)) best = k; });
                sums[best][0] += p[0]; sums[best][1] += p[1]; sums[best][2] += p[2]; sums[best][3]++;
            });
            groups = groups.map((g, k) => (sums[k][3] ? { c: sums[k].slice(0, 3).map(v => v / sums[k][3]), n: sums[k][3] } : { c: g.c, n: 0 }));
        }
        const ranked = groups.filter(g => g.n).map((g) => {
            const [h, s, l] = rgbToHsl(...g.c);
            return { h, s, l, c: g.c, score: g.n * (0.5 + s) * Math.min(1, l / 0.3) };
        }).sort((a, b) => b.score - a.score);
        const picked = [];
        for (const g of ranked) {
            if (picked.length === 3) break;
            if (g.score < ranked[0].score * 0.08) break;
            if (picked.some(p => dist(p.c, g.c) < 45 * 45)) continue;
            picked.push(g);
        }
        const cols = picked.map(g => [g.h, Math.min(0.9, g.s * 1.1), Math.min(0.74, Math.max(0.4, g.l * 1.15))]);
        while (cols.length < 3) { const [h, s, l] = cols[cols.length - 1]; cols.push([(h + 12) % 360, s, Math.min(0.8, l + 0.14)]); }
        return cols.map(([h, s, l]) => hslToHex(h, s, l));
    };
    const updateAccent = (artUrl) => {
        if (!artUrl || artUrl === accentFor) return;
        accentFor = artUrl;
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
            if (accentFor !== artUrl) return;
            try {
                const size = 24;
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = size;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, size, size);
                const px = ctx.getImageData(0, 0, size, size).data;
                // 12 hue buckets, each pixel weighted by how colourful it is
                const buckets = Array.from({ length: 12 }, () => ({ w: 0, h: 0, s: 0, l: 0 }));
                let total = 0;
                for (let i = 0; i < px.length; i += 4) {
                    const [h, s, l] = rgbToHsl(px[i], px[i + 1], px[i + 2]);
                    if (l < 0.12 || l > 0.92) continue;
                    const weight = s * (1 - Math.abs(l - 0.5));
                    const bucket = buckets[Math.floor(h / 30) % 12];
                    bucket.w += weight; bucket.h += h * weight; bucket.s += s * weight; bucket.l += l * weight;
                    total += weight;
                }
                const best = buckets.reduce((a, b) => (b.w > a.w ? b : a));
                artPalette = paletteFrom(px);
                artPalette.forEach((shade, i) => document.documentElement.style.setProperty(`--sc-title-${i + 1}`, vividTitleColor(shade)));
                let color;
                if (total / (size * size) < 0.04 || best.w === 0) {
                    color = 'hsl(0, 0%, 60%)'; // black-and-white artwork: neutral accent
                } else {
                    const h = best.h / best.w;
                    const s = Math.min(0.85, Math.max(0.5, best.s / best.w));
                    const l = Math.min(0.6, Math.max(0.46, best.l / best.w)); // bright enough to see, dark enough for white icons
                    color = `hsl(${Math.round(h)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`;
                }
                document.documentElement.style.setProperty('--sc-accent', color);
            } catch (e) {}
        };
        img.src = artUrl;
    };

    /* ---------- Inline volume slider ----------
       SoundCloud's own slider is a vertical pop-up. Ours is always visible and horizontal; it sets the level
       by sending the hidden original the same mouse events a drag would. */
    const nativeVolume = () => document.querySelector('.playControls .volume__sliderWrapper');

    // in the LiquidCloud app, a line in its playback.log (for tracking down problems); elsewhere nothing
    const appLog = (text) => { if (W.__liquid && W.__liquid.log) W.__liquid.log(text); };

    const setVolume = (level) => withBarGeometry(() => {
        const native = nativeVolume();
        if (!native) return;
        if (level > 0 && document.querySelector('.playControls .volume.muted')) {
            document.querySelector('.playControls .volume__button')?.click();
        }
        const track = native.querySelector('.volume__sliderBackground');
        if (!track) return;
        const rect = track.getBoundingClientRect();
        if (!rect.height) return;
        const before = native.getAttribute('aria-valuenow');
        setTimeout(() => appLog(`volume: set ${level.toFixed(2)}, control at ${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)}, was ${before}, now ${native.getAttribute('aria-valuenow')}`), 50);
        // SoundCloud maps mouse positions against its 120px inner track, which
        // extends above our hidden 100px wrapper. The 4px offset matches its
        // handle center. Using the wrapper made a 50% drag settle at ~34%.
        const y = rect.bottom + 4 - rect.height * Math.min(1, Math.max(0, level));
        const x = rect.left + rect.width / 2;
        const fire = (el, type) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1 }));
        fire(native, 'mousedown');
        fire(document, 'mousemove');
        fire(document, 'mouseup');
    });

    const syncVolume = () => {
        const slider = document.querySelector('.sc-vol');
        const native = nativeVolume();
        if (!native) return;
        const muted = !!document.querySelector('.playControls .volume.muted');
        const raw = Number(native.getAttribute('aria-valuenow')) || 0;
        const max = Number(native.getAttribute('aria-valuemax')) || 1;
        const level = muted ? 0 : Math.min(1, Math.max(0, raw / max));
        if (level !== syncVolume.last) { appLog(`volume: SoundCloud reports ${level}${muted ? ' (muted)' : ''}`); syncVolume.last = level; }
        const big = document.querySelector('#sc-ly-full.sc-open .sc-lyf-vol');
        if (big && !big.classList.contains('sc-dragging')) {
            big.querySelector('.sc-lyf-vol-fill').style.height = `${level * 100}%`;
            big.querySelector('.sc-lyf-vol-knob').style.bottom = `${level * 100}%`;
        }
        if (!slider || slider.classList.contains('sc-dragging')) return;
        slider.setAttribute('aria-valuenow', String(Math.round(level * 100)));
        slider.querySelector('.sc-vol-fill').style.width = `${level * 100}%`;
        slider.querySelector('.sc-vol-knob').style.left = `${level * 100}%`;
    };

    const setupVolume = () => {
        const host = document.querySelector('.playControls .playControls__volume');
        if (!host) return;
        let slider = host.querySelector('.sc-vol');
        if (!slider) {
            slider = document.createElement('div');
            slider.className = 'sc-vol';
            slider.title = 'Volume';
            slider.innerHTML = '<div class="sc-vol-track"><div class="sc-vol-fill"></div><div class="sc-vol-knob"></div></div>';
            host.appendChild(slider);
        }
        if (!slider.querySelector('.sc-vol-track')) {
            slider.innerHTML = '<div class="sc-vol-track"><div class="sc-vol-fill"></div><div class="sc-vol-knob"></div></div>';
            delete slider.dataset.lcBound;
        }
        if (slider.dataset.lcBound === '1') return;
        slider.style.setProperty('display', 'flex', 'important');
        slider.style.setProperty('visibility', 'visible', 'important');
        slider.style.setProperty('opacity', '1', 'important');
        slider.setAttribute('role', 'slider');
        slider.setAttribute('aria-label', 'Volume');
        slider.setAttribute('aria-valuemin', '0');
        slider.setAttribute('aria-valuemax', '100');
        slider.dataset.lcBound = '1';
        const levelAt = (e) => {
            const rect = slider.getBoundingClientRect();
            return Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
        };
        const apply = (e) => {
            const level = levelAt(e);
            slider.querySelector('.sc-vol-fill').style.width = `${level * 100}%`;
            slider.querySelector('.sc-vol-knob').style.left = `${level * 100}%`;
            setVolume(level);
        };
        slider.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            slider.classList.add('sc-dragging');
            slider.setPointerCapture(e.pointerId);
            apply(e);
        });
        slider.addEventListener('pointermove', (e) => { if (slider.classList.contains('sc-dragging')) apply(e); });
        const end = () => { slider.classList.remove('sc-dragging'); setTimeout(syncVolume, 300); };
        slider.addEventListener('pointerup', end);
        slider.addEventListener('pointercancel', end);
        slider.tabIndex = 0;
        slider.addEventListener('keydown', (e) => {
            const step = e.shiftKey ? .1 : .05;
            const current = Number(slider.getAttribute('aria-valuenow') || 0) / 100;
            const next = e.key === 'Home' ? 0 : e.key === 'End' ? 1
                : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? current + step
                : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? current - step : null;
            if (next === null) return;
            e.preventDefault();
            setVolume(Math.min(1, Math.max(0, next)));
            setTimeout(syncVolume, 50);
        });
        syncVolume();
    };

    /* ---------- SoundCloud audio mixer ---------- */
    let mixerStyleReady = false;
    const setupMixerUI = () => {
        if (!mixerStyleReady) {
            mixerStyleReady = true;
            addStyle(`
                #lc-mixer-panel { position:fixed; z-index:2147483640; top:64px; right:18px; width:min(360px,calc(100vw - 24px)); box-sizing:border-box; padding:18px; border:1px solid rgba(255,255,255,.22); border-radius:22px; background:linear-gradient(155deg,rgba(255,255,255,.10),rgba(255,255,255,.02) 45%),rgba(25,24,30,.79); backdrop-filter:blur(38px) saturate(1.6); -webkit-backdrop-filter:blur(38px) saturate(1.6); box-shadow:inset 0 1px rgba(255,255,255,.18),0 22px 60px rgba(0,0,0,.42); color:#fff; font-size:14px; line-height:1.4; }
                #lc-mixer-panel[hidden] { display:none !important; }
                #lc-mixer-panel .lc-mixer-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:5px; }
                #lc-mixer-panel h2 { margin:0; font-size:20px; line-height:1.2; color:#fff; }
                #lc-mixer-panel .lc-mixer-subtitle { margin:0 0 16px; color:#bdb9c0; font-size:12px; }
                #lc-mixer-panel button { color:inherit; cursor:pointer; }
                #lc-mixer-panel .lc-mixer-close { display:grid; place-items:center; width:30px; height:30px; border:0; border-radius:50%; background:rgba(255,255,255,.09); font-size:20px; line-height:1; }
                #lc-mixer-panel .lc-mixer-close:hover { background:rgba(255,255,255,.17); }
                #lc-mixer-panel .lc-mixer-row { padding:13px 14px 15px; margin-top:9px; border:1px solid rgba(255,255,255,.075); border-radius:15px; background:rgba(255,255,255,.045); }
                #lc-mixer-panel .lc-mixer-label { display:flex; justify-content:space-between; align-items:center; gap:12px; font-weight:650; }
                #lc-mixer-panel .lc-mixer-value { display:flex; align-items:center; border:1px solid rgba(255,255,255,.14); border-radius:9px; background:rgba(0,0,0,.20); color:#d8d4db; padding-right:8px; font-size:12px; font-weight:600; }
                #lc-mixer-panel input[type=number] { width:64px; height:27px; padding:0 2px 0 7px; color:#fff; background:transparent; border:0; outline:0; text-align:right; font:inherit; appearance:textfield; -moz-appearance:textfield; }
                #lc-mixer-panel input[type=number]::-webkit-inner-spin-button,#lc-mixer-panel input[type=number]::-webkit-outer-spin-button { appearance:none; margin:0; }
                #lc-mixer-panel .lc-mixer-value:focus-within { border-color:var(--sc-accent,#d95776); box-shadow:0 0 0 2px rgba(255,255,255,.08); }
                #lc-mixer-panel input[type=range] { display:block; width:100%; height:20px; margin:12px 0 0; background:transparent; cursor:pointer; appearance:none; -webkit-appearance:none; }
                #lc-mixer-panel input[type=range]::-webkit-slider-runnable-track { height:5px; border-radius:99px; background:linear-gradient(90deg,var(--sc-accent,#d95776) var(--lc-fill),rgba(255,255,255,.22) var(--lc-fill)); }
                #lc-mixer-panel input[type=range]::-moz-range-track { height:5px; border-radius:99px; background:rgba(255,255,255,.22); }
                #lc-mixer-panel input[type=range]::-moz-range-progress { height:5px; border-radius:99px; background:var(--sc-accent,#d95776); }
                #lc-mixer-panel input[type=range]::-webkit-slider-thumb { appearance:none; -webkit-appearance:none; width:15px; height:15px; margin-top:-5px; border:2px solid #fff; border-radius:50%; background:var(--sc-accent,#d95776); box-shadow:0 2px 7px rgba(0,0,0,.4); }
                #lc-mixer-panel input[type=range]::-moz-range-thumb { width:12px; height:12px; border:2px solid #fff; border-radius:50%; background:var(--sc-accent,#d95776); }
                #lc-mixer-panel .lc-mixer-presets { display:flex; align-items:center; gap:8px; margin-top:14px; }
                #lc-mixer-panel .lc-mixer-preset,#lc-mixer-panel .lc-mixer-reset { border:1px solid rgba(255,255,255,.13); border-radius:99px; background:rgba(255,255,255,.08); padding:7px 11px; font-size:12px; font-weight:700; }
                #lc-mixer-panel .lc-mixer-preset[aria-pressed=true] { background:var(--sc-accent,#d95776); color:#151418; border-color:transparent; }
                #lc-mixer-panel .lc-mixer-preset:hover,#lc-mixer-panel .lc-mixer-reset:hover { background:rgba(255,255,255,.17); }
                #lc-mixer-panel .lc-mixer-pitch { display:flex; align-items:center; gap:10px; margin-top:14px; padding:0 2px; color:#e9e6eb; font-size:13px; font-weight:600; cursor:pointer; }
                #lc-mixer-panel .lc-mixer-pitch input { width:17px; height:17px; margin:0; accent-color:var(--sc-accent,#d95776); cursor:pointer; }
                #lc-mixer-panel .lc-mixer-foot { display:flex; justify-content:space-between; align-items:center; gap:12px; margin-top:13px; }
                #lc-mixer-panel .lc-mixer-status { color:#b9b5bd; font-size:11px; }
                #lc-mixer-panel .lc-mixer-note { color:#aaa5ac; font-size:11px; margin:10px 0 0; }
                #lc-top-bar .sc-top-search-wrap { position:relative !important; gap:10px !important; padding:0 13px !important; background:linear-gradient(145deg,rgba(255,255,255,.12),rgba(255,255,255,.025)),rgba(27,27,33,.70) !important; border:1px solid rgba(255,255,255,.18) !important; box-shadow:inset 0 1px rgba(255,255,255,.17),0 5px 19px rgba(0,0,0,.22) !important; transition:border-color .18s,box-shadow .18s,background .18s !important; }
                #lc-top-bar .sc-top-search-wrap:hover { border-color:rgba(255,255,255,.32) !important; }
                #lc-top-bar .sc-top-search-wrap:focus-within { border-color:rgba(255,255,255,.55) !important; background:linear-gradient(145deg,rgba(255,255,255,.14),rgba(255,255,255,.035)),rgba(29,29,34,.84) !important; box-shadow:inset 0 1px rgba(255,255,255,.20),0 0 0 3px rgba(255,255,255,.08),0 8px 22px rgba(0,0,0,.25) !important; }
                #lc-top-bar .sc-top-search-wrap > svg { flex:none; width:18px !important; height:18px !important; opacity:.82; }
                #lc-top-bar #sc-custom-search-input { flex:1; min-width:0; height:100%; margin:0 !important; padding:0 !important; background:transparent !important; border:0 !important; outline:0 !important; box-shadow:none !important; color:#f8f7fa !important; -webkit-text-fill-color:#f8f7fa !important; caret-color:#fff !important; font-size:14px !important; font-weight:450 !important; }
                #lc-top-bar #sc-custom-search-input::placeholder { color:#aaa6ae !important; opacity:1; }
                #lc-top-bar #sc-custom-search-input::selection { background:rgba(224,100,137,.58); color:#fff; -webkit-text-fill-color:#fff; }
                #lc-top-bar .lc-search-clear { flex:none; display:grid; place-items:center; width:24px; height:24px; border:0; border-radius:50%; background:rgba(255,255,255,.10); color:#d8d5dc; cursor:pointer; font-size:16px; line-height:1; }
                #lc-top-bar .lc-search-clear:hover { background:rgba(255,255,255,.20); color:#fff; }
                #lc-top-bar .lc-search-clear[hidden] { display:none !important; }
            `);
        }
        const top = document.querySelector('#lc-top-bar .sc-top-nav-right');
        const search = document.querySelector('#lc-top-bar .sc-top-search-wrap');
        if (search?.querySelector('#sc-custom-search-input') && !search.querySelector('.lc-search-clear')) {
            const input = search.querySelector('#sc-custom-search-input');
            const clear = document.createElement('button');
            clear.type = 'button';
            clear.className = 'lc-search-clear';
            clear.setAttribute('aria-label', 'Clear search');
            clear.textContent = '×';
            const sync = () => { clear.hidden = !input.value; };
            search.appendChild(clear);
            clear.addEventListener('click', () => { input.value = ''; input.focus(); sync(); });
            input.addEventListener('input', sync);
            sync();
        }
        if (top && !top.querySelector('[data-act="mixer"]')) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'sc-top-icon';
            button.dataset.act = 'mixer';
            button.title = 'Audio mixer';
            button.setAttribute('aria-label', 'Audio mixer');
            button.innerHTML = strokeIcon('<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2" fill="currentColor"/><circle cx="15" cy="17" r="2" fill="currentColor"/>');
            top.insertBefore(button, top.querySelector('[data-act="settings"]'));
            button.addEventListener('click', (event) => {
                event.stopPropagation();
                const panel = document.getElementById('lc-mixer-panel');
                panel.hidden = !panel.hidden;
                panel.querySelector('.lc-mixer-status').textContent = mixerGraph ? 'Processing active' : 'Applies when playback starts';
            });
        }
        if (document.getElementById('lc-mixer-panel')) return;
        const panel = document.createElement('section');
        panel.id = 'lc-mixer-panel';
        panel.hidden = true;
        panel.setAttribute('aria-label', 'Audio mixer');
        panel.innerHTML = `<div class="lc-mixer-head"><h2>Audio mixer</h2><button class="lc-mixer-close" type="button" aria-label="Close mixer">×</button></div>
            <p class="lc-mixer-subtitle">Shape the sound while you listen</p>
            <div class="lc-mixer-row"><div class="lc-mixer-label"><label for="lc-mixer-bass">Bass</label><span class="lc-mixer-value"><input type="number" data-number="bass" aria-label="Bass in decibels" step="any"> dB</span></div><input id="lc-mixer-bass" type="range" data-mixer="bass" min="-12" max="12" step="0.01"></div>
            <div class="lc-mixer-row"><div class="lc-mixer-label"><label for="lc-mixer-wet">Reverb</label><span class="lc-mixer-value"><input type="number" data-number="wet" aria-label="Reverb percent" min="0" step="any"> %</span></div><input id="lc-mixer-wet" type="range" data-mixer="wet" min="0" max="100" step="1"></div>
            <div class="lc-mixer-row"><div class="lc-mixer-label"><label for="lc-mixer-speed">Speed</label><span class="lc-mixer-value"><input type="number" data-number="speed" aria-label="Playback speed" min="0.01" step="any"> ×</span></div><input id="lc-mixer-speed" type="range" data-mixer="speed" min="0.5" max="2" step="0.01"></div>
            <label class="lc-mixer-pitch"><input type="checkbox" data-pitch> Preserve pitch when changing speed</label>
            <div class="lc-mixer-presets"><button class="lc-mixer-preset" type="button" aria-pressed="false">Bass boosted</button><button class="lc-mixer-reset" type="button">Reset</button></div>
            <div class="lc-mixer-foot"><span class="lc-mixer-status"></span></div>
            <p class="lc-mixer-note">Bass boosted drives the lows into compression, then lowers the output level.</p>`;
        document.body.appendChild(panel);
        const refresh = () => {
            for (const key of ['bass', 'wet', 'speed']) {
                const slider = panel.querySelector(`[data-mixer="${key}"]`);
                const number = panel.querySelector(`[data-number="${key}"]`);
                slider.value = mixerValues[key];
                slider.style.setProperty('--lc-fill', `${Math.max(0, Math.min(100, (mixerValues[key] - Number(slider.min)) / (Number(slider.max) - Number(slider.min)) * 100))}%`);
                number.value = mixerValues[key];
            }
            panel.querySelector('.lc-mixer-preset').setAttribute('aria-pressed', String(mixerValues.boosted));
            panel.querySelector('[data-pitch]').checked = mixerValues.preservePitch;
        };
        refresh();
        panel.querySelectorAll('[data-mixer]').forEach(input => input.addEventListener('input', () => {
            mixerValues[input.dataset.mixer] = Number(input.value);
            saveMixer();
            refresh();
        }));
        panel.querySelectorAll('[data-number]').forEach(input => {
            const commit = () => {
                const value = Number(input.value);
                if (input.value.trim() && Number.isFinite(value)) {
                    const key = input.dataset.number;
                    if ((key === 'wet' && value >= 0) || (key === 'speed' && value > 0) || key === 'bass') {
                        mixerValues[key] = value;
                        saveMixer();
                    }
                }
                refresh();
            };
            input.addEventListener('change', commit);
            input.addEventListener('keydown', event => { if (event.key === 'Enter') { commit(); input.blur(); } });
        });
        panel.querySelector('[data-pitch]').addEventListener('change', event => {
            mixerValues.preservePitch = event.target.checked;
            saveMixer();
        });
        panel.querySelector('.lc-mixer-preset').addEventListener('click', () => {
            mixerValues.boosted = !mixerValues.boosted;
            if (mixerValues.boosted) mixerValues.bass = 12;
            else if (mixerValues.bass === 12) mixerValues.bass = 0;
            saveMixer();
            refresh();
        });
        panel.querySelector('.lc-mixer-reset').addEventListener('click', () => { mixerValues = { ...mixerDefaults }; saveMixer(); refresh(); });
        panel.querySelector('.lc-mixer-close').addEventListener('click', () => { panel.hidden = true; });
        document.addEventListener('pointerdown', event => {
            if (!panel.hidden && !panel.contains(event.target) && !event.target.closest?.('#lc-top-bar [data-act="mixer"]')) panel.hidden = true;
        });
        document.addEventListener('keydown', event => { if (event.key === 'Escape') panel.hidden = true; });
    };

    /* ---------- Tile shelves: arrows scroll the row ---------- */
    let shelfPreloading = false;
    const setupShelfArrows = () => {
        if (document.body.dataset.scShelves) return;
        document.body.dataset.scShelves = '1';
        // SoundCloud's own handler still runs: its transforms are disabled in CSS, but it is what loads
        // the tiles further along the row
        document.addEventListener('click', (e) => {
            const btn = e.target.closest && e.target.closest('.tileGallery__sliderButton');
            if (!btn || shelfPreloading) return;
            // SoundCloud loads 4 tiles per press but more than that fit on screen: press once more for it
            shelfPreloading = true;
            try { btn.click(); } finally { shelfPreloading = false; }
            const slider = btn.closest('.tileGallery').querySelector('.tileGallery__slider');
            if (!slider) return;
            const dir = btn.classList.contains('tileGallery__slideBackwardButton') ? -1 : 1;
            slider.scrollBy({ left: dir * 800, behavior: 'smooth' }); // 4 tiles of 180px + 20px gap
        }, true);
    };

    /* ---------- Search: legal links go under the results ---------- */
    const moveSearchFooter = () => {
        const page = document.querySelector('.l-search');
        if (!page) return;
        const source = page.querySelector('.searchOptions__footer .l-footer');
        let footer = page.querySelector('.sc-search-footer');
        if (!source || footer) return;
        footer = document.createElement('div');
        footer.className = 'sc-search-footer';
        // copy the links only; the language picker is left behind
        source.querySelectorAll('a').forEach((a) => {
            if (/language/i.test(a.textContent) || /locale|language/i.test(a.className)) return;
            if (footer.childNodes.length) footer.appendChild(document.createTextNode(' · '));
            const link = a.cloneNode(true);
            link.removeAttribute('class');
            footer.appendChild(link);
        });
        page.appendChild(footer);
    };

    /* ---------- Page transitions ----------
       SoundCloud empties the page the instant you click a link. To keep the old page on screen while the
       next one loads:
         1. on a link click, a frozen copy of the current page (#sc-page-ghost) is laid over the panel;
         2. the real panel is parked off to the side, invisible, while SoundCloud loads the new page into it;
         3. once the new page has something to show, the copy slides out and the real panel slides in.
       While the copy is up, the per-page passes (artist / playlist / song) are paused (navFrozen), because
       they flip classes on <body> that would restyle the copy mid-flight. */
    const PAGE = '#app > .l-container.l-content'; // the real panel; the ghost's copy is nested deeper
    let pageNav = null; // { ghost, from, changedAt, startedAt }
    let navFrozen = false;

    const pagePanel = () => document.querySelector(PAGE);

    const dropGhost = () => {
        if (pageNav && pageNav.ghost) pageNav.ghost.remove();
        const app = scrollArea();
        if (app) app.classList.remove('sc-page-pending', 'sc-list-pending');
        pageNav = null;
        navFrozen = false;
    };

    // Switching between a profile's tabs only swaps the list under the header, so only that part animates
    const PROFILE_TABS = ['', 'popular-tracks', 'tracks', 'albums', 'sets', 'reposts'];
    const isProfileTabSwitch = (url) => {
        if (!document.body.classList.contains('sc-artist')) return false;
        const from = location.pathname.split('/').filter(Boolean);
        const to = url.pathname.split('/').filter(Boolean);
        return from.length >= 1 && from.length <= 2 && to.length >= 1 && to.length <= 2 &&
            from[0] === to[0] && PROFILE_TABS.includes(from[1] || '') && PROFILE_TABS.includes(to[1] || '');
    };

    const startPageNav = (listOnly) => {
        const app = scrollArea();
        const panel = pagePanel();
        if (!app || !panel || pageNav) return;
        const source = listOnly ? panel.querySelector('.userMain__content') : panel;
        if (!source) return;
        const ghost = document.createElement('div');
        ghost.id = 'sc-page-ghost';
        const copy = source.cloneNode(true);
        copy.style.transition = 'none';
        copy.querySelectorAll('iframe, script').forEach(el => el.remove());
        if (listOnly) {
            // laid exactly over the list, scrolling with the page
            const appRect = app.getBoundingClientRect();
            const rect = source.getBoundingClientRect();
            ghost.classList.add('sc-list');
            ghost.style.top = `${rect.top - appRect.top + app.scrollTop}px`;
            ghost.style.left = `${rect.left - appRect.left}px`;
            ghost.style.width = `${rect.width}px`;
            ghost.style.height = `${Math.min(rect.height, app.clientHeight * 2)}px`;
        } else {
            // covers the visible part of the panel
            ghost.style.top = `${app.scrollTop}px`;
            ghost.style.height = `${app.clientHeight}px`;
            copy.style.transform = `translateY(${-app.scrollTop}px)`;
        }
        ghost.appendChild(copy);
        app.appendChild(ghost);
        pageNav = { ghost, listOnly: !!listOnly, from: location.pathname + location.search, startedAt: Date.now(), changedAt: 0 };
    };

    // Has SoundCloud put real content into the new page yet?
    const pageLooksReady = () => {
        const panel = pagePanel();
        if (!panel) return true;
        if (pageNav && pageNav.listOnly) {
            return !!panel.querySelector('.userMain__content .soundList__item, .userMain__content .paging-eof, .userMain__content .emptyNetworkPage, .userMain__content [class*="empty" i]');
        }
        if (panel.querySelector('.fullHero, .profileHeader, .searchList__item, .mixedSelectionModule, .soundList__item, .trackItem, .l-listen-wrapper, .tileGallery, .badgeList__item, .userBadgeListItem')) return true;
        const frame = webiFrame();
        return !!frame && !frame.classList.contains('sc-hidden') && frame.contentWindow.location.pathname.replace(/\/$/, '') === '/n' + currentPath();
    };

    const finishPageNav = () => {
        const nav = pageNav;
        if (!nav || nav.leaving) return;
        nav.leaving = true;
        nav.ghost.classList.add('sc-leave');
        setTimeout(() => {
            nav.ghost.remove();
            navFrozen = false;
            cleanDOM(); // page classes for the new page are applied while nothing is visible
            // song pages are drawn by us after an API call: give that a moment so the panel slides in complete
            const waitUntil = Date.now() + 1200;
            const reveal = () => {
                const frame = webiFrame();
                const songPending = frame && !frame.classList.contains('sc-hidden') && currentPath().split('/').filter(Boolean).length === 2 &&
                    !document.body.classList.contains('sc-track') && !document.body.classList.contains('sc-track-native');
                if (songPending && Date.now() < waitUntil) { setTimeout(reveal, 80); return; }
                const app = scrollArea();
                if (app) app.classList.remove('sc-page-pending', 'sc-list-pending');
                if (pageNav === nav) pageNav = null;
            };
            setTimeout(reveal, 30); // a timer, not requestAnimationFrame: that never fires in a background tab
        }, 190);
    };

    const tickPageNav = () => {
        const nav = pageNav;
        if (!nav || nav.leaving) return;
        const now = Date.now();
        const here = location.pathname + location.search;
        if (!nav.changedAt) {
            if (here !== nav.from) {
                nav.changedAt = now;
                navFrozen = true;
                const app = scrollArea();
                if (app && nav.listOnly) app.classList.add('sc-list-pending');
                else if (app) { app.classList.add('sc-page-pending'); app.scrollTop = 0; if (PHONE) window.scrollTo(0, 0); nav.ghost.style.top = '0px'; }
            } else if (now - nav.startedAt > 900) {
                dropGhost(); // the click did not lead anywhere
            }
            return;
        }
        const waited = now - nav.changedAt;
        if ((waited > 200 && pageLooksReady()) || waited > 3000) finishPageNav();
    };

    const setupPageTransitions = () => {
        if (document.body.dataset.scPageNav) return;
        document.body.dataset.scPageNav = '1';
        // capture phase: runs before SoundCloud's router reacts to the click
        document.addEventListener('click', (e) => {
            if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            const link = e.target.closest && e.target.closest('a[href]');
            if (!link || link.target === '_blank' || link.hasAttribute('download') || link.getAttribute('role') === 'button') return;
            const raw = link.getAttribute('href');
            if (!raw || raw.startsWith('#')) return;
            let url;
            try { url = new URL(raw, location.href); } catch (err) { return; }
            if (url.origin !== location.origin) return;
            if (url.pathname + url.search === location.pathname + location.search) return;
            if (document.body.classList.contains('sc-lyf-open')) return;
            const listOnly = isProfileTabSwitch(url);
            if (listOnly) keepScrollPath = url.pathname;
            startPageNav(listOnly);
        }, true);
        setInterval(tickPageNav, 60);
    };

    /* ---------- Player bar "On hover": pointer zone ----------
       The bar opens when the pointer is anywhere near the bottom centre of the window, not only when it
       touches the small capsule, and closes a moment after the pointer leaves. */
    const setupBarZone = () => {
        if (document.body.dataset.scBarZone) return;
        document.body.dataset.scBarZone = '1';
        let closeTimer = null;
        const open = (on) => {
            if (on) {
                if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
                document.body.classList.add('sc-bar-open');
            } else if (!closeTimer && document.body.classList.contains('sc-bar-open')) {
                closeTimer = setTimeout(() => { closeTimer = null; document.body.classList.remove('sc-bar-open'); }, 450);
            }
        };
        document.addEventListener('mousemove', (e) => {
            if (!e.isTrusted) return; // our own seek / volume events are not the user's pointer
            if (document.body.dataset.lyfBar !== 'hover') return;
            const halfWidth = Math.min(520, window.innerWidth * 0.48); // a bit wider than the bar itself
            const nearBottom = e.clientY > window.innerHeight - 100; // about the height of the open bar
            const nearCentre = Math.abs(e.clientX - window.innerWidth / 2) < halfWidth;
            open(nearBottom && nearCentre);
        }, { passive: true });
        document.addEventListener('mouseleave', () => open(false));
    };

    /* ---------- Small notice at the bottom of the screen ---------- */
    const showToast = (text, isError) => {
        let toast = document.getElementById('sc-toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'sc-toast';
            document.body.appendChild(toast);
        }
        toast.textContent = text;
        toast.classList.toggle('sc-error', !!isError);
        toast.classList.add('sc-show');
        clearTimeout(toast._timer);
        toast._timer = setTimeout(() => toast.classList.remove('sc-show'), isError ? 6000 : 2500);
    };

    /* ---------- Drag tracks into a new order (your own playlists) ----------
       In reorder mode, dragging rows only rearranges the page. "Save order" then sends the new order with the
       same request SoundCloud's "Edit playlist > Tracks" screen sends: the playlist's full list of track ids.
       Safety: the current list is re-read from SoundCloud just before saving, the new list must contain exactly
       the same tracks, and if SoundCloud's answer has a different number of tracks the old order is put back. */
    const apiWrite = async (method, path, body) => {
        const hydration = pageHydration();
        const client = Array.isArray(hydration) && hydration.find(item => item && item.hydratable === 'apiClient' && item.data);
        const token = oauthToken();
        if (!client || !token) throw new Error('You need to be signed in to SoundCloud.');
        const headers = sessionHeaders({ Authorization: `OAuth ${token}`, 'Content-Type': 'application/json' });
        const res = await fetch(`https://api-v2.soundcloud.com${path}?client_id=${client.data.id}`, {
            method,
            headers,
            body: JSON.stringify(body)
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            const error = new Error(`SoundCloud refused the request (${res.status}).`);
            error.status = res.status;
            error.captcha = /captcha|datadome/i.test(text); // its anti-bot layer wants a human check
            throw error;
        }
        return res.json().catch(() => ({}));
    };

    const rowTrackPath = (li) => {
        const title = li && li.querySelector('.trackItem__trackTitle');
        return title ? (title.getAttribute('href') || '').split('?')[0] : null;
    };

    const renumberRows = (list) => {
        list.querySelectorAll('li').forEach((li, i) => {
            const number = li.querySelector('.trackItem__number');
            if (!number) return;
            const leaf = number.querySelector('.trackItem__separator') || number;
            if (leaf.textContent.trim() !== String(i + 1)) leaf.textContent = String(i + 1);
        });
    };

    // Reorder mode: "Reorder" makes the rows draggable; drags only rearrange the page. Nothing is sent to
    // SoundCloud until "Save order", which sends the whole new order in a single request.
    const reorder = { on: false, path: null, snapshot: [], dirty: false, saving: false };

    const reorderList = () => document.querySelector(`${PAGE} .listenDetails__trackList`);

    const setReorderMode = (on) => {
        const list = reorderList();
        reorder.on = on;
        reorder.dirty = false;
        reorder.path = on ? currentPath() : null;
        reorder.snapshot = on && list ? [...list.querySelectorAll('li')] : [];
        document.body.classList.toggle('sc-reordering', on);
        if (list) list.querySelectorAll('li').forEach((li) => { li.draggable = on && !!li.querySelector('.trackItem'); });
        refreshReorderBar();
    };

    const refreshReorderBar = () => {
        const bar = document.getElementById('sc-reorder-bar');
        if (!bar) return;
        bar.classList.toggle('sc-on', reorder.on);
        bar.querySelector('.sc-reorder-save').disabled = !reorder.dirty || reorder.saving;
        bar.querySelector('.sc-reorder-save').textContent = reorder.saving ? 'Saving…' : 'Save order';
    };

    const cancelReorder = () => {
        const list = reorderList();
        const parent = list && list.querySelector('li') && list.querySelector('li').parentNode;
        // put every row back where it was when Reorder was pressed
        if (parent) reorder.snapshot.forEach((li) => { if (li.isConnected) parent.appendChild(li); });
        if (list) renumberRows(list);
        setReorderMode(false);
    };

    const putWithRetry = async (path, body) => {
        for (let attempt = 0; ; attempt++) {
            try { return await apiWrite('PUT', path, body); }
            catch (e) {
                // SoundCloud sometimes refuses a write (403) and accepts the same one a few seconds later
                if (e.status !== 403 || attempt >= 2) throw e;
                showToast('SoundCloud is busy, trying again…');
                await new Promise(resolve => setTimeout(resolve, 3500 * (attempt + 1)));
            }
        }
    };

    const saveReorder = async () => {
        const list = reorderList();
        const data = playlistCache.get(currentPath());
        if (!list || !data || typeof data.then === 'function' || reorder.saving) return;
        reorder.saving = true;
        refreshReorderBar();
        try {
            // rows on the page are the first N tracks of the playlist, in their new order
            const pageIds = [...list.querySelectorAll('li')].filter(li => li.querySelector('.trackItem')).map(li => data.ids.get(rowTrackPath(li)));
            if (pageIds.some(id => !id)) throw new Error('Some rows could not be matched to tracks, so nothing was changed. Reload and try again.');

            const fresh = await api(`/playlists/${data.playlist.id}`);
            const before = (fresh.tracks || []).map(t => t.id);
            // only proceed with the complete list, otherwise saving would drop tracks
            if (!before.length || before.length !== fresh.track_count) throw new Error('Could not read the full track list, so nothing was changed.');
            const head = before.slice(0, pageIds.length);
            const sameSet = head.length === pageIds.length && new Set(pageIds).size === pageIds.length && head.every(id => pageIds.includes(id));
            if (!sameSet) throw new Error('This playlist changed somewhere else. Reload the page and try again.');

            const order = pageIds.concat(before.slice(pageIds.length));
            if (order.join(',') === before.join(',')) { showToast('Order unchanged'); setReorderMode(false); reorder.saving = false; refreshReorderBar(); return; }

            await putWithRetry(`/playlists/${data.playlist.id}`, { playlist: { tracks: order } });
            // SoundCloud's reply does not include the tracks, so read the playlist back to confirm
            await new Promise(resolve => setTimeout(resolve, 800));
            const check = await api(`/playlists/${data.playlist.id}`);
            const savedIds = (check.tracks || []).map(t => t.id);
            if (savedIds.length !== before.length) {
                await new Promise(resolve => setTimeout(resolve, 3500));
                await putWithRetry(`/playlists/${data.playlist.id}`, { playlist: { tracks: before } });
                throw new Error('SoundCloud came back with a different number of tracks, so the old order was restored.');
            }
            if (savedIds.join(',') !== order.join(',')) throw new Error('SoundCloud did not apply the new order. Nothing was lost; try Save again in a moment.');
            showToast('Playlist order saved');
            reorder.saving = false;
            setReorderMode(false);
            return;
        } catch (e) {
            const text = e.captcha
                ? 'SoundCloud wants to check you are human before it accepts changes. Like or add a track once using its own buttons, then press Save order again.'
                : String((e && e.message) || e);
            showToast(text, true);
        }
        reorder.saving = false;
        refreshReorderBar();
    };

    // toolbar above the track list on playlists you own
    const ensureReorderBar = (list) => {
        if (list.querySelector('#sc-reorder-bar')) return;
        const bar = document.createElement('div');
        bar.id = 'sc-reorder-bar';
        bar.innerHTML = `
            <span class="sc-reorder-hint">Drag tracks into the order you want, then save.</span>
            <button type="button" class="sc-reorder-start">${strokeIcon('<path d="M7 4v16"/><path d="m3 8 4-4 4 4"/><path d="M17 20V4"/><path d="m21 16-4 4-4-4"/>')}<span>Reorder</span></button>
            <button type="button" class="sc-reorder-cancel">Cancel</button>
            <button type="button" class="sc-reorder-save">Save order</button>
        `;
        bar.querySelector('.sc-reorder-start').addEventListener('click', () => setReorderMode(true));
        bar.querySelector('.sc-reorder-cancel').addEventListener('click', cancelReorder);
        bar.querySelector('.sc-reorder-save').addEventListener('click', saveReorder);
        list.prepend(bar);
        refreshReorderBar();
    };

    /* ---------- Remove a track from your own playlist (its "..." menu) ----------
       Sends the same request as SoundCloud's "Edit playlist > Tracks" screen: the playlist's full list of
       track ids, minus the one removed. Safety as in Save order: the list is re-read from SoundCloud first,
       and if SoundCloud's answer doesn't have exactly one track fewer, the old list is put back. */
    const ownPlaylistData = () => {
        const data = playlistCache.get(currentPath());
        const me = meData();
        return data && typeof data.then !== 'function' && me && data.playlist.user_id === me.id ? data : null;
    };

    const removeFromPlaylist = async (li) => {
        const data = ownPlaylistData();
        const list = reorderList();
        if (!data || !list || !li.isConnected) return;
        if (reorder.on || reorder.saving) { showToast('Finish reordering first.', true); return; }
        const path = rowTrackPath(li);
        const id = data.ids.get(path);
        const name = (li.querySelector('.trackItem__trackTitle') || {}).textContent || 'this track';
        if (!id) { showToast('This row could not be matched to a track, so nothing was changed. Reload and try again.', true); return; }
        if (!window.confirm(`Remove "${name.trim()}" from this playlist?`)) return;
        li.classList.add('sc-removing');
        try {
            const fresh = await api(`/playlists/${data.playlist.id}`);
            const before = (fresh.tracks || []).map(t => t.id);
            if (!before.length || before.length !== fresh.track_count) throw new Error('Could not read the full track list, so nothing was changed.');
            // the row's own position when it matches (the same track can be in a playlist twice)
            const rows = [...list.querySelectorAll('li')].filter(row => row.querySelector('.trackItem'));
            let at = rows.indexOf(li);
            if (before[at] !== id) at = before.indexOf(id);
            if (at < 0) throw new Error('That track is no longer in this playlist. Reload the page.');
            const after = before.slice(0, at).concat(before.slice(at + 1));

            await putWithRetry(`/playlists/${data.playlist.id}`, { playlist: { tracks: after } });
            await new Promise(resolve => setTimeout(resolve, 800));
            const check = await api(`/playlists/${data.playlist.id}`);
            const savedIds = (check.tracks || []).map(t => t.id);
            if (savedIds.length !== after.length) {
                await new Promise(resolve => setTimeout(resolve, 3500));
                await putWithRetry(`/playlists/${data.playlist.id}`, { playlist: { tracks: before } });
                throw new Error('SoundCloud came back with a different number of tracks, so the playlist was put back as it was.');
            }
            li.remove();
            renumberRows(list);
            showToast('Removed from playlist');
        } catch (e) {
            li.classList.remove('sc-removing');
            showToast(e.captcha
                ? 'SoundCloud wants to check you are human before it accepts changes. Like or add a track once using its own buttons, then try again.'
                : String((e && e.message) || e), true);
        }
    };

    // adds "Remove from playlist" to a row's "..." menu, on playlists you own
    const setupRemoveFromPlaylist = () => {
        if (document.body.dataset.scRemoveItem) return;
        document.body.dataset.scRemoveItem = '1';
        document.addEventListener('click', (e) => {
            const more = e.target.closest && e.target.closest('.sc-button-more');
            const li = more && more.closest(`${PAGE} .listenDetails__trackList li`);
            if (!li || !ownPlaylistData()) return;
            // SoundCloud builds the menu just after the click, at the end of the page
            let tries = 0;
            const attach = () => {
                const menuId = more.getAttribute('aria-owns');
                const menu = menuId && document.getElementById(menuId);
                const group = menu && [...menu.querySelectorAll('.moreActions__group')].pop();
                if (!group) { if (++tries < 20) setTimeout(attach, 50); return; }
                if (group.querySelector('.sc-remove-from-playlist')) return;
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'sc-remove-from-playlist sc-button moreActions__button sc-button-medium sc-button-tertiary';
                button.title = button.ariaLabel = 'Remove from playlist';
                button.innerHTML = '<div><svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M6 1.5h4V3h4v1.5H2V3h4V1.5zM3.5 5.5H5l.6 8h4.8l.6-8h1.5l-.7 9.5H4.2l-.7-9.5z" fill="currentColor"/></svg></div><span class="sc-button-label">Remove from playlist</span>';
                button.addEventListener('click', (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    if (more.isConnected && more.getAttribute('aria-owns') === menuId && document.getElementById(menuId)) more.click(); // close the menu
                    removeFromPlaylist(li);
                });
                group.appendChild(button);
            };
            setTimeout(attach, 0);
        }, true);
    };

    // A click on a track row plays that track. On the row that is already playing, SoundCloud treats a
    // click anywhere on it as "pause"; only the actual play / pause button (or Space) should do that.
    const setupPauseGuard = () => {
        if (document.body.dataset.scPauseGuard) return;
        document.body.dataset.scPauseGuard = '1';
        document.addEventListener('click', (e) => {
            if (!e.target.closest) return;
            const row = e.target.closest('.trackItem.active');
            if (!row || !document.querySelector('.playControls__play.playing')) return;
            if (e.target.closest('.trackItem__play, .sc-button, button, a[href]')) return; // real controls and links still work
            e.preventDefault();
            e.stopPropagation();
        }, true);
    };

    const setupTrackReorder = () => {
        if (document.body.dataset.scReorder) return;
        document.body.dataset.scReorder = '1';
        let dragging = null;
        const rowOf = (target) => {
            if (!reorder.on || reorder.saving) return null;
            const li = target && target.closest && target.closest('.listenDetails__trackList li');
            return li && li.draggable ? li : null;
        };
        const clearMarks = () => document.querySelectorAll('.sc-drop-before, .sc-drop-after').forEach(el => el.classList.remove('sc-drop-before', 'sc-drop-after'));

        document.addEventListener('dragstart', (e) => {
            const li = rowOf(e.target);
            if (!li) return;
            dragging = li;
            li.classList.add('sc-dragging');
            e.dataTransfer.effectAllowed = 'move';
            try { e.dataTransfer.setData('text/plain', rowTrackPath(li) || ''); } catch (err) {}
        }, true);

        document.addEventListener('dragover', (e) => {
            if (!dragging) return;
            const li = rowOf(e.target);
            if (!li || li === dragging) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const rect = li.getBoundingClientRect();
            clearMarks();
            li.classList.add(e.clientY > rect.top + rect.height / 2 ? 'sc-drop-after' : 'sc-drop-before');
        }, true);

        document.addEventListener('drop', (e) => {
            if (!dragging) return;
            const li = rowOf(e.target);
            if (!li || li === dragging) return;
            e.preventDefault();
            e.stopPropagation();
            const rect = li.getBoundingClientRect();
            const after = e.clientY > rect.top + rect.height / 2;
            li.parentNode.insertBefore(dragging, after ? li.nextSibling : li); // page only; saved later
            renumberRows(li.closest('.listenDetails__trackList'));
            reorder.dirty = true;
            refreshReorderBar();
        }, true);

        document.addEventListener('dragend', () => {
            if (dragging) dragging.classList.remove('sc-dragging');
            dragging = null;
            clearMarks();
        }, true);

        // in reorder mode a click on a row should not start playback or open a link
        document.addEventListener('click', (e) => {
            if (!reorder.on) return;
            const row = e.target.closest && e.target.closest('.listenDetails__trackList li');
            if (row) { e.preventDefault(); e.stopPropagation(); }
        }, true);
    };

    /* ---------- Track title cleanup ---------- */
    const sanitizeTrackTitles = () => {
        document.querySelectorAll('.trackItem__trackTitle, .trackItem__title, a.soundTitle__title').forEach((el) => {
            if (el.querySelector('.trackItem__trackTitle')) return;
            const text = (el.innerText || '').trim();
            if (!text || el.dataset.scSanitizedText === text) return;
            const cleaned = cleanTitle(text);

            if (cleaned && cleaned !== text) {
                el.innerText = cleaned;
            }
            // SoundCloud can reuse a row for another track without replacing its title element.
            el.dataset.scSanitizedText = (el.innerText || '').trim();
        });

        // player bar: SoundCloud rewrites this on every track change, so compare instead of flagging
        const badge = document.querySelector('.playbackSoundBadge__titleLink span[aria-hidden="true"]');
        if (badge) {
            const raw = badge.closest('a').getAttribute('title') || badge.textContent;
            const shown = cleanTitle(raw) || raw;
            if (badge.textContent !== shown) badge.textContent = shown;
        }

        document.querySelectorAll('.trackItem__numberWrapper, .trackItem__number').forEach((numEl) => {
            numEl.childNodes.forEach((node) => {
                if (node.nodeType === Node.TEXT_NODE && node.nodeValue.includes('·')) {
                    node.nodeValue = node.nodeValue.replace(/·/g, '').trim();
                }
            });
        });
    };

    /* ---------- Phone layout (see PHONE) ---------- */
    const PHONE_CSS = `
        html.sc-phone {
            --sc-bar-h: calc(52px + env(safe-area-inset-top));
            --sc-tabs-h: calc(56px + env(safe-area-inset-bottom));
            --sc-mini-h: 56px;
            -webkit-text-size-adjust: 100%;
        }

        html.sc-phone body {
            min-width: 0 !important;
        }

        /* top bar: your picture on the left, notifications and settings on the right */
        html.sc-phone #lc-top-bar {
            padding: env(safe-area-inset-top) 12px 0 12px !important;
            background: #121212 !important;
            border-bottom: none !important;
            box-shadow: none !important;
            backdrop-filter: none !important;
            -webkit-backdrop-filter: none !important;
        }

        html.sc-phone #lc-top-bar .sc-top-logo,
        html.sc-phone #lc-top-bar .sc-top-profile-name,
        html.sc-phone #lc-top-bar [data-act="import"],
        html.sc-phone #lc-top-bar a[href="/upload"],
        html.sc-phone #lc-top-bar a[href="/you/library"],
        html.sc-phone .sc-win-controls,
        html.sc-phone #sc-lyrics,
        html.sc-phone .tileGallery__sliderButton {
            display: none !important;
        }

        html.sc-phone #sc-user-profile-img {
            width: 34px !important;
            height: 34px !important;
        }

        /* the search box sits in the top bar, between your picture and the icons */
        html.sc-phone #lc-top-bar .sc-top-search-wrap {
            display: flex !important;
            position: static !important;
            transform: none !important;
            flex: 1 1 auto !important;
            width: auto !important;
            min-width: 0 !important;
            max-width: none !important;
            height: 38px !important;
            margin: 0 4px 0 10px !important;
        }

        html.sc-phone #lc-top-bar .sc-top-search-wrap input {
            min-width: 0 !important;
        }

        html.sc-phone #lc-top-bar .sc-top-nav-right {
            flex: 0 0 auto !important;
            gap: 0 !important;
        }

        html.sc-phone #sc-custom-search-input {
            font-size: 16px !important; /* under 16px Safari zooms the page in on focus */
        }

        /* the page: Safari scrolls the page itself (not a box inside it), which is what lets Safari shrink its
           address bar out of the way while you scroll down */
        html.sc-phone,
        html.sc-phone body {
            overflow: visible !important;
            overflow-x: clip !important;
            height: auto !important;
        }

        html.sc-phone #app {
            position: relative !important;
            top: auto !important;
            left: auto !important;
            right: auto !important;
            bottom: auto !important;
            min-height: 100vh !important;
            overflow: visible !important;
            overflow-x: clip !important;
            border-radius: 0 !important;
            border: none !important;
            box-shadow: none !important;
            padding-top: var(--sc-bar-h) !important;
            padding-bottom: calc(var(--sc-tabs-h) + var(--sc-mini-h) + 24px) !important;
            box-sizing: border-box !important;
        }

        /* (the player's wrapper is also an .l-container: left alone, or the mini player shrinks to its contents) */
        html.sc-phone .l-container:not(.playControls__wrapper),
        html.sc-phone .l-content:not(.playControls__wrapper),
        html.sc-phone .l-main,
        html.sc-phone .l-fluid-fixed .l-main,
        html.sc-phone .l-fixed-fluid .l-main {
            width: auto !important;
            max-width: 100% !important;
            min-width: 0 !important;
            float: none !important;
        }

        /* only the outer panel is padded; the containers inside it add nothing, so rows line up with the title */
        html.sc-phone .l-container:not(.playControls__wrapper):not(.l-container .l-container) {
            padding-left: 16px !important;
            padding-right: 16px !important;
        }

        html.sc-phone body .playControls__wrapper {
            flex: 1 1 auto !important;
            width: 100% !important;
            min-width: 0 !important;
            padding: 0 !important;
        }

        /* rows of tiles scroll sideways with a finger */
        html.sc-phone .tileGallery__slider {
            overflow-x: auto !important;
            scroll-snap-type: x proximity;
            -webkit-overflow-scrolling: touch;
            scrollbar-width: none;
        }

        /* song and playlist pages: the cover centred on top, then the title, the creator, the details and the
           play row, all stacked (the desktop hero puts the text beside the cover, which runs off the screen) */
        html.sc-phone .fullHero {
            --sc-hero-art: min(64vw, 270px);
        }

        html.sc-phone .fullHero__foreground {
            grid-template-columns: auto auto minmax(0, 1fr) !important;
            grid-template-rows: auto auto auto auto 72px !important;
            align-content: start !important;
            min-height: 0 !important;
            padding-top: 4px !important;
        }

        html.sc-phone .fullHero__foreground::before {
            display: none !important;
        }

        html.sc-phone .fullHero__artwork {
            grid-column: 1 / -1 !important;
            grid-row: 1 !important;
            justify-self: center !important;
            width: var(--sc-hero-art) !important;
            height: var(--sc-hero-art) !important;
            margin-bottom: 24px !important;
        }

        html.sc-phone .fullHero .soundTitle__title {
            grid-column: 1 / -1 !important;
            grid-row: 2 !important;
            margin: 0 0 10px 0 !important;
        }

        html.sc-phone .fullHero .soundTitle__title,
        html.sc-phone .fullHero .soundTitle__title span {
            font-size: 26px !important;
            letter-spacing: -0.02em !important;
            line-height: 1.15 !important;
        }

        /* creator: picture and name in white, like Spotify */
        html.sc-phone .fullHero .soundTitle__username {
            grid-column: 1 / -1 !important;
            grid-row: 3 !important;
            margin-bottom: 6px !important;
        }

        html.sc-phone .fullHero .soundTitle__username,
        html.sc-phone .fullHero .soundTitle__username * {
            font-size: 14px !important;
            font-weight: 700 !important;
            color: #ffffff !important;
        }

        html.sc-phone .fullHero__tracksSummary {
            grid-column: 1 !important;
            grid-row: 4 !important;
        }

        html.sc-phone .fullHero__tracksSummary .genericTrackCount::before {
            display: none !important;
        }

        html.sc-phone .fullHero__info {
            grid-column: 2 / -1 !important;
            grid-row: 4 !important;
            justify-self: start !important;
            min-width: 0 !important;
            max-width: 100% !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
        }

        /* playlists: just the song count and length under the creator (no "Updated ...") */
        html.sc-phone .fullHero__foreground:has(.fullHero__tracksSummary .genericTrackCount) .fullHero__info {
            display: none !important;
        }

        html.sc-phone .fullHero__foreground:not(:has(.fullHero__tracksSummary .genericTrackCount)) .fullHero__info {
            grid-column: 1 / -1 !important;
        }

        html.sc-phone .fullHero__foreground:not(:has(.fullHero__tracksSummary .genericTrackCount)) .fullHero__info::before {
            display: none !important;
        }

        /* action row: icons on the left, the big play button on the right */
        html.sc-phone .fullHero .soundTitle__playButton {
            grid-column: 3 !important;
            grid-row: 5 !important;
            justify-self: end !important;
            align-self: center !important;
        }

        html.sc-phone .listenEngagement__footer {
            margin: -72px 68px 4px -8px !important;
            height: 72px !important;
            justify-content: flex-start !important;
        }

        html.sc-phone .listenEngagement__footer .soundStats {
            display: none !important;
        }

        html.sc-phone .listenEngagement__footer .soundActions .sc-button-group {
            gap: 0 !important;
        }

        /* playlists: nothing between the action row and the songs */
        html.sc-phone body:has(.fullHero__tracksSummary .genericTrackCount) .listenEngagement > *:not(.listenEngagement__footer) {
            display: none !important;
        }

        html.sc-phone .listenEngagement,
        html.sc-phone .l-listen-wrapper,
        html.sc-phone .l-about-row,
        html.sc-phone .l-about-main {
            margin-top: 0 !important;
            margin-bottom: 0 !important;
            padding-top: 0 !important;
        }

        html.sc-phone .listenDetails ul,
        html.sc-phone .trackList,
        html.sc-phone .trackList__list,
        html.sc-phone .trackList__item {
            margin-left: 0 !important;
            padding-left: 0 !important;
        }

        /* song rows: cover, title over artist, length (no number, plays or header row; dragging to reorder
           needs a mouse) */
        html.sc-phone .trackItem {
            grid-template-columns: 48px minmax(0, 1fr) auto !important;
            column-gap: 12px !important;
            padding: 6px 0 !important;
            border-bottom: none !important;
            border-radius: 4px !important;
        }

        html.sc-phone .trackItem__image      { grid-column: 1 !important; }
        html.sc-phone .trackItem__content    { grid-column: 2 !important; }
        html.sc-phone .trackItem__additional { grid-column: 3 !important; }

        html.sc-phone .sc-tp-row {
            grid-template-columns: 0 48px minmax(0, 1fr) auto !important;
            column-gap: 12px !important;
            padding: 6px 0 !important;
            border-bottom: none !important;
        }

        html.sc-phone .trackItem__numberWrapper,
        html.sc-phone .trackItem__number,
        html.sc-phone .sc-tp-row .sc-tp-num,
        html.sc-phone .trackItem__play,
        html.sc-phone .sc-tp-head,
        html.sc-phone #sc-reorder-bar {
            display: none !important;
        }

        html.sc-phone .trackItem__image,
        html.sc-phone .trackItem__image img,
        html.sc-phone .trackItem__image .image,
        html.sc-phone .trackItem__image span.sc-artwork,
        html.sc-phone .sc-tp-row > img {
            width: 48px !important;
            height: 48px !important;
        }

        html.sc-phone .trackItem__trackTitle,
        html.sc-phone .sc-tp-row-title {
            font-size: 16px !important;
            color: #ffffff !important;
        }

        html.sc-phone .trackItem.active .trackItem__trackTitle {
            color: var(--sc-accent) !important;
        }

        html.sc-phone .trackItem:hover:not(.active) {
            background: transparent !important; /* a tap leaves :hover stuck on iPhone */
        }

        html.sc-phone .trackItem__additional,
        html.sc-phone .sc-row-right {
            grid-template-columns: 0 0 0 0 0 0 44px !important;
        }

        html.sc-phone .trackItem__additional > *:not(.sc-track-dur),
        html.sc-phone .sc-row-right > *:not(.sc-row-dur) {
            display: none !important;
        }

        /* settings and notifications: a sheet across the width of the screen */
        html.sc-phone #sc-settings,
        html.sc-phone #sc-notes {
            position: fixed !important;
            top: calc(var(--sc-bar-h) + 6px) !important;
            left: 8px !important;
            right: 8px !important;
            width: auto !important;
            max-width: none !important;
            max-height: calc(100dvh - var(--sc-bar-h) - var(--sc-tabs-h) - 20px) !important;
            transform: none !important;
        }

        html.sc-phone #sc-ly-full .sc-lyf-settings {
            top: calc(env(safe-area-inset-top) + 64px) !important;
            left: 8px !important;
            right: 8px !important;
            width: auto !important;
        }



        /* artist pages: picture centred, the name under it */
        html.sc-phone body.sc-artist .l-user-hero {
            padding: 24px 14px 12px 14px !important;
        }

        html.sc-phone body.sc-artist .profileHeaderInfo {
            flex-direction: column !important;
            align-items: center !important;
            gap: 14px !important;
            text-align: center !important;
        }

        html.sc-phone body.sc-artist .profileHeaderInfo__avatar,
        html.sc-phone body.sc-artist .profileHeaderInfo__avatar .image,
        html.sc-phone body.sc-artist .profileHeaderInfo__avatar span.sc-artwork {
            width: 160px !important;
            height: 160px !important;
        }

        html.sc-phone body.sc-artist .profileHeaderInfo__content {
            width: 100% !important;
            padding: 0 !important;
        }

        html.sc-phone body.sc-artist .profileHeaderInfo__userName {
            font-size: 34px !important;
            justify-content: center !important;
            overflow-wrap: anywhere !important;
        }

        html.sc-phone body.sc-artist .l-user-main {
            padding: 0 14px !important;
        }

        html.sc-phone #sc-artist-popular {
            grid-template-columns: minmax(0, 1fr) !important;
            gap: 28px !important;
        }

        html.sc-phone .sc-pop-row {
            grid-template-columns: 18px 48px minmax(0, 1fr) 40px !important;
            gap: 12px !important;
            padding: 6px 4px !important;
            border-bottom: none !important;
        }

        html.sc-phone .sc-pop-row img {
            width: 48px !important;
            height: 48px !important;
        }

        html.sc-phone .sc-pop-plays {
            display: none !important;
        }

        html.sc-phone .sc-pop-title {
            font-size: 15px !important;
            color: #ffffff;
        }

        /* tiles two to a row */
        html.sc-phone body.sc-tiles .userMain__content ul.soundList,
        html.sc-phone body.sc-tiles .userMain__content .soundList > ul,
        html.sc-phone .sc-tp-more {
            grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
            gap: 20px 14px !important;
        }

        /* Your Library tab: the library panel as a screen of its own (under the page layer, which is emptied
           while it shows, so the mini player stays on top) */
        html.sc-phone #lc-left-bar {
            display: none !important;
        }

        html.sc-phone.sc-phone-library #lc-left-bar {
            display: flex !important;
            top: var(--sc-bar-h) !important;
            left: 0 !important;
            right: 0 !important;
            bottom: 0 !important;
            width: auto !important;
            border: none !important;
            border-radius: 0 !important;
            box-shadow: none !important;
            background: #121212 !important;
            padding: 4px 6px calc(var(--sc-tabs-h) + var(--sc-mini-h) + 24px) 6px !important;
            box-sizing: border-box !important;
        }

        html.sc-phone.sc-phone-library #app {
            background: transparent !important;
            backdrop-filter: none !important;
            -webkit-backdrop-filter: none !important;
            pointer-events: none !important;
        }

        html.sc-phone.sc-phone-library #app > *:not(.playControls) {
            visibility: hidden !important; /* not display: none, so the page keeps its scroll position */
        }

        html.sc-phone #lc-left-bar .sc-sidebar-row {
            padding: 6px 8px !important;
            gap: 12px !important;
        }

        html.sc-phone #lc-left-bar .sc-sidebar-icon-box,
        html.sc-phone #lc-left-bar .sc-sidebar-thumb,
        html.sc-phone #lc-left-bar .sc-sidebar-liked-box {
            width: 64px !important;
            height: 64px !important;
            min-width: 64px !important;
            border-radius: 6px;
        }

        html.sc-phone #lc-left-bar .sc-sidebar-thumb.circle {
            border-radius: 50% !important;
        }

        html.sc-phone #lc-left-bar .sc-sidebar-title {
            font-size: 16px !important;
        }

        html.sc-phone #lc-left-bar .sc-sidebar-item-sub {
            font-size: 13px !important;
        }

        /* the mini player: cover, title and artist, like, play; a thin progress line along the bottom */
        html.sc-phone body div.playControls,
        html.sc-phone body div.playControls.g-z-index-control-bar {
            bottom: calc(var(--sc-tabs-h) + 4px) !important;
            height: var(--sc-mini-h) !important;
            display: block !important;
        }

        html.sc-phone body section.playControls__inner {
            left: 8px !important;
            right: 8px !important;
            width: auto !important;
            max-width: none !important;
            height: var(--sc-mini-h) !important;
            transform: none !important;
            opacity: 1 !important;
            visibility: visible !important;
            padding: 0 6px !important;
            border: none !important;
            border-radius: 10px !important;
            background: color-mix(in srgb, var(--sc-accent) 38%, #181818) !important;
            box-shadow: 0 6px 20px rgba(0, 0, 0, 0.5) !important;
            overflow: hidden !important;
        }

        html.sc-phone body .playControls__elements {
            grid-template-columns: auto minmax(0, 1fr) auto auto !important;
            grid-template-rows: var(--sc-mini-h) !important;
            column-gap: 10px !important;
        }

        html.sc-phone body .playControls__elements::before {
            display: none !important;
        }

        html.sc-phone body .playControls__shuffle,
        html.sc-phone body .playControls__prev,
        html.sc-phone body .playControls__next,
        html.sc-phone body .playControls__repeat,
        html.sc-phone body .playbackSoundBadge__showQueue,
        html.sc-phone body .playControls__volume,
        html.sc-phone body .playControls__queue {
            display: none !important;
        }

        /* the badge also holds follow and queue buttons, which took extra columns and pushed play inwards */
        html.sc-phone body .playbackSoundBadge > *:not(.playbackSoundBadge__avatar):not(.playbackSoundBadge__titleContextContainer):not(.playbackSoundBadge__actions),
        html.sc-phone body .playbackSoundBadge__actions > *:not(.playbackSoundBadge__like) {
            display: none !important;
        }

        /* anything else SoundCloud puts in the bar lands in extra columns: those get no width, so play stays at
           the right edge (spacing comes from margins, since column gaps would also be added for them) */
        html.sc-phone body .playControls__elements {
            width: 100% !important;
            grid-auto-columns: 0 !important;
            column-gap: 0 !important;
        }

        html.sc-phone body:not(.sc-lyf-open) .playbackSoundBadge__avatar {
            margin-right: 10px !important;
        }

        html.sc-phone body:not(.sc-lyf-open) .playbackSoundBadge__like {
            margin: 0 6px 0 8px !important;
        }

        html.sc-phone body:not(.sc-lyf-open) .playControls__play {
            margin-right: 4px !important;
        }

        html.sc-phone body .playbackSoundBadge__titleContextContainer,
        html.sc-phone body .playbackSoundBadge__titleContextContainer * {
            align-items: flex-start !important;
            justify-content: flex-start !important;
            text-align: left !important;
        }

        html.sc-phone body .playbackSoundBadge__avatar                { grid-column: 1 !important; grid-row: 1 !important; }
        html.sc-phone body .playbackSoundBadge__titleContextContainer { grid-column: 2 !important; grid-row: 1 !important; }
        html.sc-phone body .playbackSoundBadge__like                  { grid-column: 3 !important; grid-row: 1 !important; }
        html.sc-phone body .playControls__play                        { grid-column: 4 !important; grid-row: 1 !important; }

        html.sc-phone body .playControls .playControls__play.playControl {
            width: 36px !important;
            height: 36px !important;
            min-width: 36px !important;
        }

        html.sc-phone body .playControls__timeline {
            position: absolute !important;
            left: 8px !important;
            right: 8px !important;
            bottom: 0 !important;
            height: 2px !important;
            margin: 0 !important;
            pointer-events: none !important;
        }

        html.sc-phone body .playbackTimeline__timePassed,
        html.sc-phone body .playbackTimeline__duration {
            display: none !important;
        }

        html.sc-phone body .playbackTimeline__progressWrapper {
            height: 2px !important;
            padding: 0 !important;
            margin: 0 !important;
        }

        /* the tab bar */
        #sc-phone-tabs {
            display: none;
        }

        html.sc-phone #sc-phone-tabs {
            display: flex;
            position: fixed;
            left: 0;
            right: 0;
            bottom: 0;
            height: var(--sc-tabs-h);
            padding: 6px 4px env(safe-area-inset-bottom) 4px;
            box-sizing: border-box;
            background: #000000;
            z-index: 1002;
        }

        #sc-phone-tabs button {
            flex: 1 1 0;
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 3px;
            padding: 0;
            border: none;
            background: none;
            color: #a7a7a7;
            font: 600 10.5px "SF Pro Display", "Inter", -apple-system, sans-serif;
            -webkit-tap-highlight-color: transparent;
        }

        #sc-phone-tabs button.sc-on {
            color: #ffffff;
        }

        #sc-phone-tabs svg {
            width: 25px;
            height: 25px;
        }

        /* Now Playing (the fullscreen lyrics, opened from the mini player or the Lyrics tab): cover, title and
           artist on top, the lyrics, then the full controls */
        html.sc-phone body.sc-lyf-open #sc-phone-tabs {
            display: none !important;
        }

        html.sc-phone body.sc-lyf-open div.playControls,
        html.sc-phone body.sc-lyf-open div.playControls.g-z-index-control-bar {
            bottom: calc(env(safe-area-inset-bottom) + 10px) !important;
            height: 92px !important;
        }

        html.sc-phone body.sc-lyf-open section.playControls__inner {
            height: 92px !important;
            background: rgba(0, 0, 0, 0.3) !important;
            box-shadow: none !important;
            border-radius: 16px !important;
            padding: 0 14px !important;
        }

        html.sc-phone body.sc-lyf-open .playControls__elements {
            grid-template-columns: minmax(0, 1fr) auto auto auto auto auto minmax(0, 1fr) !important;
            grid-template-rows: 24px 60px !important;
            column-gap: 18px !important;
        }

        html.sc-phone body.sc-lyf-open .playbackSoundBadge__avatar,
        html.sc-phone body.sc-lyf-open .playbackSoundBadge__titleContextContainer,
        html.sc-phone body.sc-lyf-open .playbackSoundBadge__like {
            display: none !important;
        }

        html.sc-phone body.sc-lyf-open .playControls__shuffle,
        html.sc-phone body.sc-lyf-open .playControls__prev,
        html.sc-phone body.sc-lyf-open .playControls__next,
        html.sc-phone body.sc-lyf-open .playControls__repeat {
            display: flex !important;
        }

        html.sc-phone body.sc-lyf-open .playControls__shuffle { grid-column: 2 !important; grid-row: 2 !important; }
        html.sc-phone body.sc-lyf-open .playControls__prev    { grid-column: 3 !important; grid-row: 2 !important; }
        html.sc-phone body.sc-lyf-open .playControls__play    { grid-column: 4 !important; grid-row: 2 !important; }
        html.sc-phone body.sc-lyf-open .playControls__next    { grid-column: 5 !important; grid-row: 2 !important; }
        html.sc-phone body.sc-lyf-open .playControls__repeat  { grid-column: 6 !important; grid-row: 2 !important; }

        html.sc-phone body.sc-lyf-open .playControls .playControls__play.playControl {
            width: 54px !important;
            height: 54px !important;
            min-width: 54px !important;
        }

        html.sc-phone body.sc-lyf-open .playControls__timeline {
            position: relative !important;
            left: auto !important;
            right: auto !important;
            bottom: auto !important;
            grid-column: 1 / -1 !important;
            grid-row: 1 !important;
            height: auto !important;
            pointer-events: auto !important;
        }

        html.sc-phone body.sc-lyf-open .playbackTimeline__progressWrapper {
            height: 4px !important;
        }

        html.sc-phone .sc-lyf-vol {
            display: none !important;
        }

        html.sc-phone .sc-lyf-top {
            top: calc(env(safe-area-inset-top) + 6px) !important;
        }

        html.sc-phone body .sc-lyf-stage {
            inset: 0 0 calc(env(safe-area-inset-bottom) + 116px) 0 !important;
            display: flex !important;
            flex-direction: column !important;
            align-items: stretch !important;
            gap: 14px !important;
            padding: calc(env(safe-area-inset-top) + 58px) 22px 0 22px !important;
        }

        html.sc-phone .sc-lyf-art {
            justify-self: auto !important;
            width: auto !important;
            max-width: none !important;
            display: grid !important;
            grid-template-columns: 64px minmax(0, 1fr) !important;
            column-gap: 14px !important;
            align-items: center !important;
            flex: none !important;
        }

        html.sc-phone .sc-lyf-cover {
            grid-row: 1 / 3;
        }

        html.sc-phone .sc-lyf-cover img {
            border-radius: 6px !important;
            box-shadow: 0 6px 18px rgba(0, 0, 0, 0.5) !important;
        }

        html.sc-phone .sc-lyf-title {
            margin-top: 0 !important;
            font-size: 19px !important;
            align-self: end;
            text-align: left !important;
        }

        html.sc-phone .sc-lyf-artist {
            margin-top: 2px !important;
            font-size: 14px !important;
            align-self: start;
            text-align: left !important;
        }

        html.sc-phone .sc-lyf-lyrics {
            flex: 1 1 auto !important;
            height: auto !important;
        }

        html.sc-phone .sc-lyf-lyrics .sc-ly-scroll {
            padding: 30% 60px 50% 60px !important; /* the sides stay 60px: the scroll area reaches 60px past the text (glow room) */
        }

        html.sc-phone .sc-lyf-lyrics .sc-ly-line {
            font-size: calc(27px * var(--lyf-lyric)) !important;
            margin-bottom: 16px !important;
        }
    `;

    const phoneIcon = (d, filled) => `<svg viewBox="0 0 24 24" fill="${filled ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="${filled ? 0 : 2}" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
    let phoneView = null;          // null (the page), 'search' or 'library'
    let phonePath = location.pathname;

    const applyPhoneView = () => {
        const html = document.documentElement;
        html.classList.toggle('sc-phone-search', phoneView === 'search');
        html.classList.toggle('sc-phone-library', phoneView === 'library');
        const tabs = document.getElementById('sc-phone-tabs');
        if (!tabs) return;
        const path = location.pathname;
        const on = phoneView || (path === '/' || path === '/discover' ? 'home' : '');
        tabs.querySelectorAll('button').forEach(b => b.classList.toggle('sc-on', b.dataset.tab === on));
    };

    const setupPhone = () => {
        if (!PHONE) return;
        const leftBar = document.getElementById('lc-left-bar');
        if (leftBar) leftBar.classList.add('expanded'); // the library screen always shows names and filters
        // a new page closes the library screen, and the search box unless it is the search results
        if (location.pathname !== phonePath) {
            phonePath = location.pathname;
            if (phoneView === 'library' || (phoneView === 'search' && !phonePath.startsWith('/search'))) phoneView = null;
            if (phonePath.startsWith('/search')) phoneView = 'search';
            applyPhoneView();
        }
        if (document.getElementById('sc-phone-tabs')) return;

        addStyle(PHONE_CSS);
        const tabs = document.createElement('nav');
        tabs.id = 'sc-phone-tabs';
        tabs.innerHTML = `
            <button type="button" data-tab="home">${phoneIcon('<path d="M12.5 3.25a1 1 0 0 0-1 0l-7.5 4.5a1 1 0 0 0-.5.86V20a1 1 0 0 0 1 1h5v-6h5v6h5a1 1 0 0 0 1-1V8.61a1 1 0 0 0-.5-.86z"/>', true)}<span>Home</span></button>
            <button type="button" data-tab="library">${phoneIcon('<path d="M4 4v16"/><path d="M8.5 6v14"/><path d="M13 6v14"/><path d="m16.5 6 4 14"/>')}<span>Your Library</span></button>
            <button type="button" data-tab="lyrics">${phoneIcon('<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>')}<span>Lyrics</span></button>
        `;
        document.body.appendChild(tabs);
        tabs.addEventListener('click', (e) => {
            const tab = e.target.closest('button');
            if (!tab) return;
            if (tab.dataset.tab === 'home') {
                phoneView = null;
                if (location.pathname === '/discover') window.scrollTo({ top: 0, behavior: 'smooth' });
                else navigate('/discover');
            } else if (tab.dataset.tab === 'search') {
                phoneView = phoneView === 'search' && !location.pathname.startsWith('/search') ? null : 'search';
                if (phoneView) setTimeout(() => { const input = document.getElementById('sc-custom-search-input'); if (input) input.focus(); }, 50);
            } else if (tab.dataset.tab === 'library') {
                phoneView = phoneView === 'library' ? null : 'library';
            } else if (tab.dataset.tab === 'lyrics') {
                openLyricsFull();
                return;
            }
            applyPhoneView();
        });
        // a library row opens its page (the screen closes when the page changes, see above)
        if (leftBar) leftBar.addEventListener('click', (e) => {
            if (e.target.closest('a[href]') && phoneView === 'library') { phoneView = null; applyPhoneView(); }
        });
        // tapping the mini player's cover or title opens Now Playing instead of the song's page
        document.addEventListener('click', (e) => {
            if (document.body.classList.contains('sc-lyf-open')) return;
            const badge = e.target.closest && e.target.closest('.playControls .playbackSoundBadge__avatar, .playControls .playbackSoundBadge__titleContextContainer');
            if (!badge) return;
            e.preventDefault();
            e.stopPropagation();
            openLyricsFull();
        }, true);
        applyPhoneView();
    };

    /* ---------- Main DOM pass ---------- */
    const HIDE_SELECTOR = 'header[role="banner"], .banner.m-promotion, .l-product-banners, .announcements, .profileHeaderWrapper__stickyHeader, .dropbar, .l-sidebar-right, .userMain__header, .profileHeaderWrapper, .profileHeaderBackground, .backgroundGradient, .profileHeader__chooserWrapper, .headerImageEditChooser, .bannerLinksButton, .l-about-left, .listen__sidebar, .sidebarHeader, .playControls__bg, .playControls_bg, .playControls__bgWrapper, .playControls__panel, .playControlsPanel, .playControls__castControl';

    const cleanDOM = () => {
        // Hide instead of .remove(): SoundCloud is React-managed and breaks when its nodes vanish
        document.querySelectorAll(HIDE_SELECTOR).forEach(el => {
            el.style.setProperty('display', 'none', 'important');
        });

        // A normal release may have mounted its older topbar milliseconds
        // before the dev loader finishes. Replace that one stale frame once so
        // the local markup (cart placement, logo, and premium actions) is what
        // the preview actually displays.
        const staleTopbar = document.getElementById('lc-top-bar');
        if (staleTopbar && !staleTopbar.querySelector('.sc-top-cart')) staleTopbar.remove();
        if (!document.getElementById('lc-top-bar')) {
            const topBar = document.createElement('div');
            topBar.id = 'lc-top-bar';
            topBar.innerHTML = `
                <div class="sc-top-left">
                    <a href="/discover" class="sc-top-logo" title="SoundCloud home" aria-label="SoundCloud home"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="#fff"/><path d="M6.1 9.7c1.7-1.1 3.5-1.6 5.6-1.6 2.4 0 4.6.7 6.4 2.1M6.1 12.2c1.6-.9 3.5-1.3 5.5-1.3 2.1 0 4 .5 5.7 1.5M6.1 14.7c1.5-.7 3.2-1 5.1-1 1.9 0 3.6.4 5.2 1.1" fill="none" stroke="#111" stroke-width="1.45" stroke-linecap="round"/></svg></a>
                    <button type="button" class="sc-top-more" title="More">•••</button>
                    <div class="sc-top-history"><button type="button" class="sc-top-history-btn" data-nav="back" title="Back">‹</button><button type="button" class="sc-top-history-btn" data-nav="forward" title="Forward">›</button></div>
                    <button type="button" class="sc-top-tool" title="Shop">${strokeIcon('<circle cx="9" cy="20" r="1.5"/><circle cx="18" cy="20" r="1.5"/><path d="M3 4h2l2.2 10.2a2 2 0 0 0 2 1.6h7.9a2 2 0 0 0 1.9-1.4L21 8H6"/>')}</button>
                    <button type="button" class="sc-top-tool" title="Music">${strokeIcon('<path d="M9 18V5l10-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="16" cy="16" r="3"/>')}</button>
                </div>
                <div class="sc-top-center">
                    <a href="/discover" class="sc-top-home" title="Home"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 11 9-8 9 8"/><path d="M5 10v10h14V10"/><path d="M9 20v-6h6v6"/></svg></a>
                    <div class="sc-top-search-wrap">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#b3b3b3" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
                    <input type="text" id="sc-custom-search-input" placeholder="What do you want to play?" />
                </div>
                </div>
                <div class="sc-top-nav-right">
                    <a class="sc-top-premium" href="/settings" title="Explore Premium">Explore Premium</a>
                    <a class="sc-top-install" href="/download" title="Install App">Install App</a>
                    <button type="button" class="sc-top-icon" data-act="import" title="Import music from another app">${strokeIcon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>')}</button>
                    <a class="sc-top-icon" href="/upload" title="Upload a track">${strokeIcon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>')}</a>
                    <button type="button" class="sc-top-icon sc-note-bell" data-act="notes" title="Notifications">${strokeIcon('<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>')}<span class="sc-note-badge"></span></button>
                    <a class="sc-top-icon" href="/you/library" title="Library">${strokeIcon('<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>')}</a>
                    <button type="button" class="sc-top-icon" data-act="settings" title="Settings">${strokeIcon('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>')}</button>
                </div>
            `;
            document.body.appendChild(topBar);
            // Spotify keeps the store/cart control beside the search field.
            // Reparent the existing action so it participates in the centered
            // control group instead of remaining in the hidden left cluster.
            const shop = topBar.querySelector('.sc-top-left .sc-top-tool[title="Shop"]');
            const center = topBar.querySelector('.sc-top-center');
            if (shop && center) {
                shop.classList.add('sc-top-cart');
                center.appendChild(shop);
            }
            const profile = document.createElement('a');
            profile.href = '/signin';
            profile.className = 'sc-top-profile-btn';
            profile.title = 'Profile';
            profile.innerHTML = '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==" alt="" id="sc-user-profile-img" /><span class="sc-top-profile-name">Sign in</span>';
            topBar.querySelector('.sc-top-nav-right').appendChild(profile);
            const friends = document.createElement('button');
            friends.type = 'button';
            friends.className = 'sc-top-icon sc-top-friends';
            friends.title = 'Friends';
            friends.setAttribute('aria-label', 'Friends');
            friends.innerHTML = strokeIcon('<circle cx="9" cy="8" r="3"/><path d="M3 20c0-4 2-6 6-6s6 2 6 6"/><path d="M16 11c3 0 5 2 5 5M16 5.5a2.5 2.5 0 0 1 0 5"/>');
            topBar.querySelector('.sc-top-nav-right').insertBefore(friends, profile);
            topBar.querySelector('[data-nav="back"]').addEventListener('click', () => window.history.back());
            topBar.querySelector('[data-nav="forward"]').addEventListener('click', () => window.history.forward());
            topBar.querySelector('[data-act="import"]').addEventListener('click', openImportDialog);
            topBar.querySelector('[data-act="settings"]').addEventListener('click', () => toggleAppearanceMenu());
            topBar.querySelector('[data-act="notes"]').addEventListener('click', () => toggleNotes());
            renderNoteBadge();

            // in the LiquidCloud app the bar is the window's title bar: minimise / maximise / close
            if (W.__liquidApp && W.__liquid && W.__liquid.window) {
                const line = (d) => `<svg viewBox="0 0 11 11" fill="none" stroke="currentColor" stroke-width="1" vector-effect="non-scaling-stroke">${d}</svg>`;
                const controls = document.createElement('div');
                controls.className = 'sc-win-controls';
                controls.innerHTML = `
                    <button type="button" class="sc-win-btn" data-win="minimize" title="Minimise">${line('<line x1="0" y1="5.5" x2="11" y2="5.5"/>')}</button>
                    <button type="button" class="sc-win-btn" data-win="maximize" title="Maximise">
                        <span class="sc-win-maximize">${line('<rect x="0.5" y="0.5" width="10" height="10"/>')}</span>
                        <span class="sc-win-restore">${line('<rect x="0.5" y="2.5" width="8" height="8"/><polyline points="2.5,2.5 2.5,0.5 10.5,0.5 10.5,8.5 8.5,8.5"/>')}</span>
                    </button>
                    <button type="button" class="sc-win-btn sc-win-close" data-win="close" title="Close"><svg viewBox="0 0 11 11" fill="none" stroke="currentColor" stroke-width="1.1"><line x1="0.5" y1="0.5" x2="10.5" y2="10.5"/><line x1="10.5" y1="0.5" x2="0.5" y2="10.5"/></svg></button>`;
                controls.querySelectorAll('[data-win]').forEach(b => b.addEventListener('click', () => W.__liquid.window(b.dataset.win)));
                topBar.appendChild(controls);
            }

            const searchInput = document.getElementById('sc-custom-search-input');
            searchInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && searchInput.value.trim() !== '') {
                    navigate(`/search?q=${encodeURIComponent(searchInput.value.trim())}`);
                }
            });
        }

        // Migrate an already-mounted older topbar as well. This makes the
        // settings entry appear even when the release build created the frame
        // before the dev build refreshed its stylesheet.
        const topSettingsHost = document.querySelector('#lc-top-bar .sc-top-nav-right');
        if (topSettingsHost) {
            let topSettings = topSettingsHost.querySelector('[data-act="settings"]');
            if (!topSettings) {
                topSettings = document.createElement('button');
                topSettings.type = 'button';
                topSettings.className = 'sc-top-icon';
                topSettings.dataset.act = 'settings';
                topSettings.title = 'Settings';
                topSettings.innerHTML = strokeIcon('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>');
                topSettingsHost.insertBefore(topSettings, topSettingsHost.querySelector('.sc-top-profile-btn') || null);
            }
            topSettings.style.setProperty('display', 'flex', 'important');
            if (!topSettings.dataset.lcBound) {
                topSettings.addEventListener('click', () => toggleAppearanceMenu());
                topSettings.dataset.lcBound = '1';
            }
        }
        if (!pageWindow.__LIQUIDCLOUD_APPEARANCE_CLICK_BOUND__) {
            window.addEventListener('click', (event) => {
                const button = event.target?.closest?.('#lc-top-bar [data-act="settings"]');
                if (!button) return;
                event.preventDefault();
                event.stopImmediatePropagation();
                toggleAppearanceMenu();
            }, true);
            pageWindow.__LIQUIDCLOUD_APPEARANCE_CLICK_BOUND__ = true;
        }

        if (!document.getElementById('lc-left-bar')) {
            const leftBar = document.createElement('div');
            leftBar.id = 'lc-left-bar';
            leftBar.innerHTML = `
                <div class="sc-lib-head">
                    <button type="button" class="sc-lib-toggle" id="sc-lib-toggle-row" title="Your Library">
                        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m16 6 4 14"></path><path d="M12 6v14"></path><path d="M8 8v12"></path><path d="M4 4v16"></path></svg>
                        <span>Your Library</span>
                    </button>
                    <a class="sc-lib-create" href="/you/sets" title="Create playlist">
                        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
                        <span>Create</span>
                    </a>
                </div>
                <div class="sc-lib-chips">
                    <button type="button" data-filter="playlist">Playlists</button>
                    <button type="button" data-filter="artist">Artists</button>
                </div>
                <div class="sc-lib-tools" aria-label="Library view controls">
                    <button type="button" class="sc-lib-search" title="Search library">${strokeIcon('<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>')}</button>
                    <span class="sc-lib-recents">Recents</span>
                    <button type="button" class="sc-lib-sort" title="Change library sort">${strokeIcon('<path d="M4 6h16M4 12h16M4 18h10"/>')}</button>
                </div>
                <a class="sc-sidebar-row" href="/you/likes" data-type="playlist">
                    <div class="sc-sidebar-icon-box">
                        <div class="sc-sidebar-liked-box">
                            <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
                        </div>
                    </div>
                    <div class="sc-sidebar-text-wrap">
                        <div class="sc-sidebar-title">Liked Songs</div>
                        <div class="sc-sidebar-item-sub" id="sc-lib-liked-sub">Playlist</div>
                    </div>
                </a>
                <div id="sc-sidebar-dynamic-container"></div>
            `;

            document.body.appendChild(leftBar);

            const toggleRow = document.getElementById('sc-lib-toggle-row');
            const setExpanded = (on) => {
                leftBar.classList.toggle('expanded', on);
                document.body.classList.toggle('sc-sidebar-is-expanded', on);
            };
            // remember whether the library was left open
            // LiquidMusic's reference layout keeps the library panel open; users can still collapse it.
            let wasExpanded = innerWidth >= 1400;
            try { const saved = localStorage.getItem('sc-lib-expanded'); if (saved !== null) wasExpanded = saved === '1'; } catch {}
            // In a split/mobile-width viewport Spotify uses the compact rail;
            // don't leave the library in an expanded state with its text merely
            // hidden by responsive CSS.
            const compact = matchMedia('(max-width:1000px)');
            const syncLibrary = () => setExpanded(wasExpanded && (!compact.matches || PHONE));
            syncLibrary();
            compact.addEventListener('change', syncLibrary);
            if (!PHONE) {
                document.body.dataset.lcSplit = '';
                const grip = document.createElement('div');
                grip.id = 'lc-library-grip'; grip.tabIndex = 0;
                grip.setAttribute('role','separator'); grip.setAttribute('aria-label','Resize library');
                grip.setAttribute('aria-controls',leftBar.id); grip.setAttribute('aria-orientation','vertical');
                const restore = localStorage.getItem('lc-library-width');
                if (+restore >= 184) document.body.style.setProperty('--lc-library-request', Math.min(500,+restore) + 'px');
                const adjust = width => {
                    wasExpanded = width >= 140;
                    setExpanded(wasExpanded);
                    if (wasExpanded) document.body.style.setProperty('--lc-library-request', Math.max(184,Math.min(width,500)) + 'px');
                };
                const save = () => {
                    localStorage.setItem('sc-lib-expanded',wasExpanded ? '1' : '0');
                    if (wasExpanded) localStorage.setItem('lc-library-width',String(leftBar.offsetWidth));
                };
                let startX, startWidth;
                grip.onpointerdown = e => {
                    if (e.button !== 0) return;
                    startX=e.clientX; startWidth=leftBar.offsetWidth;
                    grip.setPointerCapture(e.pointerId); e.preventDefault();
                };
                grip.onpointermove = e => { if(grip.hasPointerCapture(e.pointerId)) adjust(startWidth + e.clientX - startX); };
                grip.onlostpointercapture = save;
                grip.onkeydown = e => {
                    if (!['ArrowLeft','ArrowRight'].includes(e.key)) return;
                    e.preventDefault(); adjust(e.key === 'ArrowRight' ? Math.max(184,leftBar.offsetWidth+16) : (leftBar.offsetWidth<=184 ? 72 : leftBar.offsetWidth-16)); save();
                };
                new ResizeObserver(() => grip.setAttribute('aria-valuenow',String(leftBar.offsetWidth))).observe(leftBar);
                document.body.append(grip);
            }
            toggleRow.addEventListener('click', () => {
                const on = !leftBar.classList.contains('expanded');
                wasExpanded = on;
                setExpanded(on);
                try { localStorage.setItem('sc-lib-expanded', on ? '1' : '0'); } catch (e) {}
            });

            leftBar.querySelector('.sc-lib-create').addEventListener('click', (e) => {
                e.preventDefault();
                openCreatePlaylistDialog();
            });

            // filter chips: click to show only that kind, click again to clear
            leftBar.querySelectorAll('.sc-lib-chips button').forEach((chip) => chip.addEventListener('click', () => {
                if (leftBar.dataset.filter === chip.dataset.filter) delete leftBar.dataset.filter;
                else leftBar.dataset.filter = chip.dataset.filter;
            }));

            loadLibraryData(document.getElementById('sc-sidebar-dynamic-container')).catch(() => {});
        }

        setupPhone();
        updateProfileBadge();
        updateBackground();
        sanitizeTrackTitles();
        markReleaseYears();
        setupScrollArea();
        setupPageTransitions();
        setupBarZone();
        setupPauseGuard();
        setupTrackReorder();
        setupRemoveFromPlaylist();
        setupListening();
        setupPlaylistSweep();
        resetScrollOnNavigate();
        setupVolume();
        setupMixerUI();
        setupShelfArrows();
        moveSearchFooter();
        updateArtistPage();
        updatePlaylistPage();
        updateTrackPage();
        runPendingAutoplay();
    };

    cleanDOM();
    applyLyfSettings();

    let timeout = null;
    const observer = new MutationObserver(() => {
        if (timeout) clearTimeout(timeout);
        timeout = setTimeout(cleanDOM, 100);
    });
    observer.observe(document.body, { childList: true, subtree: true });

    // SoundCloud fills and reuses playlist rows after the initial DOM pass. The broad
    // page observer above debounces while other UI keeps changing, so title cleanup
    // needs its own bounded pass that cannot be postponed indefinitely.
    let titleSweepPending = false;
    const titleObserver = new MutationObserver((records) => {
        const touchesTitle = records.some((record) => {
            const target = record.target.nodeType === Node.ELEMENT_NODE ? record.target : record.target.parentElement;
            if (target?.closest?.('.trackItem__trackTitle, .trackItem__title, a.soundTitle__title')) return true;
            return [...record.addedNodes].some(node => node.nodeType === Node.ELEMENT_NODE &&
                (node.matches?.('.trackItem__trackTitle, .trackItem__title, .trackItem') ||
                    node.querySelector?.('.trackItem__trackTitle, .trackItem__title')));
        });
        if (!touchesTitle || titleSweepPending) return;
        titleSweepPending = true;
        setTimeout(() => { titleSweepPending = false; sanitizeTrackTitles(); }, 120);
    });
    titleObserver.observe(document.body, { childList: true, characterData: true, subtree: true });

    // The song page depends on state the observer cannot see (the iframe's own document, playback state)
    setInterval(() => {
        setupVolume();
        setupMixerUI();
        updateTrackPage();
        runPendingAutoplay();
        syncVolume();
        // The playback badge is rebuilt by SoundCloud without a reliable
        // document-level event. Re-sample it so the artwork backdrop and
        // accent follow a song change in real time instead of only after a
        // reload. showCover/updateAccent both deduplicate unchanged artwork.
        updateBackground();
    }, 400);

    setInterval(updateLyrics, 80);
    setTimeout(checkNotes, 4000);
    setInterval(checkNotes, 120000);
    setInterval(syncDesktopLyrics, 100);
    requestAnimationFrame(animateLyricWords);
    }
})();
