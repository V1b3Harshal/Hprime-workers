import { ExecutionContext, KVNamespace, ScheduledEvent } from '@cloudflare/workers-types';

export interface Env {
    GROQ_API_KEY?: string;
    CACHE: KVNamespace;
    AI: any;
}

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-User-Email, X-Admin-Key',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
};

// Caching TTL: 12 Hours (43200 seconds)
const CACHE_TTL = 43200;
const CACHE_VERSION = 'v10'; // Increment to bust cache

// Rate Limiting: 20 AI requests per hour per user
const RATE_LIMIT = { limit: 20, window: 3600 };

// Fallback categories if AI fails
const FALLBACK_CATEGORIES = [
    { title: "Trending Worldwide", params: { sort_by: "popularity.desc" } },
    { title: "Top Rated Classics", params: { sort_by: "vote_average.desc", "vote_count.gte": 5000, primary_release_date_lte: "2020-12-31" } },
    { title: "Hidden Gems", params: { sort_by: "vote_average.desc", "vote_count.gte": 500, "vote_count.lte": 2000 } }
];

// Request deduplication for identical AI calls
const pendingRequests = new Map<string, Promise<any>>();

export default {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
        if (request.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
        if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: CORS_HEADERS });

        const adminKey = request.headers.get('X-Admin-Key');
        const BYPASS_KEY = 'V1B3_ADMIN_BYPASS_TOKEN_2026';
        const isBypassed = adminKey === BYPASS_KEY;

        let body: any = {};
        try {
            body = await request.json();
        } catch (e) {
            return new Response('Invalid JSON', { status: 400, headers: CORS_HEADERS });
        }

        const mode = body.mode || 'curate'; // 'recommend' | 'curate'
        const userEmail = request.headers.get('X-User-Email') || getClientIP(request);

        // --- RATE LIMITING ---
        if (!isBypassed && env.CACHE && userEmail) {
            const limitCheck = await checkRateLimit(env.CACHE, userEmail, RATE_LIMIT.limit, RATE_LIMIT.window);
            if (!limitCheck.allowed) {
                return new Response(JSON.stringify({
                    error: 'Rate limit exceeded',
                    retry_after: Math.ceil(limitCheck.retry_after),
                    limit: RATE_LIMIT.limit
                }), { status: 429, headers: CORS_HEADERS });
            }
        } else if (isBypassed) {
            console.log(`Bypassing rate limit for Admin AI request`);
        }

        // --- FAST PATH: Serve pre-curated categories from Cron if available ---
        if (mode === 'curate' && env.CACHE) {
            try {
                const prefetched = await env.CACHE.get('curated:global', 'json') as any;
                if (prefetched && prefetched.categories) {
                    const headers = new Headers({
                        ...CORS_HEADERS,
                        'Content-Type': 'application/json',
                        'Cache-Control': `public, s-maxage=${CACHE_TTL}`,
                        'X-Cache-Status': 'PREFETCH'
                    });
                    return new Response(JSON.stringify(prefetched), { headers });
                }
            } catch (e) {
                console.error('KV pre-fetch read error', e);
            }
        }

        // --- SMART CACHING (Hash Body) ---
        const bodyStr = JSON.stringify(body);
        const hash = await generateHash(bodyStr + CACHE_VERSION);

        // Cloudflare's native Cache API only accepts GET requests
        // Workaround: We cache the POST result against a unique internal GET URL based on the body hash
        const cacheUrl = new URL(`https://mock.local/cache/${hash}`);
        const cacheRequest = new Request(cacheUrl.toString());
        const cache = caches.default;

        try {
            const cachedResponse = await cache.match(cacheRequest);
            if (cachedResponse) {
                // Ensure CORS headers exist when serving from cache
                const newHeaders = new Headers(cachedResponse.headers);
                newHeaders.set('X-Cache-Status', 'HIT');
                return new Response(cachedResponse.body, { headers: newHeaders });
            }
        } catch (e) { console.error('Cache read error', e); }

        // --- DEDUPLICATION ---
        const dedupKey = `${mode}:${hash}`;
        if (pendingRequests.has(dedupKey)) {
            const result = await pendingRequests.get(dedupKey);
            return new Response(JSON.stringify(result), {
                headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'X-Cache-Status': 'DEDUP' }
            });
        }

        const aiPromise = (async (): Promise<any> => {
            let result: any = {};
            try {
                if (mode === 'recommend') {
                    result = await handleRecommend(env, body.context, body.user_history, body.region);
                } else if (mode === 'curate') {
                    result = await handleCurate(env, body.region);
                } else {
                    return { error: 'Invalid Mode' };
                }

                // Validate AI output
                if (result.params && !validateTMDBParams(result.params)) {
                    console.warn('Invalid AI params, using fallback');
                    result = { categories: FALLBACK_CATEGORIES, source: 'fallback' };
                }
                return result;
            } catch (error: any) {
                console.error('AI Error:', error);
                return { categories: FALLBACK_CATEGORIES, source: 'fallback', error: error.message };
            }
        })();

        pendingRequests.set(dedupKey, aiPromise);

        let result: any;
        try {
            result = await aiPromise;
        } finally {
            pendingRequests.delete(dedupKey);
        }

        if (result.error === 'Invalid Mode') {
            return new Response('Invalid Mode', { status: 400, headers: CORS_HEADERS });
        }

        const finalResponse = new Response(JSON.stringify(result), {
            headers: {
                ...CORS_HEADERS,
                'Content-Type': 'application/json',
                'Cache-Control': `public, s-maxage=${CACHE_TTL}`,
                'X-Cache-Status': 'MISS'
            }
        });

        // --- CACHE WRITE ---
        // Only cache valid non-error responses for AI
        if (result.categories !== FALLBACK_CATEGORIES) {
            ctx.waitUntil(cache.put(cacheRequest, finalResponse.clone()));
        }

        return finalResponse;
    },

    // --- CRON TRIGGER: Runs every hour to pre-generate curated categories ---
    async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
        console.log(`[Cron] Starting scheduled curation at ${event.scheduledTime}`);
        try {
            const result = await handleCurate(env);
            if (result.categories && result.categories !== FALLBACK_CATEGORIES) {
                await env.CACHE.put('curated:global', JSON.stringify(result), { expirationTtl: 7200 }); // 2h overlap
                console.log('[Cron] Curated categories refreshed and stored in KV');
            } else {
                console.warn('[Cron] Curated result was empty or fallback; skipping KV write');
            }
        } catch (e: any) {
            console.error('[Cron] Scheduled curation failed:', e.message || e);
        }
    }
};

// --- HANDLERS ---

async function handleRecommend(env: Env, userContext: string, history: string, region?: string) {
    const regionContext = region ? `\nUSER REGION: ${region} (Prioritize content from this region if relevant)` : '';

    const systemPrompt = `
    You are a TMDB API Expert that translates user preferences into valid TMDB Discovery Filters.
    
    TMDB RULES:
    - Genre IDs: 28(Action), 12(Adventure), 16(Animation), 35(Comedy), 80(Crime), 99(Doc), 18(Drama), 10751(Family), 14(Fantasy), 36(History), 27(Horror), 10402(Music), 9648(Mystery), 10749(Romance), 878(SciFi), 53(Thriller), 10752(War), 37(Western).
    - Sort Options: popularity.desc, vote_average.desc, primary_release_date.desc, revenue.desc.
    - Dates: Format YYYY-MM-DD.
    - CRITICAL: Do NOT use text for 'with_keywords'. Use ONLY numeric IDs or OMIT completely.
    - CRITICAL: If using 'vote_average.desc' sort, you MUST add "vote_count.gte": 1000 to avoid obscure films.
    - PREFER 'popularity.desc' over 'vote_average.desc' for general recommendations.
    - VIBE ANALYSIS:
      - For "Terrorism", "Spies", "Dark", "Violent", "Serious" → EXCLUDE Comedy(35) and Family(10751) genres.
      - For "Romance", "Lighthearted" → EXCLUDE Horror(27).
    - REGIONAL CONTENT:
      - Use 'with_origin_country' for regional content (e.g. "IN" for India, "KR" for Korea).
      - Use 'with_original_language' (e.g. "hi" for Hindi, "ko" for Korean).
    
    OUTPUT FORMAT (JSON only, no markdown):
    {
        "params": {
            "with_genres": "comma separated IDs (max 2)",
            "without_genres": "comma separated IDs",
            "with_keywords": "comma separated numeric IDs only (optional)",
            "with_origin_country": "ISO code (e.g. IN, KR, JP) (optional)",
            "with_original_language": "ISO code (e.g. hi, ko, ja) (optional)",
            "sort_by": "string",
            "primary_release_date.gte": "YYYY-MM-DD (optional)",
            "vote_average.gte": number (optional),
            "vote_count.gte": number (required if using vote_average.desc sort)
        },
        "reason": "Brief explanation"
    }
    `;

    const userPrompt = `USER CONTEXT: "${userContext}"${regionContext}\nUSER HISTORY: "${history || 'None'}"`;

    try {
        const aiResponse = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt }
            ],
            temperature: 0.3,
            max_tokens: 500
        });

        const text = aiResponse.response;
        return JSON.parse(text);
    } catch (e) {
        console.error('AI error:', e);
        return { params: FALLBACK_CATEGORIES[0].params, reason: "Fallback recommendation", source: "fallback" };
    }
}

async function handleCurate(env: Env, region?: string) {
    const regionContext = region ? `\nREGION: ${region} - Include at least one category showcasing ${region} cinema.` : '';

    const systemPrompt = `
    Generate 5 unique, creative, and specific movie categories for a streaming home page.
    Avoid generic titles. Be creative like Netflix.
    
    EXAMPLES:
    - "Dystopian Futures Powered by AI"
    - "Relentless 90s Crime Thrillers"
    - "Cozy Comfort Movies for Rainy Days"
    - "Bollywood's Hidden Masterpieces" (if region is India)
    - "Korean Revenge Thrillers" (if region is Korea)
    ${regionContext}
    
    For each category, provide valid TMDB Discovery Filters.
    CRITICAL RULES:
    - Use 'popularity.desc' sort for most categories
    - If using 'vote_average.desc', add "vote_count.gte": 1000
    - For regional categories, use 'with_origin_country' and 'with_original_language'
    - NO text keywords, only numeric IDs or omit
    
    OUTPUT (JSON only):
    {
        "categories": [
            {
                "title": "Category Title",
                "params": { ...TMDB filters... }
            }
        ]
    }
    `;

    try {
        const aiResponse = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
            messages: [{ role: 'system', content: systemPrompt }],
            temperature: 0.7,
            max_tokens: 1000
        });

        const text = aiResponse.response;
        const parsed = JSON.parse(text);
        return parsed.categories || parsed; // Handle both formats
    } catch (e) {
        console.error('AI error:', e);
        return { categories: FALLBACK_CATEGORIES, source: "fallback" };
    }
}

// --- HELPERS ---

async function checkRateLimit(cache: KVNamespace, identifier: string, limit: number, window: number) {
    const currentWindow = Math.floor(Date.now() / 1000 / window);
    const limitKey = `ratelimit:curator:${identifier}:${currentWindow}`;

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

function validateTMDBParams(params: any): boolean {
    const validGenres = [28, 12, 16, 35, 80, 99, 18, 10751, 14, 36, 27, 10402, 9648, 10749, 878, 53, 10752, 37];
    const validSorts = ['popularity.desc', 'vote_average.desc', 'primary_release_date.desc', 'revenue.desc'];

    // Check genres
    if (params.with_genres) {
        const genres = params.with_genres.split(',').map((g: string) => parseInt(g.trim()));
        if (!genres.every((g: number) => validGenres.includes(g))) return false;
    }

    // Check sort
    if (params.sort_by && !validSorts.includes(params.sort_by)) return false;

    // Enforce vote_count.gte when using vote_average.desc
    if (params.sort_by === 'vote_average.desc' && typeof params['vote_count.gte'] !== 'number') {
        params['vote_count.gte'] = 1000; // Auto-fix
    }

    // Reject text keywords
    if (params.with_keywords && /[a-zA-Z]/.test(params.with_keywords)) {
        delete params.with_keywords; // Strip invalid keywords
    }

    return true;
}

function getClientIP(request: Request): string {
    return request.headers.get('CF-Connecting-IP') || 'unknown';
}

async function generateHash(message: string) {
    const msgBuffer = new TextEncoder().encode(message);
    const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}
