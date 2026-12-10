// ==UserScript==
// @name         LiquidCloud Dev Loader
// @namespace    https://github.com/Cagiest/LiquidCloud
// @version      1.0.0
// @description  Development loader for the current LiquidCloud userscript build.
// @match        https://soundcloud.com/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      raw.githubusercontent.com
// ==/UserScript==

(function () {
    'use strict';

    const SOURCE = 'https://raw.githubusercontent.com/Cagiest/LiquidCloud/main/liquidcloud.user.js';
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
                const script = document.createElement('script');
                script.dataset.liquidcloudDev = 'true';
                script.textContent = `${response.responseText}\n//# sourceURL=${url}`;
                (document.head || document.documentElement).appendChild(script);
                script.remove();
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
