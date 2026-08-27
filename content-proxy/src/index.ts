import { ExecutionContext, KVNamespace, ScheduledEvent } from '@cloudflare/workers-types';
import { Hono } from 'hono';
import { cors } from 'hono/cors';

export interface Env {
    TMDB_API_KEY: string;
    TMDB_KEYS?: string; // Comma-separated keys for rotation
    TRAKT_CLIENT_ID: string;
    WATCHMODE_API_KEY: string;
    SUPABASE_URL: string;
    SUPABASE_ANON_KEY: string;
    CACHE: KVNamespace;
}

const CACHE_VERSION = 'v5'; // Increment to bust all caches

const pendingRequests = new Map<string, Promise<any>>();

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-User-Email, X-Admin-Key, X-HPrime-Internal-Signature, x-hp-sig, x-hp-t, x-hp-nonce',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-XSS-Protection': '1; mode=block',
};

// Cache TTLs (Seconds)
const TTL = {
    DETAILS: 86400, // 24 Hours
    TRENDING: 1800, // 30 Minutes
    DISCOVER: 14400, // 4 Hours
    BATCH: 7200,    // 2 Hours
    TRAKT_RECOMMENDATIONS: 86400, // 24 Hours
    CLASSICS: 604800, // 7 Days (for old movies that won't change)
};

// Endpoints to pre-warm every hour via Cron Trigger
const PREFETCH_TARGETS = [
    { path: '/trending/movie/day', ttl: TTL.TRENDING },
    { path: '/trending/tv/day', ttl: TTL.TRENDING },
    { path: '/movie/popular', ttl: TTL.DISCOVER },
    { path: '/tv/popular', ttl: TTL.DISCOVER },
    { path: '/movie/now_playing', ttl: TTL.DISCOVER },
    { path: '/tv/airing_today', ttl: TTL.DISCOVER },
];

// Rate Limiting: 500 requests per hour per user, 300 per hour per IP
const RATE_LIMITS = {
    perUser: { limit: 500, window: 3600 },
    perIP: { limit: 300, window: 3600 }
};

export interface CatalogRowConfig {
    id: string;
    title: string;
    source: 'tmdb' | 'watchmode';
    type: 'movie' | 'tv' | 'all';
    isLarge?: boolean;
    tmdbEndpoint?: string;
    tmdbParams?: Record<string, string>;
    watchmodeParams?: {
        region: string;
        types: string;
        source_ids?: string;
        genres?: string;
        sort_by?: string;
        limit?: number;
    };
}

const app = new Hono<{ Bindings: Env }>();

app.use('*', cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'OPTIONS', 'HEAD'],
    allowHeaders: ['Content-Type', 'X-User-Email', 'X-Admin-Key', 'X-HPrime-Internal-Signature', 'x-hp-sig', 'x-hp-t', 'x-hp-nonce'],
}));

// Rate limiting & security signature middleware
app.use('*', async (c, next) => {
    if (c.req.method === 'OPTIONS') return await next();

    const url = new URL(c.req.url);
    const isImageProxyRequest = url.pathname.startsWith('/image/');
    const signature = c.req.header('x-hprime-internal-signature') || 
                      c.req.raw.headers.get('x-hprime-internal-signature') || 
                      c.req.header('X-HPrime-Internal-Signature') ||
                      c.req.raw.headers.get('X-HPrime-Internal-Signature');
    const userEmail = c.req.header('x-user-email') || c.req.raw.headers.get('x-user-email');
    const clientIP = c.req.header('CF-Connecting-IP') || c.req.header('x-forwarded-for') || 'unknown';
    const adminKey = c.req.header('x-admin-key') || c.req.raw.headers.get('x-admin-key') || c.req.query('admin_key');
    const BYPASS_KEY = 'V1B3_ADMIN_BYPASS_TOKEN_2026';
    const isBypassed = adminKey === BYPASS_KEY || isImageProxyRequest;
    const INTERNAL_SIG = 'HPRIME_INTERNAL_EDGE_AUTH_2026_v9x7';

    if (!isBypassed && signature !== INTERNAL_SIG) {
        return c.json({ error: 'Forbidden. Direct worker access is restricted.' }, 403);
    }

    if (!isBypassed) {
        const ipLimit = await checkRateLimit(c.env.CACHE, `ip:${clientIP}`, RATE_LIMITS.perIP.limit, RATE_LIMITS.perIP.window);
        if (!ipLimit.allowed) {
            return c.json({
                error: 'Rate limit exceeded',
                retry_after: Math.ceil(ipLimit.retry_after),
                limit: RATE_LIMITS.perIP.limit
            }, 429);
        }

        if (userEmail) {
            const userLimit = await checkRateLimit(c.env.CACHE, `user:${userEmail}`, RATE_LIMITS.perUser.limit, RATE_LIMITS.perUser.window);
            if (!userLimit.allowed) {
                return c.json({
                    error: 'Rate limit exceeded',
                    retry_after: Math.ceil(userLimit.retry_after),
                    limit: RATE_LIMITS.perUser.limit
                }, 429);
            }
        }
    }
    await next();
});

// --- HONO ROUTES ---

// /movie/:id or /tv/:id
app.get('/movie/:id', (c) => handleDetails(c.req.raw, c.req.path, new URL(c.req.url).searchParams, c.env, c.executionCtx as any));
app.get('/tv/:id', (c) => handleDetails(c.req.raw, c.req.path, new URL(c.req.url).searchParams, c.env, c.executionCtx as any));

// /tv/:id/season/:season_number
app.get('/tv/:id/season/:season_number', (c) => handleSeason(c.req.raw, c.req.path, new URL(c.req.url).searchParams, c.env, c.executionCtx as any));

// /trending/:type/:time
app.get('/trending/:type/:time', (c) => handleGeneric(c.req.raw, c.req.path, new URL(c.req.url).searchParams, c.env, c.executionCtx as any, TTL.TRENDING));

// /regional/:type/:country/:list
app.get('/regional/:type/:country/:list', (c) => handleRegional(c.req.raw, c.req.path, new URL(c.req.url).searchParams, c.env, c.executionCtx as any));

// /movie/:list or /tv/:list
app.get('/movie/:list', (c) => handleGeneric(c.req.raw, c.req.path, new URL(c.req.url).searchParams, c.env, c.executionCtx as any, TTL.DISCOVER));
app.get('/tv/:list', (c) => handleGeneric(c.req.raw, c.req.path, new URL(c.req.url).searchParams, c.env, c.executionCtx as any, TTL.DISCOVER));

// /discover/*
app.get('/discover/*', (c) => handleGeneric(c.req.raw, c.req.path, new URL(c.req.url).searchParams, c.env, c.executionCtx as any, TTL.DISCOVER));

// /internal/build-row
app.post('/internal/build-row', async (c) => {
    const adminKey = c.req.header('X-Admin-Key') || c.req.query('admin_key');
    if (adminKey !== 'V1B3_ADMIN_BYPASS_TOKEN_2026') return c.text('Unauthorized', 401);
    const body: any = await c.req.json();
    const { config, tmdbKey } = body;
    const customEnv = { ...c.env, TMDB_API_KEY: tmdbKey || c.env.TMDB_API_KEY };
    const items = await fetchTmdbRow(config, customEnv);
    return c.json({ items });
});

// /batch
app.all('/batch', (c) => handleBatch(c.req.raw, new URL(c.req.url).searchParams, c.env, c.executionCtx as any));

// /catalog/purge
app.all('/catalog/purge', async (c) => {
    const adminKey = c.req.header('X-Admin-Key') || c.req.query('admin_key');
    if (adminKey !== 'V1B3_ADMIN_BYPASS_TOKEN_2026') return c.text('Unauthorized', 401);
    const region = c.req.query('region');
    if (region) {
        await c.env.CACHE.delete(`catalog:${region}`);
        return c.json({ success: true, message: `Purged catalog:${region}` });
    } else {
        await c.env.CACHE.delete('catalog:IN');
        await c.env.CACHE.delete('catalog:GLOBAL');
        return c.json({ success: true, message: 'Purged all catalogs' });
    }
});

// /catalog
app.get('/catalog', (c) => handleCatalog(new URL(c.req.url).searchParams, c.env));

// /trakt/recommendations/:type/:id
app.get('/trakt/recommendations/:type/:id', (c) => {
    const type = c.req.param('type');
    const id = c.req.param('id');
    if (!type || !id) return errorResponse('Missing type or ID in path');
    if (type !== 'movie' && type !== 'tv') return errorResponse('Invalid type');
    return handleTraktRecommendation(c.req.raw, type, id, c.env, c.executionCtx as any);
});

// /image/*
app.get('/image/*', (c) => handleImageProxy(c.req.path, new URL(c.req.url).searchParams, c.env));

export default {
    fetch: app.fetch,

    // --- CRON TRIGGER: Pre-warm popular lists every hour ---
    async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
        console.log(`[Cron] Starting content prefetch at ${event.scheduledTime}`);
        const tmdbEnv = { ...env, TMDB_API_KEY: getNextTMDBKey(env) };

        const jobs = PREFETCH_TARGETS.map(async (target) => {
            try {
                const data = await fetchTMDB(target.path, new URLSearchParams(), tmdbEnv);
                if (!data) {
                    console.warn(`[Cron] Failed to fetch ${target.path}`);
                    return;
                }
                if (data.results) {
                    data.results = mapResults(data.results);
                }
                const key = `prefetch${target.path.replace(/\//g, ':')}`;
                await env.CACHE.put(key, JSON.stringify(data), { expirationTtl: target.ttl * 2 });
                console.log(`[Cron] Prefetched and cached ${target.path}`);
            } catch (e: any) {
                console.error(`[Cron] Error prefetching ${target.path}:`, e.message || e);
            }
        });

        await Promise.all(jobs);
        console.log('[Cron] Content prefetch complete');

        // Full catalog build: Rebuild catalog every cron execution to keep it fresh and ensure users always hit cache
        for (const region of ['IN', 'GLOBAL']) {
            const kvKey = `catalog:${region}`;
            try {
                console.log(`[Cron] Building catalog for ${region}...`);
                const catalog = await buildCatalog(region, env);
                await env.CACHE.put(kvKey, JSON.stringify(catalog), {
                    expirationTtl: 259200 // 3 days
                });
                console.log(`[Cron] Catalog ${region} built and cached (${catalog.rows.length} rows)`);
            } catch (e: any) {
                console.error(`[Cron] Error building catalog for ${region}:`, e.message || e);
            }
        }
    }
};

// --- HANDLERS ---

async function handleDetails(request: Request, path: string, params: URLSearchParams, env: Env, ctx: ExecutionContext) {
    const cacheKey = new Request(new URL(`${request.url.split('?')[0]}?${params.toString()}`));

    // 1. Stale-While-Revalidate: Check Cloudflare Edge Cache
    const cache = caches.default;
    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) return cachedResponse;

    // 2. Check KV Cache for faster global lookup (Free-tier friendly)
    const kvKey = `details:${path.replace(/\//g, ':')}:${params.toString()}`;
    try {
        const cachedKV = await env.CACHE.get(kvKey, 'json');
        if (cachedKV) {
            const response = jsonResponse(cachedKV, true, TTL.DETAILS);
            ctx.waitUntil(cache.put(cacheKey, response.clone()));
            return response;
        }
    } catch (e) {
        console.error('KV details read error:', e);
    }

    // 3. Request Deduplication
    return dedupFetch(cacheKey.url, async () => {
        // Auto-append details we need
        if (!params.has('append_to_response')) {
            params.append('append_to_response', 'credits,videos,similar,recommendations,images');
        }
        if (!params.has('include_image_language')) {
            params.append('include_image_language', 'en,null');
        }

        const data = await fetchTMDB(path, params, env);
        if (!data) return errorResponse('Failed to fetch from TMDB');

        const mappedData = mapDetails(data);

        // Determine TTL based on content age
        const releaseYear = extractYear(data.release_date || data.first_air_date);
        const ttl = (releaseYear && releaseYear < 2020) ? TTL.CLASSICS : TTL.DETAILS;

        const response = jsonResponse(mappedData, false, ttl);
        ctx.waitUntil(cache.put(cacheKey, response.clone()));

        // Save to KV cache to avoid calling TMDB API repeatedly
        try {
            ctx.waitUntil(env.CACHE.put(kvKey, JSON.stringify(mappedData), { expirationTtl: ttl }));
        } catch (e) {
            console.error('Failed to save details to KV:', e);
        }

        return response;
    });
}

async function handleGeneric(request: Request, path: string, params: URLSearchParams, env: Env, ctx: ExecutionContext, ttl: number) {
    const cacheKey = new Request(new URL(`${request.url.split('?')[0]}?${params.toString()}`));
    const cache = caches.default;

    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) return cachedResponse;

    // --- FAST PATH: Check cron-prefetched KV for default requests (no custom query params) ---
    if (params.toString().length === 0) {
        const prefetchKey = `prefetch${path.replace(/\//g, ':')}`;
        try {
            const prefetched = await env.CACHE.get(prefetchKey, 'json');
            if (prefetched) {
                const response = jsonResponse(prefetched, false, ttl);
                // Also warm the edge cache for the next request
                ctx.waitUntil(cache.put(cacheKey, response.clone()));
                return response;
            }
        } catch (e) {
            console.error('KV prefetch read error', e);
        }
    }

    return dedupFetch(cacheKey.url, async () => {
        const data = await fetchTMDB(path, params, env);
        if (!data) return errorResponse('Failed to fetch from TMDB');

        if (data.results) {
            data.results = mapResults(data.results);
        }

        const response = jsonResponse(data, false, ttl);
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
    });
}

// NEW: Regional Content Handler
async function handleRegional(request: Request, path: string, params: URLSearchParams, env: Env, ctx: ExecutionContext) {
    // Parse path: /regional/movie/IN/trending
    const parts = path.split('/');
    const type = parts[2]; // movie or tv
    const country = parts[3]; // IN, KR, JP, etc
    const list = parts[4]; // trending, popular, top_rated

    const cacheKey = new Request(new URL(`${request.url.split('?')[0]}?${params.toString()}`));
    const cache = caches.default;

    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) return cachedResponse;

    return dedupFetch(cacheKey.url, async () => {
        // Use discover endpoint with region filters
        const discoverPath = `/discover/${type}`;
        const p = new URLSearchParams(params);

        // Add regional filters
        p.set('with_origin_country', country);
        p.set('sort_by', list === 'trending' ? 'popularity.desc' :
            list === 'top_rated' ? 'vote_average.desc' : 'popularity.desc');

        if (list === 'top_rated') {
            p.set('vote_count.gte', '100'); // Minimum votes for regional content
        }

        const data = await fetchTMDB(discoverPath, p, env);
        if (!data) return errorResponse('Failed to fetch regional content');

        if (data.results) {
            data.results = mapResults(data.results);
        }

        const response = jsonResponse(data, false, TTL.TRENDING);
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
    });
}

async function handleBatch(request: Request, params: URLSearchParams, env: Env, ctx: ExecutionContext) {
    const configsStr = params.get('configs');
    if (!configsStr) return errorResponse('Missing configs');

    let configs: any[] = [];
    try {
        configs = JSON.parse(configsStr);
    } catch (e) {
        return errorResponse('Invalid JSON in configs');
    }

    const configHash = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(configsStr)).then(b =>
        Array.from(new Uint8Array(b)).map(b => b.toString(16).padStart(2, '0')).join('')
    );
    const cacheKey = new Request(new URL(`${request.url.split('?')[0]}?hash=${configHash}`));
    const cache = caches.default;

    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) return cachedResponse;

    const results: Record<string, any[]> = {};

    const promises = configs.map(async (config) => {
        try {
            const subParams = new URLSearchParams(config.params || {});
            const data = await fetchTMDB(config.endpoint, subParams, env);

            if (data && data.results) {
                results[config.id] = mapResults(data.results, 24);
            } else {
                results[config.id] = [];
            }
        } catch (e) {
            results[config.id] = [];
        }
    });

    await Promise.all(promises);

    // Hero Enrichment (Logo)
    if (configs.length > 0) {
        const firstId = configs[0].id;
        const items = results[firstId];
        if (items && items.length > 0) {
            const hero = items[0];
            const type = hero.type || (hero.title ? 'movie' : 'tv');

            try {
                const images = await fetchTMDB(`/${type}/${hero.id}/images`, new URLSearchParams({ include_image_language: 'en,null' }), env);
                if (images && images.logos && images.logos.length > 0) {
                    hero.logoPath = images.logos[0].file_path;
                }
            } catch (e) { /* Ignore logo failure */ }
        }
    }

    const response = jsonResponse(results, false, TTL.BATCH);
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
    return response;
}

const ALLOWED_OUTBOUND_HOSTS = new Set([
    'api.themoviedb.org',
    'api.trakt.tv',
    'api.watchmode.com',
    'image.tmdb.org',
    'wsrv.nl'
]);

/**
 * Enforces Outbound Fetch Security (SSRF & Resource-Exhaustion Protection):
 * 1. Strict Compile-Time Host Allowlist check before any fetch
 * 2. Mandatory 5s Timeout (AbortSignal.timeout)
 * 3. 5MB Response Buffer Ceiling
 */
async function safeFetchUpstream(targetUrl: string, init?: RequestInit): Promise<Response> {
    const parsed = new URL(targetUrl);
    const host = parsed.hostname.toLowerCase();
    
    if (!ALLOWED_OUTBOUND_HOSTS.has(host) && !host.endsWith('.supabase.co')) {
        throw new Error(`[Security] Outbound fetch blocked: host '${host}' is not in the allowlist`);
    }

    const fetchInit: RequestInit = {
        ...init,
        signal: init?.signal || AbortSignal.timeout(5000)
    };

    const resp = await fetch(targetUrl, fetchInit);

    const contentLength = resp.headers.get('content-length');
    if (contentLength && parseInt(contentLength, 10) > 5 * 1024 * 1024) {
        throw new Error(`[Security] Outbound response rejected: payload size exceeds 5MB limit (${contentLength} bytes)`);
    }

    return resp;
}

async function handleImageProxy(path: string, params: URLSearchParams, env: Env) {
    const cleanPath = path.replace('/image', '');
    
    // Strict path validation to prevent path traversal or SSRF manipulation
    if (!/^\/t\/p\/(w[0-9]+|original)\/[a-zA-Z0-9_\-\.]+\.(jpg|jpeg|png|webp)$/i.test(cleanPath)) {
        return new Response(JSON.stringify({ error: 'Invalid image path format' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' }
        });
    }

    // Free Tier Alternative: Use wsrv.nl to convert images to highly compressed WebP on the fly.
    // We force output=webp so Cloudflare caches one universally supported optimized format.
    const url = `https://wsrv.nl/?url=image.tmdb.org${cleanPath}&output=webp`;

    try {
        const resp = await safeFetchUpstream(url, {
            cf: {
                cacheTtl: 31536000, // 1 year Cloudflare Edge Cache
                cacheEverything: true
            }
        } as any);

        const newHeaders = new Headers(resp.headers);
        newHeaders.set('Access-Control-Allow-Origin', '*');
        
        // Only cache successful responses — never cache errors/404s
        if (resp.ok) {
            newHeaders.set('Content-Type', 'image/webp');
            newHeaders.set('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
        } else {
            newHeaders.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        }

        return new Response(resp.body, {
            status: resp.status,
            headers: newHeaders
        });
    } catch (e: any) {
        console.error(`[Worker Image Proxy Error] Path: ${path}`, e);
        return new Response('Image Fetch Error', { status: 500, headers: { 'Cache-Control': 'no-cache' } });
    }
}

async function handleSeason(request: Request, path: string, params: URLSearchParams, env: Env, ctx: ExecutionContext) {
    const cacheKey = new Request(new URL(`${request.url.split('?')[0]}?${params.toString()}`));
    const cache = caches.default;
    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) return cachedResponse;

    // Check KV Cache
    const kvKey = `season:${path.replace(/\//g, ':')}:${params.toString()}`;
    try {
        const cachedKV = await env.CACHE.get(kvKey, 'json');
        if (cachedKV) {
            const response = jsonResponse(cachedKV, true, TTL.DETAILS);
            ctx.waitUntil(cache.put(cacheKey, response.clone()));
            return response;
        }
    } catch (e) {
        console.error('KV season read error:', e);
    }

    return dedupFetch(cacheKey.url, async () => {
        const data = await fetchTMDB(path, params, env);
        if (!data) return errorResponse('Failed to fetch from TMDB');

        const mapped = mapSeason(data);
        const response = jsonResponse(mapped, false, TTL.DETAILS);
        ctx.waitUntil(cache.put(cacheKey, response.clone()));

        // Save to KV cache to avoid calling TMDB API repeatedly
        try {
            ctx.waitUntil(env.CACHE.put(kvKey, JSON.stringify(mapped), { expirationTtl: TTL.DETAILS }));
        } catch (e) {
            console.error('Failed to save season to KV:', e);
        }

        return response;
    });
}

async function handleTraktRecommendation(request: Request, type: string, id: string, env: Env, ctx: ExecutionContext): Promise<Response> {
    const cacheKey = new Request(new URL(`${request.url.split('?')[0]}`));
    const cache = caches.default;

    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) return cachedResponse;

    try {
        // Get Trakt ID from TMDB ID
        const lookupUrl = "https://api.trakt.tv/search/tmdb/" + id + "?type=" + type;
        const lookupRes = await safeFetchUpstream(lookupUrl, {
            headers: {
                'trakt-api-version': '2',
                'trakt-api-key': env.TRAKT_CLIENT_ID
            }
        });

        if (!lookupRes.ok) {
            return new Response(JSON.stringify({ success: true, data: [] }), { headers: CORS_HEADERS });
        }

        const lookupData: any = await lookupRes.json();
        if (!lookupData || lookupData.length === 0) {
            return new Response(JSON.stringify({ success: true, data: [] }), { headers: CORS_HEADERS });
        }

        const traktId = lookupData[0]?.[type]?.ids?.trakt;
        if (!traktId) return new Response(JSON.stringify({ success: true, data: [] }), { headers: CORS_HEADERS });

        // Get Related Content
        const endpointType = type === 'movie' ? 'movies' : 'shows';
        const relatedUrl = "https://api.trakt.tv/" + endpointType + "/" + traktId + "/related?limit=10";

        const relatedRes = await safeFetchUpstream(relatedUrl, {
            headers: {
                'trakt-api-version': '2',
                'trakt-api-key': env.TRAKT_CLIENT_ID
            }
        });

        if (!relatedRes.ok) {
            return new Response(JSON.stringify({ success: true, data: [] }), { headers: CORS_HEADERS });
        }

        const relatedData: any = await relatedRes.json();

        // Map to TMDB objects
        const results: any[] = [];

        const fetchPromises = relatedData.map(async (item: any) => {
            const tmdbId = item.ids?.tmdb;
            if (tmdbId) {
                try {
                    const data = await fetchTMDB("/" + type + "/" + tmdbId, new URLSearchParams(), env);
                    if (data && !data.status_message) {
                        const card = {
                            id: data.id,
                            title: data.title || data.name,
                            name: data.name || data.title,
                            posterPath: data.poster_path,
                            backdropPath: data.backdrop_path,
                            voteAverage: data.vote_average,
                            type: data.media_type || (data.title ? 'movie' : 'tv'),
                            overview: data.overview,
                            releaseDate: data.release_date || data.first_air_date,
                            genres: (data.genres || []).map((g: any) => ({ id: g.id, name: g.name }))
                        };
                        results.push(card);
                    }
                } catch (e) { /* skip */ }
            }
        });

        await Promise.all(fetchPromises);

        const response = jsonResponse(results, false, TTL.TRAKT_RECOMMENDATIONS);
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;

    } catch (error: any) {
        console.error('Trakt Error:', error);
        return errorResponse(`Trakt Error: ${error.message}`);
    }
}

// --- CATALOG HANDLERS & HELPERS ---

async function handleCatalog(params: URLSearchParams, env: Env) {
    const region = params.get('region') || 'GLOBAL';
    const key = `catalog:${region}`;
    const cached = await env.CACHE.get(key, 'json');
    if (cached) {
        return jsonResponse(cached, true, 86400); // serve with 24h edge cache
    }
    // Fallback: build live (only happens if KV is empty)
    const catalog = await buildCatalog(region, env);
    try {
        await env.CACHE.put(key, JSON.stringify(catalog), {
            expirationTtl: 259200 // 3 days
        });
    } catch (e) {
        console.error('Failed to cache built catalog in KV:', e);
    }
    return jsonResponse(catalog, false);
}

async function fetchHomepageCollections(region: string, env: Env): Promise<CatalogRowConfig[]> {
    if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
        console.warn('Supabase credentials missing, cannot fetch dynamic collections');
        return [];
    }

    const url = `${env.SUPABASE_URL}/rest/v1/homepage_collections?select=*&region=eq.${region}&active=eq.true&order=position.asc`;
    const headers = {
        'apikey': env.SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${env.SUPABASE_ANON_KEY}`,
    };
    
    try {
        const res = await safeFetchUpstream(url, { headers });
        if (!res.ok) {
            throw new Error(`Supabase returned status ${res.status}`);
        }
        const rows: any = await res.json();
        if (!rows || rows.length === 0) {
            return [];
        }
        
        return rows.map((row: any) => {
            const config: CatalogRowConfig = {
                id: row.id,
                title: row.title,
                source: row.source,
                type: row.content_type || 'all',
                isLarge: row.is_large || false
            };
            
            if (row.source === 'tmdb') {
                config.tmdbEndpoint = row.params?.endpoint || '/discover/movie';
                const tmdbParams: Record<string, string> = {};
                if (row.params) {
                    for (const [key, val] of Object.entries(row.params)) {
                        if (key !== 'endpoint') {
                            tmdbParams[key] = String(val);
                        }
                    }
                }
                config.tmdbParams = tmdbParams;
            } else if (row.source === 'watchmode') {
                config.watchmodeParams = {
                    region: row.params?.region || (row.region === 'IN' ? 'IN' : 'US'),
                    types: row.params?.types || (row.content_type === 'movie' ? 'movie' : row.content_type === 'tv' ? 'tv' : 'movie,tv_series'),
                    source_ids: row.params?.source_ids,
                    genres: row.params?.genres,
                    sort_by: row.params?.sort_by || 'relevance_desc',
                    limit: row.params?.limit ? Number(row.params.limit) : 20
                };
            }
            
            return config;
        });
    } catch (err: any) {
        console.error(`Failed to fetch homepage collections from Supabase:`, err.message || err);
        return [];
    }
}



async function buildCatalog(region: string, env: Env) {
    const configs = await fetchHomepageCollections(region, env);
    if (configs.length === 0) {
        console.warn(`No homepage collections found for region: ${region}`);
        return { rows: [], builtAt: new Date().toISOString() };
    }

    const rows = await Promise.all(
        configs.map(async (config) => {
            let items = [];
            try {
                if (config.source === 'watchmode') {
                    items = await fetchWatchmodeRow(config, env);
                } else {
                    items = await fetchTmdbRow(config, env);
                }
                return {
                    id: config.id,
                    title: config.title,
                    type: config.type,
                    isLarge: config.isLarge || false,
                    items: items
                };
            } catch (e: any) {
                console.error(`Error building row ${config.title}:`, e.message || e);
                return {
                    id: config.id,
                    title: config.title,
                    type: config.type,
                    isLarge: config.isLarge || false,
                    items: []
                };
            }
        })
    );

    return { rows, builtAt: new Date().toISOString() };
}

async function fetchWatchmodeRow(config: CatalogRowConfig, env: Env) {
    const p = config.watchmodeParams!;
    const url = `https://api.watchmode.com/v1/list-titles/?apiKey=${env.WATCHMODE_API_KEY}&region=${p.region}&types=${p.types}&sort_by=${p.sort_by || 'relevance_desc'}&limit=${p.limit || 20}${p.source_ids ? `&source_ids=${p.source_ids}` : ''}${p.genres ? `&genres=${p.genres}` : ''}`;

    const res = await safeFetchUpstream(url);
    if (!res.ok) {
        console.error(`Watchmode API returned status ${res.status} for row ${config.title}`);
        return [];
    }
    const data: any = await res.json();
    const titles = data.titles || [];

    // Hydrate each title with TMDB poster data
    const hydrated = await Promise.all(
        titles.slice(0, 20).map(async (t: any) => {
            if (!t.tmdb_id) return null;
            const type = t.tmdb_type === 'movie' ? 'movie' : 'tv';
            const details = await fetchTMDB(`/${type}/${t.tmdb_id}`, new URLSearchParams(), env);
            if (!details || details.status_message) return null;
            return {
                id: details.id,
                title: details.title || details.name,
                name: details.name || details.title,
                posterPath: details.poster_path,
                backdropPath: details.backdrop_path,
                voteAverage: details.vote_average,
                type: type,
                overview: details.overview,
                releaseDate: details.release_date || details.first_air_date,
                genres: (details.genres || []).map((g: any) => ({ id: g.id, name: g.name }))
            };
        })
    );
    return hydrated.filter(Boolean);
}

async function fetchTmdbRow(config: CatalogRowConfig, env: Env) {
    const pagesToFetch = 5;
    const promises = [];

    for (let i = 1; i <= pagesToFetch; i++) {
        const params = new URLSearchParams(config.tmdbParams || {});
        
        // Globally block erotic/adult keywords on discover queries
        if (config.tmdbEndpoint?.includes('/discover/')) {
            const bannedKeywords = '9706,158546,193181,10036,207285,155477,211227,243553,236416,163013,10169';
            const existing = params.get('without_keywords');
            const updated = existing ? `${existing},${bannedKeywords}` : bannedKeywords;
            params.set('without_keywords', updated);
        }
        
        params.set('page', i.toString());
        promises.push(fetchTMDB(config.tmdbEndpoint!, params, env));
    }

    const dataArray = await Promise.all(promises);

    let results: any[] = [];
    for (const data of dataArray) {
        if (data && data.results) {
            results = results.concat(data.results);
        }
    }

    if (!results.length) return [];
    
    // De-duplicate results just in case TMDB pagination shifts
    const uniqueResults = results.filter((item, index, self) => 
        index === self.findIndex((t) => t.id === item.id)
    );

    return mapResults(uniqueResults, 100);
}

// --- HELPER FUNCTIONS ---

function jsonResponse(data: any, cached: boolean, ttl?: number) {
    const headers: Record<string, string> = {
        ...CORS_HEADERS,
        'Content-Type': 'application/json',
        'X-Cache-Status': cached ? 'HIT' : 'MISS'
    };

    if (ttl) {
        headers['Cache-Control'] = `public, s-maxage=${ttl}, max-age=${ttl}`;
    }

    return new Response(JSON.stringify({ success: true, data: data }), {
        headers
    });
}

function errorResponse(msg: string) {
    return new Response(JSON.stringify({ success: false, error: msg }), {
        status: 500,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
    });
}

function mapResults(results: any[], limit?: number): any[] {
    const GLOBAL_BLACKLIST_REGEX = /charmsukh|ullu|palang\s*tod|matka\s*king|ganteng|kavita\s*bhabhi|jalebi\s*bai|walkman|choodiwala|dunali|prabha\s*ki\s*diary|woodpecker|mastram|gandi\s*baat|khujli|rasbhari|kamasutra|erotic/i;
    
    const filtered = results.filter((item) => {
        const title = item.title || item.name || "";
        return !GLOBAL_BLACKLIST_REGEX.test(title);
    });

    const sliced = limit ? filtered.slice(0, limit) : filtered;
    return sliced.map((item: any) => ({
        id: item.id,
        title: item.title || item.name,
        name: item.name || item.title,
        posterPath: item.poster_path,
        backdropPath: item.backdrop_path,
        voteAverage: item.vote_average,
        type: item.media_type || (item.title ? 'movie' : 'tv'),
        overview: item.overview,
        releaseDate: item.release_date || item.first_air_date,
        genres: (item.genre_ids || []).map((id: number) => ({ id, name: '' }))
    }));
}

function mapDetails(item: any): any {
    return {
        id: item.id,
        name: item.name || item.title,
        title: item.title || item.name,
        originalName: item.original_name || item.original_title,
        originalLanguage: item.original_language,
        overview: item.overview,
        posterPath: item.poster_path,
        backdropPath: item.backdrop_path,
        mediaType: item.title ? 'movie' : 'tv',
        type: item.title ? 'movie' : 'tv',
        releaseDate: item.release_date,
        firstAirDate: item.first_air_date,
        lastAirDate: item.last_air_date,
        voteAverage: item.vote_average,
        voteCount: item.vote_count,
        popularity: item.popularity,
        status: item.status,
        logoPath: item.images?.logos?.[0]?.file_path,
        lastEpisodeToAir: item.last_episode_to_air,
        nextEpisodeToAir: item.next_episode_to_air,
        genres: item.genres || [],
        excludedGenres: [],
        numberOfSeasons: item.number_of_seasons,
        numberOfEpisodes: item.number_of_episodes,
        seasons: item.seasons,
        credits: mapCredits(item.credits),
        networks: item.networks,
        productionCompanies: item.production_companies,
        productionCountries: item.production_countries,
        createdBy: item.created_by?.map((c: any) => ({ ...c, profilePath: c.profile_path })),
        originCountry: item.origin_country,
        homepage: item.homepage,
        tagline: item.tagline,
        runtime: item.runtime,
        adult: item.adult,
        images: item.images,
        videos: item.videos,
        similar: item.similar ? { ...item.similar, results: mapResults(item.similar.results || []) } : undefined,
        recommendations: item.recommendations ? { ...item.recommendations, results: mapResults(item.recommendations.results || []) } : undefined
    };
}

function mapCredits(credits: any): any {
    if (!credits) return undefined;
    return {
        cast: credits.cast?.map((c: any) => ({
            id: c.id,
            name: c.name,
            character: c.character,
            profilePath: c.profile_path,
            order: c.order
        })) || [],
        crew: credits.crew?.map((c: any) => ({
            id: c.id,
            name: c.name,
            job: c.job,
            department: c.department,
            profilePath: c.profile_path
        })) || []
    };
}

function mapSeason(data: any): any {
    return {
        id: data.id,
        name: data.name,
        overview: data.overview,
        posterPath: data.poster_path,
        seasonNumber: data.season_number,
        airDate: data.air_date,
        episodes: data.episodes?.map((ep: any) => ({
            id: ep.id,
            name: ep.name,
            overview: ep.overview,
            voteAverage: ep.vote_average,
            voteCount: ep.vote_count,
            airDate: ep.air_date,
            episodeNumber: ep.episode_number,
            seasonNumber: ep.season_number,
            stillPath: ep.still_path,
            runtime: ep.runtime
        })) || []
    };
}

// Request Deduplication
async function dedupFetch<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
    if (pendingRequests.has(key)) {
        return await pendingRequests.get(key) as T;
    }

    const promise = fetcher();
    pendingRequests.set(key, promise);

    try {
        return await promise;
    } finally {
        pendingRequests.delete(key);
    }
}

// Rate Limiting
async function checkRateLimit(cache: KVNamespace, identifier: string, limit: number, window: number) {
    const currentWindow = Math.floor(Date.now() / 1000 / window);
    const limitKey = `ratelimit:${identifier}:${currentWindow}`;

    try {
        const countStr = await cache.get(limitKey);
        const count = countStr ? parseInt(countStr) : 0;

        if (count >= limit) {
            const timeInWindow = Date.now() / 1000 % window;
            return { allowed: false, retry_after: window - timeInWindow };
        }

        await cache.put(limitKey, (count + 1).toString(), { expirationTtl: window });
        return { allowed: true, retry_after: 0 };
    } catch (e) {
        // Fallback gracefully on KV free-tier failure
        console.warn(`KV Rate limit bypassed due to error: ${e}`)
        return { allowed: true, retry_after: 0 };
    }
}

// Round-Robin Key Rotation with timeout + backoff
async function fetchTMDB(endpoint: string, params: URLSearchParams, env: Env): Promise<any> {
    const keys = env.TMDB_KEYS ? env.TMDB_KEYS.split(',').map(k => k.trim()) : [env.TMDB_API_KEY];
    if (!keys.length) return null;

    let startIndex = Math.floor(Math.random() * keys.length);
    const MAX_ATTEMPTS = Math.min(keys.length, 3);

    for (let i = 0; i < MAX_ATTEMPTS; i++) {
        const key = keys[(startIndex + i) % keys.length];
        if (!key) continue;

        const p = new URLSearchParams(params);
        p.set('api_key', key);
        p.set('language', 'en-US');

        const url = `https://api.themoviedb.org/3${endpoint}?${p.toString()}`;

        try {
            // Abort if TMDB doesn't respond within 4s — prevents worker hanging
            const resp = await safeFetchUpstream(url, { signal: AbortSignal.timeout(4000) });
            if (resp.status === 429) {
                console.warn(`Rate Limit on key ${key.slice(0, 4)}...`);
                if (i < MAX_ATTEMPTS - 1) await new Promise(r => setTimeout(r, 600));
                continue;
            }
            if (!resp.ok) {
                if (i < MAX_ATTEMPTS - 1) await new Promise(r => setTimeout(r, 300));
                continue;
            }

            return await resp.json();
        } catch (e: any) {
            // AbortError = timeout, TypeError = network issue
            if (e.name === 'AbortError') {
                console.error(`TMDB timeout (4s): ${endpoint}`);
            } else {
                console.error(`TMDB fetch error:`, e.message || e);
            }
            if (i < MAX_ATTEMPTS - 1) await new Promise(r => setTimeout(r, 300));
        }
    }
    return null;
}

function extractYear(dateStr: string | undefined): number | null {
    if (!dateStr) return null;
    const year = parseInt(dateStr.split('-')[0]);
    return isNaN(year) ? null : year;
}

function getNextTMDBKey(env: Env): string {
    if (!env.TMDB_KEYS) return env.TMDB_API_KEY;
    const keys = env.TMDB_KEYS.split(',').map(k => k.trim()).filter(Boolean);
    if (keys.length === 0) return env.TMDB_API_KEY;
    const index = Math.floor(Date.now() / 1000) % keys.length;
    return keys[index];
}
