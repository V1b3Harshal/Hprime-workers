//content-proxy\src\index.ts - UPGRADED VERSION
import { ExecutionContext, KVNamespace, ScheduledEvent } from '@cloudflare/workers-types';

export interface Env {
    TMDB_API_KEY: string;
    TMDB_KEYS?: string; // Comma-separated keys for rotation
    TRAKT_CLIENT_ID: string;
    WATCHMODE_API_KEY: string;
    SUPABASE_URL: string;
    SUPABASE_ANON_KEY: string;
    CACHE: KVNamespace;
}

const CACHE_VERSION = 'v4'; // Increment to bust all caches

const pendingRequests = new Map<string, Promise<any>>();

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-User-Email, X-Admin-Key',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-XSS-Protection': '1; mode=block',
};

// Cache TTLs (Seconds)
const TTL = {
    DETAILS: 86400, // 24 Hours
    TRENDING: 3600, // 1 Hour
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
    source: 'tmdb' | 'watchmode' | 'flixpatrol';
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
    flixpatrolParams?: {
        platform?: string;
        media_type?: string;
    };
}

const CATALOG_IN: CatalogRowConfig[] = [
    {
        id: 'trending_india',
        title: 'Trending in India',
        source: 'flixpatrol',
        type: 'all',
        isLarge: true,
        flixpatrolParams: { platform: 'all', media_type: 'all' }
    },
    {
        id: 'netflix_india',
        title: 'Trending on Netflix India',
        source: 'flixpatrol',
        type: 'all',
        flixpatrolParams: { platform: 'netflix', media_type: 'all' }
    },
    {
        id: 'prime_india',
        title: 'Trending on Prime Video India',
        source: 'flixpatrol',
        type: 'all',
        flixpatrolParams: { platform: 'amazon prime', media_type: 'all' }
    },
    {
        id: 'hotstar_india',
        title: 'Trending on Disney+ Hotstar',
        source: 'watchmode',
        type: 'all',
        watchmodeParams: { region: 'IN', types: 'movie,tv_series', source_ids: '337', sort_by: 'relevance_desc', limit: 20 }
    },
    {
        id: 'jiocinema_india',
        title: 'Trending on JioCinema',
        source: 'watchmode',
        type: 'all',
        watchmodeParams: { region: 'IN', types: 'movie,tv_series', source_ids: '532', sort_by: 'relevance_desc', limit: 20 }
    },
    {
        id: 'apple_india',
        title: 'Apple TV+ Originals',
        source: 'watchmode',
        type: 'all',
        watchmodeParams: { region: 'IN', types: 'movie,tv_series', source_ids: '371', sort_by: 'relevance_desc', limit: 20 }
    },
    {
        id: 'popular_netflix_india',
        title: 'Popular on Netflix India',
        source: 'watchmode',
        type: 'all',
        watchmodeParams: { region: 'IN', types: 'movie,tv_series', source_ids: '203', sort_by: 'popularity_desc', limit: 20 }
    },
    {
        id: 'popular_prime_india',
        title: 'Popular on Prime Video India',
        source: 'watchmode',
        type: 'all',
        watchmodeParams: { region: 'IN', types: 'movie,tv_series', source_ids: '26', sort_by: 'popularity_desc', limit: 20 }
    },
    {
        id: 'bollywood_blockbusters',
        title: 'Bollywood Blockbusters',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_original_language: 'hi', sort_by: 'popularity.desc' }
    },
    {
        id: 'telugu_mass',
        title: 'Telugu Mass Cinema',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_original_language: 'te', sort_by: 'popularity.desc' }
    },
    {
        id: 'tamil_hits',
        title: 'Tamil Hits',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_original_language: 'ta', sort_by: 'popularity.desc' }
    },
    {
        id: 'malayalam_masterpieces',
        title: 'Malayalam Masterpieces',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_original_language: 'ml', sort_by: 'popularity.desc' }
    },
    {
        id: 'indian_web_series',
        title: 'Indian Web Series',
        source: 'tmdb',
        type: 'tv',
        tmdbEndpoint: '/discover/tv',
        tmdbParams: { with_origin_country: 'IN', with_genres: '18,80', sort_by: 'popularity.desc' }
    },
    {
        id: 'top_rated_indian',
        title: 'Top Rated Indian Cinema',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_origin_country: 'IN', 'vote_average.gte': '7.5', 'vote_count.gte': '100', sort_by: 'vote_average.desc' }
    },
    {
        id: 'family_movie_night',
        title: 'Family Movie Night',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_genres: '10751', sort_by: 'popularity.desc' }
    },
    {
        id: 'thrillers_india',
        title: 'Edge-of-Seat Thrillers',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_genres: '53', sort_by: 'popularity.desc' }
    },
    {
        id: 'scifi_india',
        title: 'Sci-Fi & Fantasy',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_genres: '878,14', sort_by: 'popularity.desc' }
    },
    {
        id: 'kdrama_wave',
        title: 'K-Drama Wave',
        source: 'tmdb',
        type: 'tv',
        tmdbEndpoint: '/discover/tv',
        tmdbParams: { with_original_language: 'ko', sort_by: 'popularity.desc' }
    },
    {
        id: 'anime_world',
        title: 'Anime World',
        source: 'tmdb',
        type: 'tv',
        tmdbEndpoint: '/discover/tv',
        tmdbParams: { with_genres: '16', with_original_language: 'ja', sort_by: 'popularity.desc' }
    },
    {
        id: 'comedies_india',
        title: 'Laugh Out Loud Comedies',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_genres: '35', sort_by: 'popularity.desc' }
    }
];

const CATALOG_GLOBAL: CatalogRowConfig[] = [
    {
        id: 'trending_global',
        title: 'Trending Now',
        source: 'tmdb',
        type: 'all',
        isLarge: true,
        tmdbEndpoint: '/trending/all/day',
        tmdbParams: {}
    },
    {
        id: 'trending_netflix_global',
        title: 'Trending on Netflix',
        source: 'watchmode',
        type: 'all',
        watchmodeParams: { region: 'US', types: 'movie,tv_series', source_ids: '203', sort_by: 'relevance_desc', limit: 20 }
    },
    {
        id: 'trending_prime_global',
        title: 'Trending on Prime Video',
        source: 'watchmode',
        type: 'all',
        watchmodeParams: { region: 'US', types: 'movie,tv_series', source_ids: '26', sort_by: 'relevance_desc', limit: 20 }
    },
    {
        id: 'trending_disney_global',
        title: 'Trending on Disney+',
        source: 'watchmode',
        type: 'all',
        watchmodeParams: { region: 'US', types: 'movie,tv_series', source_ids: '337', sort_by: 'relevance_desc', limit: 20 }
    },
    {
        id: 'trending_hbo_global',
        title: 'Trending on HBO Max',
        source: 'watchmode',
        type: 'all',
        watchmodeParams: { region: 'US', types: 'movie,tv_series', source_ids: '387', sort_by: 'relevance_desc', limit: 20 }
    },
    {
        id: 'apple_global',
        title: 'Apple TV+ Originals',
        source: 'watchmode',
        type: 'all',
        watchmodeParams: { region: 'US', types: 'movie,tv_series', source_ids: '371', sort_by: 'relevance_desc', limit: 20 }
    },
    {
        id: 'popular_netflix_global',
        title: 'Popular on Netflix',
        source: 'watchmode',
        type: 'all',
        watchmodeParams: { region: 'US', types: 'movie,tv_series', source_ids: '203', sort_by: 'popularity_desc', limit: 20 }
    },
    {
        id: 'popular_hbo_global',
        title: 'Popular on HBO Max',
        source: 'watchmode',
        type: 'all',
        watchmodeParams: { region: 'US', types: 'movie,tv_series', source_ids: '387', sort_by: 'popularity_desc', limit: 20 }
    },
    {
        id: 'blockbuster_movies',
        title: 'Blockbuster Movies',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { sort_by: 'revenue.desc', 'vote_count.gte': '1000' }
    },
    {
        id: 'action_movies',
        title: 'High Octane Action',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_genres: '28,12', sort_by: 'popularity.desc' }
    },
    {
        id: 'scifi_global',
        title: 'Sci-Fi & Fantasy',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_genres: '878,14', sort_by: 'popularity.desc' }
    },
    {
        id: 'award_dramas',
        title: 'Award-Winning Dramas',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_genres: '18', 'vote_average.gte': '7.5', 'vote_count.gte': '1000', sort_by: 'vote_average.desc' }
    },
    {
        id: 'horror_movies',
        title: 'Late Night Horror',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_genres: '27', sort_by: 'popularity.desc' }
    },
    {
        id: 'comedies_global',
        title: 'Laugh Out Loud Comedies',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_genres: '35', sort_by: 'popularity.desc', 'vote_count.gte': '200' }
    },
    {
        id: 'binge_tv',
        title: 'Binge-Worthy TV Shows',
        source: 'tmdb',
        type: 'tv',
        tmdbEndpoint: '/discover/tv',
        tmdbParams: { sort_by: 'popularity.desc', 'vote_count.gte': '500' }
    },
    {
        id: 'crime_mystery_tv',
        title: 'Gripping Crime & Mystery',
        source: 'tmdb',
        type: 'tv',
        tmdbEndpoint: '/discover/tv',
        tmdbParams: { with_genres: '80,9648', sort_by: 'popularity.desc' }
    },
    {
        id: 'kdrama_global',
        title: 'K-Drama Wave',
        source: 'tmdb',
        type: 'tv',
        tmdbEndpoint: '/discover/tv',
        tmdbParams: { with_original_language: 'ko', sort_by: 'popularity.desc' }
    },
    {
        id: 'anime_global',
        title: 'Anime World',
        source: 'tmdb',
        type: 'tv',
        tmdbEndpoint: '/discover/tv',
        tmdbParams: { with_genres: '16', with_original_language: 'ja', sort_by: 'popularity.desc' }
    },
    {
        id: 'family_global',
        title: 'Family Movie Night',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_genres: '10751', sort_by: 'popularity.desc' }
    },
    {
        id: 'bollywood_global',
        title: 'Bollywood Hits',
        source: 'tmdb',
        type: 'movie',
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_original_language: 'hi', sort_by: 'popularity.desc' }
    }
];

export default {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
        if (request.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
        if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method Not Allowed', { status: 405, headers: CORS_HEADERS });

        const url = new URL(request.url);
        const path = url.pathname;
        const searchParams = url.searchParams;

        // Get identifiers for rate limiting
        const userEmail = request.headers.get('X-User-Email');
        const clientIP = request.headers.get('CF-Connecting-IP') || 'unknown';
        const adminKey = request.headers.get('X-Admin-Key') || url.searchParams.get('admin_key');

        // --- BYPASS CHECK (Admins) ---
        const BYPASS_KEY = 'V1B3_ADMIN_BYPASS_TOKEN_2026';
        const isBypassed = adminKey === BYPASS_KEY;

        // --- RATE LIMITING ---
        if (!isBypassed) {
            // Check IP-based rate limit first (prevents single attacker)
            const ipLimit = await checkRateLimit(env.CACHE, `ip:${clientIP}`, RATE_LIMITS.perIP.limit, RATE_LIMITS.perIP.window);
            if (!ipLimit.allowed) {
                return new Response(JSON.stringify({
                    error: 'Rate limit exceeded',
                    retry_after: Math.ceil(ipLimit.retry_after),
                    limit: RATE_LIMITS.perIP.limit
                }), { status: 429, headers: CORS_HEADERS });
            }

            // Check user-based rate limit if authenticated (more generous)
            if (userEmail) {
                const userLimit = await checkRateLimit(env.CACHE, `user:${userEmail}`, RATE_LIMITS.perUser.limit, RATE_LIMITS.perUser.window);
                if (!userLimit.allowed) {
                    return new Response(JSON.stringify({
                        error: 'Rate limit exceeded',
                        retry_after: Math.ceil(userLimit.retry_after),
                        limit: RATE_LIMITS.perUser.limit
                    }), { status: 429, headers: CORS_HEADERS });
                }
            }
        }

        // --- ROUTER ---

        // /movie/:id or /tv/:id
        if (path.match(/^\/(movie|tv)\/\d+$/)) {
            return handleDetails(request, path, searchParams, env, ctx);
        }

        // /trending/:type/:time
        if (path.match(/^\/trending\/(movie|tv|all)\/(day|week)$/)) {
            return handleGeneric(request, path, searchParams, env, ctx, TTL.TRENDING);
        }

        // NEW: /regional/:type/:country/:list
        // e.g. /regional/movie/IN/trending
        if (path.match(/^\/regional\/(movie|tv)\/[A-Z]{2}\/(trending|popular|top_rated)$/)) {
            return handleRegional(request, path, searchParams, env, ctx);
        }

        // /movie/:list or /tv/:list
        if (path.match(/^\/(movie|tv)\/(now_playing|popular|top_rated|upcoming|airing_today|on_the_air)$/)) {
            return handleGeneric(request, path, searchParams, env, ctx, TTL.DISCOVER);
        }

        // /discover/movie or /discover/tv
        if (path.startsWith('/discover/')) {
            return handleGeneric(request, path, searchParams, env, ctx, TTL.DISCOVER);
        }

        // /batch
        if (path === '/batch') {
            return handleBatch(request, searchParams, env, ctx);
        }

        // /catalog/purge
        if (path === '/catalog/purge' && isBypassed) {
            const region = searchParams.get('region');
            if (region) {
                await env.CACHE.delete(`catalog:${region}`);
                return new Response(JSON.stringify({ success: true, message: `Purged catalog:${region}` }), { status: 200, headers: CORS_HEADERS });
            } else {
                await env.CACHE.delete('catalog:IN');
                await env.CACHE.delete('catalog:GLOBAL');
                return new Response(JSON.stringify({ success: true, message: 'Purged all catalogs' }), { status: 200, headers: CORS_HEADERS });
            }
        }

        // /catalog
        if (path === '/catalog') {
            return handleCatalog(searchParams, env);
        }

        // /trakt/recommendations/:type/:id
        if (path.startsWith('/trakt/recommendations/')) {
            const pathParts = path.split('/');
            const type = pathParts[3];
            const id = pathParts[4];

            if (!type || !id) return errorResponse('Missing type or ID in path');
            if (type !== 'movie' && type !== 'tv') return errorResponse('Invalid type');

            return handleTraktRecommendation(request, type, id, env, ctx);
        }

        // /image/ proxy
        if (path.startsWith('/image/')) {
            return handleImageProxy(path, searchParams, env);
        }

        // /tv/:id/season/:season_number
        if (path.match(/^\/tv\/\d+\/season\/\d+$/)) {
            return handleSeason(request, path, searchParams, env, ctx);
        }

        return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
    },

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

        // Full catalog build (runs every execution, but KV TTL = 3 days
        // means it only actually calls APIs when KV expires)
        for (const region of ['IN', 'GLOBAL']) {
            const kvKey = `catalog:${region}`;
            try {
                const existing = await env.CACHE.get(kvKey);
                if (existing) {
                    console.log(`[Cron] Catalog ${region} still fresh, skipping`);
                    continue; // KV entry still valid, don't rebuild
                }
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

    // 2. Request Deduplication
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

async function handleImageProxy(path: string, params: URLSearchParams, env: Env) {
    const cleanPath = path.replace('/image', '');
    const url = `https://image.tmdb.org${cleanPath}`;

    const resp = await fetch(url);
    const newHeaders = new Headers(resp.headers);
    newHeaders.set('Access-Control-Allow-Origin', '*');

    return new Response(resp.body, {
        status: resp.status,
        headers: newHeaders
    });
}

async function handleSeason(request: Request, path: string, params: URLSearchParams, env: Env, ctx: ExecutionContext) {
    const cacheKey = new Request(new URL(`${request.url.split('?')[0]}?${params.toString()}`));
    const cache = caches.default;
    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) return cachedResponse;

    return dedupFetch(cacheKey.url, async () => {
        const data = await fetchTMDB(path, params, env);
        if (!data) return errorResponse('Failed to fetch from TMDB');

        const mapped = mapSeason(data);
        const response = jsonResponse(mapped, false, TTL.DETAILS);
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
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
        const lookupRes = await fetch(lookupUrl, {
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

        const relatedRes = await fetch(relatedUrl, {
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
        const res = await fetch(url, { headers });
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
            } else if (row.source === 'flixpatrol') {
                config.flixpatrolParams = {
                    platform: row.params?.platform,
                    media_type: row.params?.media_type || row.content_type || 'all'
                };
            }
            
            return config;
        });
    } catch (err: any) {
        console.error(`Failed to fetch homepage collections from Supabase:`, err.message || err);
        return [];
    }
}

async function fetchFlixpatrolRow(config: CatalogRowConfig, region: string, env: Env) {
    if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
        console.warn('Supabase credentials missing, cannot fetch FlixPatrol row');
        return [];
    }

    const p = config.flixpatrolParams || {};
    const platform = p.platform || 'all';
    const mediaType = p.media_type || 'all';

    // Construct PostgREST query url
    let url = `${env.SUPABASE_URL}/rest/v1/daily_streaming_charts?select=tmdb_id,media_type,title&region=eq.${region}&order=rank.asc`;
    if (platform && platform !== 'all' && platform !== 'overall') {
        url += `&platform=ilike.%25${platform}%25`;
    }
    if (mediaType === 'movie' || mediaType === 'tv') {
        url += `&media_type=eq.${mediaType}`;
    }

    const headers: Record<string, string> = {
        'apikey': env.SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${env.SUPABASE_ANON_KEY}`,
    };

    const res = await fetch(url, { headers });
    if (!res.ok) {
        console.error(`Supabase returned status ${res.status} for FlixPatrol row ${config.title}`);
        return [];
    }
    const data: any = await res.json();
    const items = data || [];

    // Hydrate each title with TMDB data
    const hydrated = await Promise.all(
        items.slice(0, 20).map(async (item: any) => {
            let tmdbId = item.tmdb_id;
            const type = item.media_type === 'movie' ? 'movie' : 'tv';

            if (!tmdbId && item.title) {
                // Fallback: Perform a real-time TMDB search for the title
                console.log(`[Worker] Falling back to real-time TMDB search for title: "${item.title}" (${type})`);
                const searchParams = new URLSearchParams();
                searchParams.set('query', item.title);
                const searchEndpoint = type === 'movie' ? '/search/movie' : '/search/tv';
                try {
                    const searchResult = await fetchTMDB(searchEndpoint, searchParams, env);
                    if (searchResult && searchResult.results && searchResult.results.length > 0) {
                        // Match the title using simple case-insensitive matching
                        const cleanTitle = item.title.toLowerCase().replace(/[^a-z0-9]/g, '');
                        const matched = searchResult.results.find((candidate: any) => {
                            const candTitle = (candidate.title || candidate.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                            const candOrigTitle = (candidate.original_title || candidate.original_name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                            return candTitle === cleanTitle || candOrigTitle === cleanTitle;
                        }) || searchResult.results[0]; // fallback to first result if no exact match

                        if (matched) {
                            tmdbId = matched.id;
                            console.log(`[Worker] Resolved "${item.title}" to TMDB ID ${tmdbId} during runtime hydration`);
                        }
                    }
                } catch (e: any) {
                    console.error(`[Worker] Runtime search fallback failed for "${item.title}":`, e.message || e);
                }
            }

            if (!tmdbId) return null;
            const details = await fetchTMDB(`/${type}/${tmdbId}`, new URLSearchParams(), env);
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

async function buildCatalog(region: string, env: Env) {
    let configs = await fetchHomepageCollections(region, env);
    if (configs.length === 0) {
        console.warn(`Falling back to static catalog configs for region: ${region}`);
        configs = region === 'IN' ? CATALOG_IN : CATALOG_GLOBAL;
    }
    const rows = [];

    for (const config of configs) {
        let items = [];
        try {
            if (config.source === 'watchmode') {
                items = await fetchWatchmodeRow(config, env);
            } else if (config.source === 'flixpatrol') {
                items = await fetchFlixpatrolRow(config, region, env);
            } else {
                items = await fetchTmdbRow(config, env);
            }
            rows.push({
                id: config.id,
                title: config.title,
                type: config.type,
                isLarge: config.isLarge || false,
                items: items
            });
        } catch (e: any) {
            console.error(`Error building row ${config.title}:`, e.message || e);
            rows.push({
                id: config.id,
                title: config.title,
                type: config.type,
                isLarge: config.isLarge || false,
                items: []
            });
        }
    }
    return { rows, builtAt: new Date().toISOString() };
}

async function fetchWatchmodeRow(config: CatalogRowConfig, env: Env) {
    const p = config.watchmodeParams!;
    const url = `https://api.watchmode.com/v1/list-titles/?apiKey=${env.WATCHMODE_API_KEY}&region=${p.region}&types=${p.types}&sort_by=${p.sort_by || 'relevance_desc'}&limit=${p.limit || 20}${p.source_ids ? `&source_ids=${p.source_ids}` : ''}${p.genres ? `&genres=${p.genres}` : ''}`;

    const res = await fetch(url);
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
    const params = new URLSearchParams(config.tmdbParams || {});
    const data = await fetchTMDB(config.tmdbEndpoint!, params, env);
    if (!data || !data.results) return [];
    return mapResults(data.results, 24);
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
    const sliced = limit ? results.slice(0, limit) : results;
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
            const resp = await fetch(url, { signal: AbortSignal.timeout(4000) });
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
