// ==UserScript==
// @name         LiquidCloud Dev Loader
// @namespace    https://github.com/Cagiest/LiquidCloud
// @version      1.0.3
// @description  Development loader for the current LiquidCloud userscript build.
// @match        https://soundcloud.com/*
// @match        https://open.spotify.com/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      raw.githubusercontent.com
// ==/UserScript==

(function () {
    'use strict';

    // Pin the loader to the verified build commit. GitHub's branch endpoint can
    // remain CDN-cached after a push, while an immutable commit URL updates immediately.
    const SOURCE = 'https://raw.githubusercontent.com/Cagiest/LiquidCloud/43c7ff5afca42c5f57c44af119c5a09fc46755b0/liquidcloud.user.js';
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
                (0, eval)(`${response.responseText}\n//# sourceURL=${url}`);
                console.info('[LiquidCloud Dev Loader] loaded', url);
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
