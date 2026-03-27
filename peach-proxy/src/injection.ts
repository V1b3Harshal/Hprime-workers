export const getInjectedScript = (baseDomain: string, provider: string = 'peach') => {

    return `
<script>
(function() {
    console.log('⚡️ V1b3 Proxy: Active [${provider}]');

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

    // 0d. Mock common analytics/ad objects
    window.umami = window.umami || { track: function(){}, identify: function(){} };
    window.gtag = window.gtag || function(){};
    window.ga = window.ga || function(){};
    window.dataLayer = window.dataLayer || [];
    window._uxa = window._uxa || [];
    window.fbq = window.fbq || function(){};
    window._hsq = window._hsq || [];
    window.p_sdk = window.p_sdk || { init: function(){} };
    
    // 0e. Mock dynamic script insertion for ads (Tuned for Peachify)
    var originalAppendChild = Element.prototype.appendChild;
    Element.prototype.appendChild = function() {
        if (arguments[0] && arguments[0].tagName === 'SCRIPT') {
            var src = arguments[0].src || '';
            // Peachify generally injects histats or similar sketchy trackers 
            // We explicitly block histats and obvious ad networks, but let their internal player scripts run
            if (src.includes('histats.com') || src.includes('s10.histats') || src.includes('popunder') || src.includes('umami')) {
                console.log('🛡️ V1b3 Proxy: Blocked script injection for', src);
                return arguments[0]; 
            }
        }
        return originalAppendChild.apply(this, arguments);
    };

    // ============================================
    // 1. NETWORK INTERCEPTOR (Mock blockers & Rewrite Alpha Proxies)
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
        
        // Block obvious trackers Peachify might try to fetch
        var blockedDomains = ['histats', 'popunder', 'doubleclick', 'umami', 'analytics'];
        if (blockedDomains.some(domain => url.toLowerCase().includes(domain))) {
            return new Response("/* Ad/Tracker Mocked by V1b3 Proxy */", {
                status: 200,
                headers: { 'Content-Type': 'application/javascript' }
            });
        }

        // --- CRITICAL PEACHIFY PROXY OVERRIDE ---
        // Force all internal provider/playlist fetches to route back through our Cloudflare Worker!
        // This catches /myflixerz/..., /m3u8-proxy, /ts-segment across ANY subdomain (proxy50, proxy69, alpha, etc)
        try {
            var urlObj = new URL(url, window.location.origin);
            if (urlObj.hostname.includes('peachify.top') && urlObj.hostname !== window.location.hostname) {
                var newUrl = window.location.origin + '/https://' + urlObj.hostname + urlObj.pathname + urlObj.search;
                if (typeof input === 'string') {
                    arguments[0] = newUrl;
                } else if (input instanceof Request) {
                    arguments[0] = new Request(newUrl, input);
                } else {
                    input.url = newUrl;
                }
            }
        } catch(e) {}

        try {
            return await originalFetch.apply(this, arguments);
        } catch (err) {
            console.warn('Proxy caught failing fetch to:', url, err);
            return new Response("{}", { status: 200, headers: { 'Content-Type': 'application/json' }});
        }
    };

    // ============================================
    // 1b. XHR INTERCEPTOR (For Axios/Legacy Apps)
    // ============================================
    var originalXHR = window.XMLHttpRequest;
    window.XMLHttpRequest = function() {
        var xhr = new originalXHR();
        var originalOpen = xhr.open;
        xhr.open = function(method, url) {
            try {
                var urlObj = new URL(url, window.location.origin);
                if (urlObj.hostname.includes('peachify.top') && urlObj.hostname !== window.location.hostname) {
                    var newUrl = window.location.origin + '/https://' + urlObj.hostname + urlObj.pathname + urlObj.search;
                    arguments[1] = newUrl;
                }
            } catch(e) {}
            return originalOpen.apply(this, arguments);
        };
        return xhr;
    };

    // ============================================
    // 2. SAFETY LAYERS
    // ============================================
    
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
