// ============================================================
// embed-proxy — Thin Stealth Embed Proxy for Hprime Mobile
// ============================================================
// Philosophy: Proxy ONLY the initial embed page load.
// - Spoofs headers so providers see a clean browser, not a mobile app.
// - Strips X-Frame-Options / CSP frame-ancestors so WebView can render it.
// - ZERO URL rewriting inside the HTML — player JS/HLS/API all flow
//   directly from the device to the provider CDN as normal.
// ============================================================

// ── Rotating fake referrer pool (same concept as mobile app) ────────────────
// Each entry = a believable streaming site identity: referer + origin + matching UA
const REFERRER_POOL = [
    { referer: 'https://streamz.net/',    origin: 'https://streamz.net',    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
    { referer: 'https://flizz.io/',       origin: 'https://flizz.io',       ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36' },
    { referer: 'https://hflix.cc/',       origin: 'https://hflix.cc',       ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0' },
    { referer: 'https://streammaza.tv/',  origin: 'https://streammaza.tv',  ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
    { referer: 'https://pfiz.net/',       origin: 'https://pfiz.net',       ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36' },
    { referer: 'https://cinestream.app/', origin: 'https://cinestream.app', ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.4; rv:125.0) Gecko/20100101 Firefox/125.0' },
    { referer: 'https://watchflix.to/',   origin: 'https://watchflix.to',   ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
    { referer: 'https://flixter.cc/',     origin: 'https://flixter.cc',     ua: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:124.0) Gecko/20100101 Firefox/124.0' },
    { referer: 'https://cinezone.to/',    origin: 'https://cinezone.to',    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:124.0) Gecko/20100101 Firefox/124.0' },
    { referer: 'https://sflix.pro/',      origin: 'https://sflix.pro',      ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36' },
    { referer: 'https://bflix.gs/',       origin: 'https://bflix.gs',       ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
    { referer: 'https://fmoviesz.to/',    origin: 'https://fmoviesz.to',    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:123.0) Gecko/20100101 Firefox/123.0' },
    { referer: 'https://netfilm.app/',    origin: 'https://netfilm.app',    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
    { referer: 'https://cinehub.top/',    origin: 'https://cinehub.top',    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:122.0) Gecko/20100101 Firefox/122.0' },
    { referer: 'https://movieorca.com/',  origin: 'https://movieorca.com',  ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36' },
    { referer: 'https://hdtoday.so/',     origin: 'https://hdtoday.so',     ua: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:123.0) Gecko/20100101 Firefox/123.0' },
    { referer: 'https://myflixer.rs/',    origin: 'https://myflixer.rs',    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
    { referer: 'https://vidsrc.icu/',     origin: 'https://vidsrc.icu',     ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36' },
    { referer: 'https://aniwave.to/',     origin: 'https://aniwave.to',     ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.3; rv:125.0) Gecko/20100101 Firefox/125.0' },
    { referer: 'https://ridomovies.tv/',  origin: 'https://ridomovies.tv',  ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.0; rv:124.0) Gecko/20100101 Firefox/124.0' },
];

function pickFakeReferer() {
    return REFERRER_POOL[Math.floor(Math.random() * REFERRER_POOL.length)];
}

// Build a random-ish IP that looks like a residential address (not a datacenter range)
function randomResidentialIp(): string {
    // Common residential ISP ranges (Comcast, AT&T, BT, etc.)
    const ranges = [
        [75, 76], [76, 77], [98, 99], [108, 109],   // Comcast
        [12, 13], [70, 71], [99, 100],               // AT&T
        [86, 87], [92, 93], [94, 95],                // BT / EE
        [182, 183], [202, 203], [117, 118],           // APAC residential
        [49, 50], [151, 152], [178, 179],             // EU residential
    ];
    const range = ranges[Math.floor(Math.random() * ranges.length)];
    const first = range[0] + Math.floor(Math.random() * (range[1] - range[0]));
    const b = Math.floor(Math.random() * 256);
    const c = Math.floor(Math.random() * 256);
    const d = Math.floor(Math.random() * 254) + 1;
    return `${first}.${b}.${c}.${d}`;
}

// ============================================================
// PROVIDER CONFIG — add new providers here, nothing else changes
// ============================================================
type MediaType = 'movie' | 'tv';

interface ProviderConfig {
    buildUrl: (id: string, type: MediaType, season?: string, episode?: string) => string;
    referer: string;
    origin: string;
}

const PROVIDERS: Record<string, ProviderConfig> = {
    peachify: {
        buildUrl: (id, type, season, episode) => {
            if (type === 'movie') return `https://peachify.top/embed/movie/${id}?autoPlay=true&accent=e50914&cast=hide&pip=hide`;
            return `https://peachify.top/embed/tv/${id}/${season}/${episode}?autoPlay=true&accent=e50914&cast=hide&pip=hide`;
        },
        referer: 'https://peachify.top/',
        origin: 'https://peachify.top',
    },
    embedmaster: {
        buildUrl: (id, type, season, episode) => {
            if (type === 'movie') return `https://embedmaster.link/movie/${id}`;
            return `https://embedmaster.link/tv/${id}/${season}/${episode}`;
        },
        referer: 'https://embedmaster.link/',
        origin: 'https://embedmaster.link',
    },
    vidapi: {
        buildUrl: (id, type, season, episode) => {
            if (type === 'movie') return `https://vaplayer.ru/embed/movie/${id}?primaryColor=%23e50914&lang=en`;
            return `https://vaplayer.ru/embed/tv/${id}/${season}/${episode}?primaryColor=%23e50914&lang=en`;
        },
        referer: 'https://vaplayer.ru/',
        origin: 'https://vaplayer.ru',
    },
};

// ============================================================
// CORS headers — allow WebView and web app to access the worker
// ============================================================
const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type',
};

function corsResponse(body: string | null, status: number, extra: Record<string, string> = {}): Response {
    return new Response(body, {
        status,
        headers: { ...CORS, 'Content-Type': 'application/json', ...extra },
    });
}

// ============================================================
// MAIN WORKER
// ============================================================
export default {
    async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);

        // Health check
        if (url.pathname === '/health') {
            return corsResponse(JSON.stringify({ ok: true, providers: Object.keys(PROVIDERS) }), 200);
        }

        // CORS preflight
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: CORS });
        }

        // Only GET/HEAD allowed
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            return corsResponse(JSON.stringify({ error: 'Method not allowed' }), 405);
        }

        // ── Parse params ──────────────────────────────────────────
        // Usage: GET /proxy?provider=peachify&type=movie&id=293660
        //        GET /proxy?provider=vidapi&type=tv&id=1399&season=1&episode=1
        if (url.pathname !== '/proxy') {
            return corsResponse(JSON.stringify({
                error: 'Not found. Use /proxy?provider=<name>&type=movie|tv&id=<tmdbId>[&season=N&episode=N]',
                available_providers: Object.keys(PROVIDERS),
            }), 404);
        }

        const provider = url.searchParams.get('provider')?.toLowerCase();
        const type = url.searchParams.get('type') as MediaType | null;
        const id = url.searchParams.get('id');
        const season = url.searchParams.get('season') ?? undefined;
        const episode = url.searchParams.get('episode') ?? undefined;

        // Validate
        if (!provider || !PROVIDERS[provider]) {
            return corsResponse(JSON.stringify({
                error: `Unknown provider "${provider}". Use one of: ${Object.keys(PROVIDERS).join(', ')}`,
            }), 400);
        }
        if (!type || !['movie', 'tv'].includes(type)) {
            return corsResponse(JSON.stringify({ error: 'type must be "movie" or "tv"' }), 400);
        }
        if (!id) {
            return corsResponse(JSON.stringify({ error: 'id is required (TMDB or IMDB)' }), 400);
        }
        if (type === 'tv' && (!season || !episode)) {
            return corsResponse(JSON.stringify({ error: 'season and episode are required for type=tv' }), 400);
        }

        // ── Build upstream URL ─────────────────────────────────────
        const cfg = PROVIDERS[provider];
        const targetUrl = cfg.buildUrl(id, type, season, episode);

        // ── Stealth request headers ────────────────────────────────
        const fake = pickFakeReferer();
        const fakeIp = randomResidentialIp();
        const proxyHeaders = new Headers({
            'User-Agent':               fake.ua,
            'Accept':                   'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
            'Accept-Language':          'en-US,en;q=0.9',
            'Accept-Encoding':          'gzip, deflate, br',
            'Referer':                  fake.referer,
            'Origin':                   fake.origin,
            'Sec-Fetch-Dest':           'iframe',
            'Sec-Fetch-Mode':           'navigate',
            'Sec-Fetch-Site':           'cross-site',
            'Upgrade-Insecure-Requests':'1',
            'X-Forwarded-For':          fakeIp,
            'X-Real-IP':                fakeIp,
            'True-Client-IP':           fakeIp,
        });

        // ── Fetch from provider ────────────────────────────────────
        let upstreamRes: Response;
        try {
            upstreamRes = await fetch(targetUrl, {
                method: 'GET',
                headers: proxyHeaders,
                redirect: 'follow',
            });
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : 'Unknown fetch error';
            return corsResponse(JSON.stringify({ error: `Failed to reach provider: ${msg}`, provider, targetUrl }), 502);
        }

        // ── Build response headers ─────────────────────────────────
        const resHeaders = new Headers(upstreamRes.headers);

        // THE KEY MOVE: strip framing protections so WebView can embed this
        resHeaders.delete('x-frame-options');
        resHeaders.delete('content-security-policy');
        resHeaders.delete('content-security-policy-report-only');
        resHeaders.delete('x-content-type-options');

        // Apply CORS so the WebView and web app can load it
        Object.entries(CORS).forEach(([k, v]) => resHeaders.set(k, v));

        // No caching — always fresh embed pages
        resHeaders.set('Cache-Control', 'no-store');

        // Expose which upstream was actually hit (useful for debugging)
        resHeaders.set('X-Proxy-Provider', provider);
        resHeaders.set('X-Proxy-Target', targetUrl);

        // ── Stream body — minimal injection for origin-sensitive players ──
        // Peachify's player JS uses relative URLs (fetch('/api/...'), src='/player/...')
        // which break when served from our worker domain.
        // Fix: inject a single <base href> tag pointing back to the provider origin.
        // This is the ONLY HTML modification we make. No URL rewriting.
        const contentType = upstreamRes.headers.get('content-type') ?? '';
        const providerOrigin = new URL(targetUrl).origin;
        const needsBaseTag = contentType.includes('text/html') && providerOrigin !== 'https://vaplayer.ru';

        if (needsBaseTag) {
            let html = await upstreamRes.text();
            const baseTag = `<base href="${providerOrigin}/">`;
            // Inject right after <head> or at the very top
            if (html.includes('<head>')) {
                html = html.replace('<head>', `<head>${baseTag}`);
            } else if (html.includes('<HEAD>')) {
                html = html.replace('<HEAD>', `<HEAD>${baseTag}`);
            } else {
                html = baseTag + html;
            }
            resHeaders.set('Content-Type', contentType);
            return new Response(html, { status: upstreamRes.status, headers: resHeaders });
        }

        // VidAPI and others: stream body directly, no modification
        return new Response(upstreamRes.body, {
            status: upstreamRes.status,
            headers: resHeaders,
        });
    },
};
