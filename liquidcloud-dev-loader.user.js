// ==UserScript==
// @name         LiquidCloud Dev Loader
// @namespace    https://github.com/Cagiest/LiquidCloud
// @version      1.0.5
// @description  Development loader for the current LiquidCloud userscript build.
// @updateURL    http://127.0.0.1:8765/liquidcloud-dev-loader.user.js
// @downloadURL  http://127.0.0.1:8765/liquidcloud-dev-loader.user.js
// @match        https://soundcloud.com/*
// @match        https://open.spotify.com/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      raw.githubusercontent.com
// @connect      127.0.0.1
// @connect      localhost
// ==/UserScript==

(function () {
    'use strict';

    // Pin the loader to the verified build commit. GitHub's branch endpoint can
    // remain CDN-cached after a push, while an immutable commit URL updates immediately.
    const SOURCE = 'http://127.0.0.1:8765/liquidcloud.user.js';
    const FLAG = '__LIQUIDCLOUD_DEV_LOADER__';

    const load = () => {
        if (window[FLAG]) return;
        window[FLAG] = true;
        const url = `${SOURCE}?dev=${Date.now()}`;
        GM_xmlhttpRequest({
            method: 'GET',
            url,
            onload(response) {
                if (response.status < 200 || response.status >= 300) {
                    console.error('[LiquidCloud Dev Loader] HTTP', response.status);
                    window[FLAG] = false;
                    return;
                }
                // Run the fetched build in Tampermonkey's sandbox so its GM_* APIs,
                // storage and cross-origin request helpers remain available. Injecting
                // a <script> tag would move it into SoundCloud's page context and make
                // those APIs disappear, leaving the native site unchanged.
                // If an older standalone LiquidCloud script ran first, release its
                // page singleton so the local dev build can take over this refresh.
                try {
                    unsafeWindow.__LIQUIDCLOUD_ACTIVE__ = false;
                    unsafeWindow.__LIQUIDCLOUD_DEV_FORCE__ = true;
                } catch (e) {}
                // Declare the force flag in the same eval scope as the fetched
                // source. A window property is not reliably visible from the
                // userscript sandbox's indirect-eval scope.
                try {
                    eval(`var __LIQUIDCLOUD_DEV_FORCE__ = true;\n${response.responseText}\n//# sourceURL=${url}`);
                    console.info('[LiquidCloud Dev Loader] loaded', url);
                    // The force flag is only for this eval. Clear the shared
                    // page marker so the installed release script yields to
                    // the active local build on the same reload.
                    try { unsafeWindow.__LIQUIDCLOUD_DEV_FORCE__ = false; } catch (e) {}
                } catch (error) {
                    console.error('[LiquidCloud Dev Loader] eval failed', error);
                    try {
                        GM_xmlhttpRequest({ method: 'GET', url: `http://127.0.0.1:8765/__liquidcloud_eval_error?message=${encodeURIComponent(String(error))}` });
                    } catch (e) {}
                }
            },
            onerror(error) {
                console.error('[LiquidCloud Dev Loader] request failed', error);
                window[FLAG] = false;
            }
        });
    };

    GM_registerMenuCommand('Reload LiquidCloud dev build', () => {
        window[FLAG] = false;
        load();
    });

    load();
})();
