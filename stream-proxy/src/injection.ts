export const getInjectedScript = (baseDomain: string, provider: string = 'vidnest') => {
    return `
<style>
/* Hide internal player duplicate fullscreen buttons across all streaming engines */
#ButtonFullscreen,
[class*="FullscreenButton"],
[class*="fullscreen-button"],
[class*="Fullscreen-button"],
[data-media-tooltip*="fullscreen" i],
pjsdiv,
button[title="Fullscreen"],
button[title="Full screen"],
button[aria-label*="Full screen" i],
button[aria-label*="Fullscreen" i],
.lucide-maximize,
.iconify--solar,
.vjs-fullscreen-control,
.jw-icon-fullscreen,
[data-plyr="fullscreen"],
.shaka-fullscreen-button,
.art-control-fullscreen,
.dplayer-full-icon,
.vds-fullscreen-button {
    display: none !important;
    visibility: hidden !important;
    opacity: 0 !important;
    pointer-events: none !important;
}
</style>
<script>
(function() {
    // ============================================
    // 0. ENVIRONMENT SPOOFING (Early Execution)
    // ============================================
    
    // 0a. Block console.clear() - Absolute Lock
    try {
        Object.defineProperty(window.console, 'clear', {
            value: function() { console.warn('🛡️ V1b3 Proxy: [SECURE] console.clear() neutralized.'); },
            writable: false,
            configurable: false
        });
    } catch(e) { console.warn('Proxy: Console lock failed'); }

    // 0b. SPA Routing Fix (Surgical)
    // Strip the proxy param from the URL instantly so React Router doesn't crash
    try {
        if (window.location.search.indexOf('provider=') !== -1) {
            var url = new URL(window.location.href);
            url.searchParams.delete('provider');
            window.history.replaceState(null, '', url.toString());
        }
    } catch(e) {}

    // 0c. document.domain stealth fix
    try {
        var originalDomain = document.domain;
        Object.defineProperty(document, 'domain', {
            get: function() { return originalDomain; },
            set: function() { return originalDomain; }
        });
    } catch(e) {}

    // 0d. Mock common analytics/ad objects (Prevents "Fetching" hangs)
    window.umami = window.umami || { track: function(){}, identify: function(){} };
    window.gtag = window.gtag || function(){};
    window.ga = window.ga || function(){};
    window.dataLayer = window.dataLayer || [];
    window._uxa = window._uxa || [];
    window.fbq = window.fbq || function(){};
    window._hsq = window._hsq || [];
    window.p_sdk = window.p_sdk || { init: function(){} };
    
    // 0e. Mock dynamic script insertion for ads/umami so they don't block the DOM
    var originalAppendChild = Element.prototype.appendChild;
    Element.prototype.appendChild = function() {
        if (arguments[0] && arguments[0].tagName === 'SCRIPT') {
            if (arguments[0].src && (arguments[0].src.includes('umami') || arguments[0].src.includes('ad.'))) {
                console.log('🛡️ V1b3 Proxy: Blocked script injection for', arguments[0].src);
                return arguments[0]; // Pretend it worked
            }
        }
        return originalAppendChild.apply(this, arguments);
    };

    // ============================================
    // 1. NETWORK INTERCEPTOR (Mock blocked scripts)
    // ============================================
    var originalFetch = window.fetch;
    window.fetch = async function(input, init) {
        var url = '';
        try {
            if (typeof input === 'string') { url = input; }
            else if (input instanceof Request) { url = input.url; }
            else if (input && typeof input === 'object' && input.url) { url = input.url; }
        } catch (e) {
            return originalFetch.apply(this, arguments);
        }
        
        // Trap known ad domains or tracking scripts that get blocked by uBlock/Brave
        // Returning 200 OK prevents the player from throwing ERR_BLOCKED_BY_CLIENT
        var blockedDomains = ['ad.', 'tracker.', 'analytics.', 'popunder', 'doubleclick', 'umami'];
        if (blockedDomains.some(domain => url.toLowerCase().includes(domain))) {
            return new Response("/* Ad/Tracker Mocked by V1b3 Proxy */", {
                status: 200,
                headers: { 'Content-Type': 'application/javascript' }
            });
        }

        var fetchInput = input;
        var fetchInit = init;

        // --- CRITICAL UNIVERSAL PROXY OVERRIDE ---
        // Force cross-origin fetches through our Cloudflare Worker to avoid CORS!
        try {
            var urlObj = new URL(url, window.location.origin);
            if (urlObj.hostname !== window.location.hostname && urlObj.protocol.startsWith('http')) {
                var newUrl = window.location.origin + '/https/' + urlObj.hostname + urlObj.pathname + urlObj.search;
                if (typeof input === 'string') {
                    fetchInput = newUrl;
                } else if (typeof Request !== 'undefined' && input instanceof Request) {
                    fetchInput = new Request(newUrl, input);
                } else if (input && typeof input === 'object') {
                    fetchInput = Object.assign({}, input, { url: newUrl });
                }
            }
        } catch(e) {}

        try {
            return await originalFetch.call(this, fetchInput, fetchInit);
        } catch (err) {
            // If the browser natively blocked a fetch we missed, catch it and return empty
            // to stop the React player from completely crashing on unhandled promise rejections.
            console.warn('Proxy caught failing fetch to:', url, err);
            return new Response("{}", { status: 200, headers: { 'Content-Type': 'application/json' }});
        }
    };

    // ============================================
    // 2. XHR INTERCEPTOR
    // ============================================
    var originalXHR = window.XMLHttpRequest;
    window.XMLHttpRequest = function() {
        var xhr = new originalXHR();
        var originalOpen = xhr.open;
        xhr.open = function(method, url) {
            try {
                var urlObj = new URL(url, window.location.origin);
                var blockedDomains = ['ad.', 'tracker.', 'analytics.', 'popunder', 'doubleclick', 'umami'];
                var isBlocked = blockedDomains.some(domain => urlObj.hostname.toLowerCase().includes(domain));

                if (!isBlocked && urlObj.hostname !== window.location.hostname && urlObj.protocol.startsWith('http')) {
                    var newUrl = window.location.origin + '/https://' + urlObj.hostname + urlObj.pathname + urlObj.search;
                    arguments[1] = newUrl;
                }
            } catch(e) {}
            return originalOpen.apply(this, arguments);
        };
        return xhr;
    };

    // ============================================
    // 3. WEB WORKER & ELEMENT SRC INTERCEPTOR (Stealth Proxy)
    // ============================================
    // Intercept Web Workers used by HLS/DASH engines to fetch video segments
    try {
        var OriginalWorker = window.Worker;
        if (OriginalWorker) {
            window.Worker = function(scriptURL, options) {
                try {
                    var urlObj = new URL(scriptURL, window.location.origin);
                    if (urlObj.hostname !== window.location.hostname && urlObj.protocol.startsWith('http')) {
                        scriptURL = window.location.origin + '/https://' + urlObj.hostname + urlObj.pathname + urlObj.search;
                    }
                } catch(e) {}
                return new OriginalWorker(scriptURL, options);
            };
        }
    } catch(e) {}

    // Intercept Worker importScripts
    try {
        if (typeof importScripts === 'function') {
            var origImportScripts = importScripts;
            importScripts = function() {
                var newArgs = Array.prototype.slice.call(arguments).map(function(sUrl) {
                    try {
                        var urlObj = new URL(sUrl, window.location.origin);
                        if (urlObj.hostname !== window.location.hostname && urlObj.protocol.startsWith('http')) {
                            return window.location.origin + '/https://' + urlObj.hostname + urlObj.pathname + urlObj.search;
                        }
                    } catch(e) {}
                    return sUrl;
                });
                return origImportScripts.apply(this, newArgs);
            };
        }
    } catch(e) {}

    // Intercept dynamic script/iframe/source creation & property assignments
    try {
        function wrapSrcProperty(proto) {
            if (!proto) return;
            var desc = Object.getOwnPropertyDescriptor(proto, 'src');
            if (!desc || !desc.set) return;
            var originalSet = desc.set;
            Object.defineProperty(proto, 'src', {
                get: desc.get,
                set: function(val) {
                    if (typeof val === 'string' && val.length > 0) {
                        try {
                            var urlObj = new URL(val, window.location.origin);
                            if (urlObj.hostname !== window.location.hostname && urlObj.protocol.startsWith('http')) {
                                val = window.location.origin + '/https://' + urlObj.hostname + urlObj.pathname + urlObj.search;
                            }
                        } catch(e) {}
                    }
                    return originalSet.call(this, val);
                },
                configurable: true,
                enumerable: true
            });
        }

        wrapSrcProperty(HTMLScriptElement.prototype);
        wrapSrcProperty(HTMLIFrameElement.prototype);
        wrapSrcProperty(HTMLMediaElement.prototype);
        wrapSrcProperty(HTMLSourceElement.prototype);

        var originalCreateElement = document.createElement;
        document.createElement = function(tagName, options) {
            var el = originalCreateElement.call(document, tagName, options);
            var lowerTag = (tagName || '').toLowerCase();
            if (lowerTag === 'script' || lowerTag === 'iframe' || lowerTag === 'source' || lowerTag === 'video') {
                var originalSetAttribute = el.setAttribute;
                el.setAttribute = function(name, value) {
                    if ((name === 'src' || name === 'href') && typeof value === 'string') {
                        try {
                            var urlObj = new URL(value, window.location.origin);
                            if (urlObj.hostname !== window.location.hostname && urlObj.protocol.startsWith('http')) {
                                value = window.location.origin + '/https://' + urlObj.hostname + urlObj.pathname + urlObj.search;
                            }
                        } catch(e) {}
                    }
                    return originalSetAttribute.call(this, name, value);
                };
            }
            return el;
        };
    } catch(e) {}

    // ============================================
    // 3. SAFETY LAYERS
    // ============================================
    
    // Fullscreen Delegation Interceptor
    // Delegates iframe requestFullscreen calls to parent HPRIME window (hprime.xyz).
    // Eliminates browser "press Esc to exit fullscreen" popups displaying provider URLs/domains!
    try {
        function delegateFullscreen() {
            try {
                if (window.parent && window.parent !== window) {
                    var isCurrentlyFullscreen = !!(document.fullscreenElement || (document as any).webkitFullscreenElement);
                    window.parent.postMessage({
                        source: 'hprime_player_shield',
                        type: 'HPRIME_FULLSCREEN_TOGGLE',
                        isFullscreen: !isCurrentlyFullscreen
                    }, '*');
                    return Promise.resolve();
                }
            } catch(err) {}
            return Promise.resolve();
        }

        if (Element.prototype.requestFullscreen) {
            Element.prototype.requestFullscreen = delegateFullscreen;
        }
        if ((Element.prototype as any).webkitRequestFullscreen) {
            (Element.prototype as any).webkitRequestFullscreen = delegateFullscreen;
        }
        if ((Element.prototype as any).msRequestFullscreen) {
            (Element.prototype as any).msRequestFullscreen = delegateFullscreen;
        }
        if (Document.prototype.requestFullscreen) {
            Document.prototype.requestFullscreen = delegateFullscreen;
        }
        if ((Document.prototype as any).webkitRequestFullscreen) {
            (Document.prototype as any).webkitRequestFullscreen = delegateFullscreen;
        }
        try {
            document.requestFullscreen = delegateFullscreen;
        } catch(e) {}
    } catch(e) {}

    // Popup Blocker
    var fakeWindow = {
        document: { write: function(){}, close: function(){} },
        close: function(){},
        focus: function(){},
        blur: function(){},
        closed: false,
        postMessage: function(){},
        location: { href: 'about:blank', replace: function(){} }
    };
    try {
        window.open = function() { return fakeWindow; };
    } catch(e) {}

    // Link Click Blocker (Targeted)
    document.addEventListener('click', function(e) {
        try {
            var link = e.target.tagName === 'A' ? e.target : e.target.closest('a');
            if (link && (link.target === '_blank' || !link.href.includes(location.origin))) {
                console.log('🚫 V1b3 Proxy: Blocked External Nav', link.href);
                e.preventDefault();
                e.stopPropagation();
            }
        } catch(err) {}
    }, true);

    // History API Shim
    try {
        var noop = function(){};
        window.history.replaceState = noop;
        window.history.pushState = noop;
    } catch(e) {}
})();
</script>
`;
};
