import { ExecutionContext } from '@cloudflare/workers-types';
import { getRandomUserAgent } from './user-agents';
import { getInjectedScript } from './injection';

export interface Env {
    // Add KV binding if you want persistent rate limiting
    // RATE_LIMIT_KV?: KVNamespace;
}

// ==========================================
// RATE LIMITING (In-Memory for Edge Runtime)
// ==========================================
const rateLimitMap = new Map<string, { count: number; resetTime: number }>();
const RATE_LIMIT_WINDOW = 60 * 1000; // 1 minute
const RATE_LIMIT_MAX = 60; // 60 requests per minute per IP (reasonable for video streaming)
const COOLDOWN_MS = 30 * 1000; // 30 second cooldown when rate limited

function getClientIP(request: Request): string {
    return request.headers.get('CF-Connecting-IP') ||
        request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
        'unknown';
}

function checkRateLimit(ip: string): { allowed: boolean; remaining: number; resetIn: number } {
    const now = Date.now();
    const record = rateLimitMap.get(ip);

    // Cleanup old entries occasionally
    if (Math.random() < 0.01) {
        for (const [key, value] of rateLimitMap.entries()) {
            if (now > value.resetTime) rateLimitMap.delete(key);


        }
    }

    if (!record || now > record.resetTime) {
        rateLimitMap.set(ip, { count: 1, resetTime: now + RATE_LIMIT_WINDOW });
        return { allowed: true, remaining: RATE_LIMIT_MAX - 1, resetIn: RATE_LIMIT_WINDOW };
    }

    if (record.count >= RATE_LIMIT_MAX) {
        return {
            allowed: false,
            remaining: 0,
            resetIn: Math.max(0, record.resetTime - now + COOLDOWN_MS)
        };
    }

    record.count++;
    return { allowed: true, remaining: RATE_LIMIT_MAX - record.count, resetIn: record.resetTime - now };
}

// ==========================================
// MAIN WORKER
// ==========================================
export default {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
        const url = new URL(request.url);
        const clientIP = getClientIP(request);

        // --- BYPASS CHECK (Admins) ---
        const BYPASS_KEY = 'V1B3_ADMIN_BYPASS_TOKEN_2026';
        const queryKey = url.searchParams.get('admin_key');
        const cookieHeader = request.headers.get('cookie') || '';
        const hasBypassCookie = cookieHeader.includes('_admin_bypass=true');

        const isBypassed = queryKey === BYPASS_KEY || hasBypassCookie;

        // --- 1. BOT & SCRAPER FILTERING ---
        const userAgent = (request.headers.get('user-agent') || '').toLowerCase();
        const blockedScrapingAgents = [
            'python-requests', 'python-urllib', 'curl/', 'wget/', 'httpx/',
            'axios/', 'go-http-client', 'postmanruntime/', 'puppeteer',
            'playwright', 'headlesschrome', 'phantomjs', 'scrapy'
        ];
        if (!isBypassed && blockedScrapingAgents.some(agent => userAgent.includes(agent))) {
            return new Response(JSON.stringify({ error: 'Access denied. Automated scraping is restricted.' }), {
                status: 403,
                headers: { 'Content-Type': 'application/json' }
            });
        }

        // --- 2. STRICT TOP-LEVEL BROWSER NAVIGATION & ORIGIN LOCKING ---
        const origin = request.headers.get('origin') || '';
        const referer = request.headers.get('referer') || '';
        const secFetchDest = (request.headers.get('sec-fetch-dest') || '').toLowerCase();
        const secFetchSite = (request.headers.get('sec-fetch-site') || '').toLowerCase();

        const allowedDomains = ['hprime.xyz', 'app.hprime.xyz', 'localhost'];
        const isAuthorizedDomain = allowedDomains.some(d => origin.includes(d) || referer.includes(d));

        // DIRECT BROWSER NAVIGATION GUARD:
        // Prevents users from copying iframe/proxy URLs out of DevTools and opening them directly in browser address bar.
        // Modern browsers set sec-fetch-dest: document and sec-fetch-site: none for direct address bar navigations.
        if (!isBypassed && (secFetchDest === 'document' || (secFetchSite === 'none' && !referer))) {
            const id = url.searchParams.get('id');
            const type = url.searchParams.get('type') || 'movie';
            const season = url.searchParams.get('season');
            const episode = url.searchParams.get('episode');

            if (id) {
                let targetRedirect = `https://hprime.xyz/?id=${id}&type=${type}`;
                if (season && episode) {
                    targetRedirect += `&season=${season}&episode=${episode}`;
                }
                return Response.redirect(targetRedirect, 302);
            }
            return Response.redirect('https://hprime.xyz', 302);
        }

        if (!isBypassed && origin && !isAuthorizedDomain) {
            return new Response(JSON.stringify({ error: 'Unauthorized origin. Cross-domain streaming disabled.' }), {
                status: 403,
                headers: { 'Content-Type': 'application/json' }
            });
        }

        // --- 3. SHORT-LIVED SIGNED TOKEN EXPIRATION CHECK ---
        const tokenExp = url.searchParams.get('exp');
        if (tokenExp) {
            const expTime = parseInt(tokenExp, 10);
            if (!isNaN(expTime) && Date.now() / 1000 > expTime) {
                return new Response(JSON.stringify({ error: 'Stream playback token has expired.' }), {
                    status: 403,
                    headers: { 'Content-Type': 'application/json' }
                });
            }
        }

        // Is it a static asset path?
        const isNextAsset = url.pathname.startsWith('/_next/');
        const pathEnd = url.pathname.split('?')[0].split('.').pop()?.toLowerCase();
        const isStaticAsset = isNextAsset || ['ts', 'jpg', 'png', 'jpeg', 'gif', 'css', 'js', 'woff', 'woff2', 'svg'].includes(pathEnd || '');

        // --- RATE LIMITING ---
        let rateCheck = { allowed: true, remaining: RATE_LIMIT_MAX, resetIn: 0 };

        if (!isBypassed && !isStaticAsset) {
            rateCheck = checkRateLimit(clientIP);
        } else if (isBypassed) {
            console.log(`Bypassing rate limit for IP: ${clientIP} (Admin)`);
        }

        const rateLimitHeaders = {
            'X-RateLimit-Limit': RATE_LIMIT_MAX.toString(),
            'X-RateLimit-Remaining': (isBypassed || isStaticAsset) ? '9999' : rateCheck.remaining.toString(),
            'X-RateLimit-Reset': Math.ceil((Date.now() + rateCheck.resetIn) / 1000).toString(),
            'X-Admin-Bypass': isBypassed ? 'active' : 'inactive'
        };

        if (!isBypassed && !isStaticAsset && !rateCheck.allowed) {
            return new Response(
                JSON.stringify({
                    error: 'Rate limit exceeded',
                    message: 'Too many requests. Please wait before trying again.',
                    retry_after: Math.ceil(rateCheck.resetIn / 1000),
                    cooldown_seconds: Math.ceil(COOLDOWN_MS / 1000)
                }),
                {
                    status: 429,
                    headers: {
                        ...rateLimitHeaders,
                        'Content-Type': 'application/json',
                        'Retry-After': Math.ceil(rateCheck.resetIn / 1000).toString(),
                        'Access-Control-Allow-Origin': '*'
                    }
                }
            );
        }

        // REJECT Next.js RSC requests - they should NOT be proxied
        if (url.searchParams.has('_rsc')) {
            return new Response('Not a proxy request', { status: 400 });
        }

        let targetUrl = url.searchParams.get('url');

        // Provider detection: query param > cookie > default
        // Dynamic JS chunks loaded by webpack at runtime don't have ?provider=
        // so we fall back to a cookie set during the initial HTML page load.
        // Provider detection: query param > cookie > default
        let rawProvider = url.searchParams.get('provider') || url.searchParams.get('p') || '';
        if (!rawProvider) {
            const cookieHeader = request.headers.get('cookie') || '';
            const match = cookieHeader.match(/_provider=([^;]+)/);
            rawProvider = match ? match[1] : 'p1';
        }

        // Map masked provider codes (p1, p2, p3...) to internal target names
        const PROVIDER_ALIASES: Record<string, string> = {
            p1: 'peachify',
            p2: 'vidlink',
            p3: 'vidsrcpro',
            p4: 'autoembed',
            p5: 'embedmaster',
            p6: 'vidking',
            p7: 'videasy',
            p8: 'smashy',
            p9: 'vidrock',
            p10: '111movies',
            p11: 'vidsrc',
            p12: 'vidnest',
        };

        let provider = PROVIDER_ALIASES[rawProvider] || rawProvider;

        // Force vidnest target, completely ignore any stale vidcore cookies
        if (provider === 'vidcore') provider = 'vidnest';

        const targetBase = provider === 'vidsrc' ? 'https://vidsrc-embed.ru' 
                         : provider === 'vidrock' ? 'https://vidrock.ru' 
                         : provider === '111movies' ? 'https://111movies.net'
                         : provider === 'peachify' ? 'https://peachify.top'
                         : provider === 'vidlink' ? 'https://vidlink.pro'
                         : (provider === 'vidsrcpro' || provider === 'vidsrc.pro') ? 'https://vidsrc.pro'
                         : provider === 'autoembed' ? 'https://player.autoembed.cc'
                         : provider === 'embedmaster' ? 'https://embedmaster.link'
                         : provider === 'vidking' ? 'https://www.vidking.net'
                         : provider === 'videasy' ? 'https://player.videasy.net'
                         : provider === 'smashy' ? 'https://player.smashy.stream'
                         : 'https://vidnest.fun';

        // Translate /proxy requests from mobile/API clients to standard paths for all supported providers
        if (!targetUrl && url.pathname === '/proxy') {
            const type = url.searchParams.get('type') || 'movie';
            const id = url.searchParams.get('id');
            const s = url.searchParams.get('season') || '1';
            const e = url.searchParams.get('episode') || '1';

            if (provider === 'vidsrc') {
                targetUrl = type === 'movie' 
                    ? `https://vidsrc-embed.ru/embed/movie/${id}?autoplay=1` 
                    : `https://vidsrc-embed.ru/embed/tv/${id}/${s}-${e}?autoplay=1&autonext=1`;
            } else if (provider === 'peachify') {
                targetUrl = type === 'movie' 
                    ? `https://peachify.top/embed/movie/${id}?autoPlay=true&accent=e50914&cast=hide&pip=hide` 
                    : `https://peachify.top/embed/tv/${id}/${s}/${e}?autoPlay=true&accent=e50914&cast=hide&pip=hide`;
            } else if (provider === 'vidlink') {
                targetUrl = type === 'movie' 
                    ? `https://vidlink.pro/movie/${id}?autoplay=true&primaryColor=e50914&secondaryColor=170000&iconColor=e50914` 
                    : `https://vidlink.pro/tv/${id}/${s}/${e}?autoplay=true&primaryColor=e50914&secondaryColor=170000&iconColor=e50914&nextbutton=true`;
            } else if (provider === 'vidsrcpro' || provider === 'vidsrc.pro') {
                targetUrl = type === 'movie' 
                    ? `https://vidsrc.pro/embed/movie/${id}` 
                    : `https://vidsrc.pro/embed/tv/${id}/${s}/${e}`;
            } else if (provider === 'autoembed') {
                targetUrl = type === 'movie' 
                    ? `https://player.autoembed.cc/embed/movie/${id}` 
                    : `https://player.autoembed.cc/embed/tv/${id}/${s}/${e}`;
            } else if (provider === 'embedmaster') {
                targetUrl = type === 'movie' 
                    ? `https://embedmaster.link/movie/${id}` 
                    : `https://embedmaster.link/tv/${id}/${s}/${e}`;
            } else if (provider === 'vidking') {
                targetUrl = type === 'movie' 
                    ? `https://www.vidking.net/embed/movie/${id}?autoPlay=true&color=e50914` 
                    : `https://www.vidking.net/embed/tv/${id}/${s}/${e}?autoPlay=true&color=e50914&nextEpisode=true&episodeSelector=true`;
            } else if (provider === 'videasy') {
                targetUrl = type === 'movie' 
                    ? `https://player.videasy.net/movie/${id}?color=e50914&overlay=true` 
                    : `https://player.videasy.net/tv/${id}/${s}/${e}?color=e50914&overlay=true&nextEpisode=true&episodeSelector=true&autoplayNextEpisode=true`;
            } else if (provider === 'smashy') {
                targetUrl = type === 'movie' 
                    ? `https://player.smashy.stream/movie/${id}` 
                    : `https://player.smashy.stream/tv/${id}?s=${s}&e=${e}`;
            } else if (provider === 'vidrock') {
                targetUrl = type === 'movie' 
                    ? `https://vidrock.ru/movie/${id}?autoplay=true&autonext=true&theme=e50914` 
                    : `https://vidrock.ru/tv/${id}/${s}/${e}?autoplay=true&autonext=true&theme=e50914`;
            } else if (provider === '111movies') {
                targetUrl = type === 'movie' 
                    ? `https://111movies.net/movie/${id}` 
                    : `https://111movies.net/tv/${id}/${s}/${e}`;
            } else {
                // Default Vidnest
                targetUrl = type === 'movie' 
                    ? `https://vidnest.fun/movie/${id}` 
                    : `https://vidnest.fun/tv/${id}/${s}/${e}`;
            }
        }

        // FALLBACK: If "url" param is missing, assume it's a relative asset
        if (!targetUrl) {
            // Strip the `provider` search param so we don't break React app routing upstream
            const cleanUrl = new URL(url.toString());
            cleanUrl.searchParams.delete('provider');

            // If the incoming request path actually contains a full URL (e.g. /https://...)
            // which happens if a relative path was constructed badly
            let reqPath = cleanUrl.pathname + cleanUrl.search;

            // Remove the leading slash if the path is actually a full http URL
            if (reqPath.startsWith('/http')) {
                reqPath = reqPath.substring(1);
            }

            if (reqPath.startsWith('http')) {
                targetUrl = reqPath;
            } else {
                targetUrl = `${targetBase}${reqPath}`;
            }
        }
        const corsHeaders = {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
            'Access-Control-Allow-Headers': 'range, content-type',
            'Access-Control-Expose-Headers': 'content-length, content-range, content-type, x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset'
        };

        if (request.method === 'OPTIONS') {
            return new Response(null, { headers: corsHeaders });
        }

        // 3. Prepare Upstream Request
        const proxyHeaders = new Headers();
        const originalHeaders = new Headers(request.headers);

        if (originalHeaders.has('range')) proxyHeaders.set('range', originalHeaders.get('range')!);

        // MUST strip original host header so Cloudflare fetches the targetUrl's host instead of the proxy's host
        for (const [key, value] of originalHeaders.entries()) {
            if (key.toLowerCase() !== 'host') {
                proxyHeaders.set(key, value);
            }
        }

        // STEALTH: Override User-Agent
        proxyHeaders.set('user-agent', getRandomUserAgent());

        // Spoof Referer dynamically
        proxyHeaders.set('Referer', targetBase + '/');

        // HIGH FIDELITY Headers
        proxyHeaders.set('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8');
        proxyHeaders.set('Accept-Language', 'en-US,en;q=0.9');
        proxyHeaders.set('Sec-Fetch-Dest', 'iframe');
        proxyHeaders.set('Sec-Fetch-Mode', 'navigate');
        proxyHeaders.set('Sec-Fetch-Site', 'cross-site');
        proxyHeaders.set('Upgrade-Insecure-Requests', '1');

        // IP SPOOFING to bypass bandwidth limits and ad targeting
        const spoofedIp = `${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`;
        proxyHeaders.set('X-Forwarded-For', spoofedIp);
        proxyHeaders.set('True-Client-IP', spoofedIp);
        proxyHeaders.set('CF-Connecting-IP', spoofedIp);

        try {
            const upstreamResponse = await fetch(targetUrl, {
                method: request.method,
                headers: proxyHeaders,
                redirect: 'follow'
            });

            // 4. Prepare Downstream Response
            const responseHeaders = new Headers(upstreamResponse.headers);

            // SECURITY BYPASS: Strip framing protections universally
            // Essential to allow embedding in our frontend iframe
            responseHeaders.delete('x-frame-options');
            responseHeaders.delete('content-security-policy');
            responseHeaders.delete('x-content-type-options');

            Object.entries(corsHeaders).forEach(([k, v]) => responseHeaders.set(k, v));
            Object.entries(rateLimitHeaders).forEach(([k, v]) => responseHeaders.set(k, v));

            // OPTIMIZATION: Aggressive Caching for Static Assets
            const contentType = responseHeaders.get('content-type') || '';
            const pathEnd = targetUrl.split('?')[0].split('.').pop()?.toLowerCase();
            const isStatic = ['ts', 'jpg', 'png', 'jpeg', 'gif', 'css', 'js', 'woff', 'woff2'].includes(pathEnd || '');

            if (isStatic) {
                // Cache for 1 day
                responseHeaders.set('Cache-Control', 'public, max-age=86400');
            }



            // HANDLE HTML: Inject Fixes & Ad Blockers
            if (contentType.includes('text/html')) {
                let html = await upstreamResponse.text();

                // Base domain for injection scripts
                const baseDomain = targetBase + '/';
                const injectedCode = getInjectedScript(baseDomain, provider);

                // Inject at the very top of <head>
                if (html.includes('<head>')) {
                    html = html.replace('<head>', '<head>' + injectedCode);
                } else {
                    html = injectedCode + html;
                }

                // Set cookies so dynamic chunk requests know which upstream to use and if rate limit is bypassed
                responseHeaders.append('Set-Cookie', `_provider=${provider}; Path=/; SameSite=None; Secure; Max-Age=3600`);
                if (isBypassed) {
                    responseHeaders.append('Set-Cookie', `_admin_bypass=true; Path=/; SameSite=None; Secure; Max-Age=3600`);
                }

                return new Response(html, {
                    status: upstreamResponse.status,
                    headers: responseHeaders
                });
            }

            // HANDLE JAVASCRIPT: Strip Frame-busting Scripts
            if (contentType.includes('javascript') || contentType.includes('application/x-javascript')) {
                let js = await upstreamResponse.text();

                // Replace common frame-busting equality checks with "false"
                js = js.replace(/window\.top\s*!={1,2}\s*window\.self/g, "false");
                js = js.replace(/window\.top\s*!={1,2}\s*self/g, "false");
                js = js.replace(/top\s*!={1,2}\s*self/g, "false");
                js = js.replace(/window\.parent\s*!={1,2}\s*window/g, "false");
                js = js.replace(/parent\s*!={1,2}\s*window/g, "false");

                // Sometimes they do: if(window.top.location !== window.location)
                js = js.replace(/window\.top\.location\s*!={1,2}\s*window\.location/g, "false");
                js = js.replace(/top\.location\s*!={1,2}\s*location/g, "false");

                // Also strip direct assignment framebusting like top.location = self.location
                js = js.replace(/top\.location\s*=/g, "let dummy_location =");
                js = js.replace(/window\.top\.location\s*=/g, "let dummy_location =");

                return new Response(js, {
                    status: upstreamResponse.status,
                    headers: responseHeaders
                });
            }

            // For non-HTML/JS (video segments, images, etc.), stream directly
            return new Response(upstreamResponse.body, {
                status: upstreamResponse.status,
                headers: responseHeaders
            });

        } catch (error: any) {
            return new Response(`Proxy Error: ${error.message}`, {
                status: 502,
                headers: { ...corsHeaders, ...rateLimitHeaders }
            });
        }
    }
};
