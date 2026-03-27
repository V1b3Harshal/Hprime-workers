import { ExecutionContext } from '@cloudflare/workers-types';
import { getRandomUserAgent } from './user-agents';
import { getInjectedScript } from './injection';

export interface Env { }

// ==========================================
// RATE LIMITING (In-Memory for Edge Runtime)
// ==========================================
const rateLimitMap = new Map<string, { count: number; resetTime: number }>();
const RATE_LIMIT_WINDOW = 60 * 1000; // 1 minute
const RATE_LIMIT_MAX = 60; // 60 requests per minute per IP
const COOLDOWN_MS = 30 * 1000; // 30 second cooldown when rate limited

function getClientIP(request: Request): string {
    return request.headers.get('CF-Connecting-IP') ||
        request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
        'unknown';
}

function checkRateLimit(ip: string): { allowed: boolean; remaining: number; resetIn: number } {
    const now = Date.now();
    const record = rateLimitMap.get(ip);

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
// MAIN WORKER (PEACHIFY)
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

        const isNextAsset = url.pathname.startsWith('/_next/');
        const pathEnd = url.pathname.split('?')[0].split('.').pop()?.toLowerCase();
        const isStaticAsset = isNextAsset || ['ts', 'jpg', 'png', 'jpeg', 'gif', 'css', 'js', 'woff', 'woff2', 'svg'].includes(pathEnd || '');

        let rateCheck = { allowed: true, remaining: RATE_LIMIT_MAX, resetIn: 0 };

        if (!isBypassed && !isStaticAsset) {
            rateCheck = checkRateLimit(clientIP);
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
                    retry_after: Math.ceil(rateCheck.resetIn / 1000)
                }),
                {
                    status: 429,
                    headers: { ...rateLimitHeaders, 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
                }
            );
        }

        if (url.searchParams.has('_rsc')) {
            return new Response('Not a proxy request', { status: 400 });
        }

        let targetBase = 'https://peachify.top';
        let targetUrl = '';

        const cleanUrl = new URL(url.toString());
        let reqPath = cleanUrl.pathname + cleanUrl.search;

        // Prioritize absolute path routing (e.g. /https://alpha.peachify.top/?url=...) BEFORE parsing the `url` query param.
        // This prevents catastrophic collision when the target API itself uses `?url=` as a parameter (like Peachify's m3u8-proxy).
        if (reqPath.startsWith('/http')) {
            targetUrl = reqPath.substring(1);
        } else if (url.searchParams.has('url')) {
            targetUrl = url.searchParams.get('url')!;
        } else {
            targetUrl = `${targetBase}${reqPath}`;
        }

        // Ensure origin/referer spoofing dynamically matches whatever target we are hitting
        const dynamicBaseUrl = new URL(targetUrl).origin;

        const corsHeaders = {
            'Access-Control-Allow-Origin': request.headers.get('Origin') || '*',
            'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, HEAD, OPTIONS',
            'Access-Control-Allow-Headers': '*', // Allow any headers they try to send
            'Access-Control-Allow-Credentials': 'true',
            'Access-Control-Expose-Headers': 'content-length, content-range'
        };

        // Handle CORS Preflight perfectly
        if (request.method === 'OPTIONS') {
            return new Response(null, {
                status: 204,
                headers: corsHeaders
            });
        }

        const proxyHeaders = new Headers();
        const originalHeaders = new Headers(request.headers);

        if (originalHeaders.has('range')) proxyHeaders.set('range', originalHeaders.get('range')!);

        for (const [key, value] of originalHeaders.entries()) {
            if (key.toLowerCase() !== 'host') proxyHeaders.set(key, value);
        }

        // Spoof environments perfectly matched for the specific target
        proxyHeaders.set('user-agent', getRandomUserAgent());

        // As of late Feb 2026, alpha subdomains 403 blocks dynamically originated referers,
        // so we strictly spoof the top-level domain origin.
        proxyHeaders.set('Referer', 'https://peachify.top/');
        proxyHeaders.set('Origin', 'https://peachify.top');

        proxyHeaders.set('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8');
        proxyHeaders.set('Sec-Fetch-Dest', 'iframe');
        proxyHeaders.set('Sec-Fetch-Site', 'cross-site');
        proxyHeaders.set('Upgrade-Insecure-Requests', '1');

        const spoofedIp = `${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`;
        proxyHeaders.set('X-Forwarded-For', spoofedIp);
        proxyHeaders.set('CF-Connecting-IP', spoofedIp);

        console.log(`[Proxy] Fetching: ${targetUrl} [Method: ${request.method}]`);
        try {
            const upstreamResponse = await fetch(targetUrl, {
                method: request.method,
                headers: proxyHeaders,
                redirect: 'follow'
            });
            console.log(`[Proxy] Response: ${upstreamResponse.status} ${upstreamResponse.statusText} from ${targetUrl}`);

            const responseHeaders = new Headers(upstreamResponse.headers);

            // Strip protections universally
            responseHeaders.delete('x-frame-options');
            responseHeaders.delete('content-security-policy');

            Object.entries(corsHeaders).forEach(([k, v]) => responseHeaders.set(k, v));
            Object.entries(rateLimitHeaders).forEach(([k, v]) => responseHeaders.set(k, v));

            const contentType = responseHeaders.get('content-type') || '';

            if (contentType.includes('text/html')) {
                let html = await upstreamResponse.text();

                // Peachify specific: replace their base domains natively inside the HTML if they use absolute URLs
                // This ensures all subsequent internal JS API fetch calls ALSO route back through our proxy!
                html = html.replace(/https:\/\/(?:[a-zA-Z0-9-]+\.)*peachify\.top/g, match => {
                    if (match === 'https://peachify.top') return '';
                    return '/' + match;
                });

                const injectedCode = getInjectedScript(targetBase, 'peach');
                if (html.includes('<head>')) {
                    html = html.replace('<head>', '<head>' + injectedCode);
                } else {
                    html = injectedCode + html;
                }

                if (isBypassed) {
                    responseHeaders.append('Set-Cookie', `_admin_bypass=true; Path=/; SameSite=None; Secure; Max-Age=3600`);
                }

                return new Response(html, { status: upstreamResponse.status, headers: responseHeaders });
            }

            if (contentType.includes('javascript') || contentType.includes('application/x-javascript')) {
                let js = await upstreamResponse.text();
                // Frame busting sweeps
                js = js.replace(/window\.top\s*!={1,2}\s*window\.self/g, "false");
                js = js.replace(/top\.location\s*!={1,2}\s*location/g, "false");
                return new Response(js, { status: upstreamResponse.status, headers: responseHeaders });
            }

            return new Response(upstreamResponse.body, { status: upstreamResponse.status, headers: responseHeaders });

        } catch (error: any) {
            return new Response(`Proxy Error: ${error.message}`, { status: 502, headers: corsHeaders });
        }
    }
};
