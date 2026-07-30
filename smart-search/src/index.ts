import { ExecutionContext, KVNamespace } from '@cloudflare/workers-types';
import { Hono } from 'hono';
import { cors } from 'hono/cors';

// --- TYPES ---
export interface Env {
    AI: any;
    VECTORIZE: any;
    TMDB_API_KEY: string;
    TMDB_API_KEYS?: string; // Comma-separated list for rotation
    GROQ_API_KEY?: string;
    EXA_API_KEY?: string;
    CACHE: KVNamespace;
}

// --- CONSTANTS ---
const CACHE_TTL = 3600; // 1 Hour

// Lowercase mapping for easier matching
const GENRE_MAP: { [key: string]: number } = {
    'action': 28, 'adventure': 12, 'animation': 16, 'comedy': 35,
    'crime': 80, 'documentary': 99, 'drama': 18, 'family': 10751,
    'fantasy': 14, 'history': 36, 'horror': 27, 'music': 10402,
    'mystery': 9648, 'romance': 10749, 'science fiction': 878, 'sci-fi': 878,
    'tv movie': 10770, 'thriller': 53, 'war': 10752, 'western': 37
};

// --- SAFETY BLOCKLIST ---
const SAFETY_BLOCKLIST = [
    'porn', 'sex', 'nsfw', 'xxx', 'hentai', 'gore', 'suicide', 'kill myself',
    'hack', 'exploit', 'threat', 'bomb', 'terrorist', 'drug', 'cocaine', 'heroin',
    'nude', 'naked', 'erotic'
];

const app = new Hono<{ Bindings: Env }>();

// --- MIDDLEWARE ---
app.use('*', cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['*'],
    exposeHeaders: ['*'],
    maxAge: 86400,
}));

// --- STRICT ORIGIN & ROUTER LOCK MIDDLEWARE ---
app.use('*', async (c, next) => {
    const origin = c.req.header('origin') || '';
    const referer = c.req.header('referer') || '';
    const userAgent = (c.req.header('user-agent') || '').toLowerCase();
    const routerEngine = c.req.header('X-Router-Engine');
    const adminKey = c.req.header('X-Admin-Key') || c.req.query('admin_key');

    const BYPASS_KEY = 'V1B3_ADMIN_BYPASS_TOKEN_2026';
    if (adminKey === BYPASS_KEY) {
        await next();
        return;
    }

    const allowedOrigins = ['hprime.xyz', 'app.hprime.xyz', 'localhost'];
    const isAllowedOrigin = allowedOrigins.some(domain => origin.includes(domain) || referer.includes(domain));
    const isCapacitorNative = userAgent.includes('capacitor') || c.req.header('x-capacitor-server-url');
    const isRoutedViaHPrime = routerEngine === 'Hono-Cloudflare-Worker';

    if (!isAllowedOrigin && !isCapacitorNative && !isRoutedViaHPrime) {
        return c.json({ error: 'Access denied. Direct worker invocation restricted to HPRIME app.' }, 403);
    }

    await next();
});

// --- CONFIG ---
const RATE_LIMITS = {
    agent: { limit: 10, window: 3600 },   // 10 AI searches per hour
    library: { limit: 100, window: 3600 } // 100 DB lookups per hour
};

// --- API KEY ROTATION ---
function getNextTMDBKey(env: Env): string {
    if (!env.TMDB_API_KEYS) return env.TMDB_API_KEY;
    const keys = env.TMDB_API_KEYS.split(',').map(k => k.trim()).filter(Boolean);
    if (keys.length === 0) return env.TMDB_API_KEY;
    const index = Math.floor(Date.now() / 1000) % keys.length;
    return keys[index];
}

// --- MAIN SEARCH AGENT ---
app.post('/search/agent', async (c) => {
    let body: any = {};
    try { body = await c.req.json(); } catch (e) { return c.json({ error: 'Invalid JSON' }, 400); }

    const query = (body.query || '').trim();
    const mode = (body.mode || 'agent') as 'agent' | 'library';
    const userEmail = c.req.header('X-User-Email');
    const adminKey = c.req.header('X-Admin-Key');

    if (!query) return c.json({ error: 'Missing query' }, 400);

    // --- BYPASS CHECK (Admins) ---
    const BYPASS_KEY = 'V1B3_ADMIN_BYPASS_TOKEN_2026';
    const isBypassed = adminKey === BYPASS_KEY;

    // 0. SAFETY CHECK
    const lowerQuery = query.toLowerCase();
    if (SAFETY_BLOCKLIST.some(term => lowerQuery.includes(term))) {
        return c.json({
            error: 'Safety Violation',
            message: 'Your query contains prohibited terms. HPRIME is safe.',
            type: 'safety_block'
        }, 403);
    }

    // 1. RATE LIMITING
    if (!isBypassed && c.env.CACHE && userEmail) {
        const limitConfig = RATE_LIMITS[mode] || RATE_LIMITS.agent;
        const limitKey = `ratelimit:${mode}:${userEmail}`;
        const currentHour = Math.floor(Date.now() / 1000 / 3600);
        const windowKey = `${limitKey}:${currentHour}`;
        const windowCountStr = await c.env.CACHE.get(windowKey);
        const windowCount = windowCountStr ? parseInt(windowCountStr) : 0;
        if (windowCount >= limitConfig.limit) {
            return c.json({ error: 'Rate limit exceeded' }, 429);
        }
        await c.env.CACHE.put(windowKey, (windowCount + 1).toString(), { expirationTtl: 3600 });
    } else if (isBypassed) {
        console.log(`Bypassing rate limit for Admin Search: ${mode}`);
    }

    const cacheKey = `agent:v23:${mode}:${sanitizeInput(query).toLowerCase()}`;
    if (c.env.CACHE && mode !== 'library') {
        const cached = await c.env.CACHE.get(cacheKey, 'json');
        if (cached) return c.json({ ...cached, cached: true });
    }

    try {
        const tmdbMod = { ...c.env, TMDB_API_KEY: getNextTMDBKey(c.env) };

        if (mode === 'library') {
            let results = await searchTMDBMulti(tmdbMod, query);
            if (results.length === 0 && query.length > 3) {
                const repairedQuery = await runSmartRepair(c.env, query);
                if (repairedQuery && repairedQuery !== query) {
                    results = await searchTMDBMulti(tmdbMod, repairedQuery);
                }
            }
            const responsePayload = { type: 'library', items: [], matches: results };
            if (c.env.CACHE) {
                c.executionCtx.waitUntil(saveSearchHistory(c.env, userEmail, query, mode));
            }
            return c.json(responsePayload);
        }

        // AGENT MODE
        // OPTIMIZATION: Check if this is a "vibe" search or a simple title search
        // If it's short (like "Inception" or "Brad Pitt"), don't waste Exa credits.
        const isVibeSearch = query.split(' ').length > 3 || query.length > 20;

        let exaResults: string[] = [];
        let tmdbDirect: any[] = [];
        let personMatch: any = null;

        if (isVibeSearch) {
            exaResults = await searchExa(query, c.env);
        }

        // If Exa found movies, fetch their posters. Otherwise fallback to TMDB keyword search.
        if (exaResults.length > 0) {
            const tmdbFetches = await Promise.all(
                exaResults.map(title => searchTMDBFirstMatch(tmdbMod, title))
            );
            tmdbDirect = tmdbFetches.filter(Boolean);
        } else {
            // Fallback for simple queries, or if Exa returned nothing
            [tmdbDirect, personMatch] = await Promise.all([
                searchTMDBMulti(tmdbMod, query),
                searchTMDBPerson(tmdbMod, query)
            ]);
        }

        if (personMatch && personMatch.status === 'success' && personMatch.data) {
            const responsePayload = {
                type: 'entity',
                entity: personMatch.data.person,
                items: personMatch.data.items,
                message: `Found **${personMatch.data.person.name}**, known for ${personMatch.data.person.knownFor}.`,
                matches: [],
                metadata: {
                    source: 'tmdb_person_entity',
                    intent: 'entity',
                    model: 'tmdb-direct'
                }
            };
            if (c.env.CACHE) {
                await c.env.CACHE.put(cacheKey, JSON.stringify(responsePayload), { expirationTtl: 86400 });
                c.executionCtx.waitUntil(saveSearchHistory(c.env, userEmail, query, mode));
            }
            return c.json(responsePayload);
        }

        const targetGenreIds: number[] = [];
        const lowerQ = query.toLowerCase();
        for (const [gName, gId] of Object.entries(GENRE_MAP)) {
            if (lowerQ.includes(gName)) targetGenreIds.push(gId);
        }

        const context = {
            query: query,
            date: new Date().toISOString().split('T')[0],
            tmdb_matches: tmdbDirect.slice(0, 10),
            web_results: exaResults.length > 0 ? exaResults : []
        };

        const aiResponse = await runAgentReasoning(c.env, context);
        let finalItems = [...tmdbDirect];

        if (targetGenreIds.length > 0) {
            finalItems = finalItems.filter(item => item.genreIds?.some((id: number) => targetGenreIds.includes(id)));
        }

        if (aiResponse.suggested_titles?.length > 0) {
            const potentialNew = aiResponse.suggested_titles.filter((t: string) =>
                !finalItems.some(existing => existing.title.toLowerCase().includes(t.toLowerCase()))
            );
            const extraFetches = await Promise.all(
                potentialNew.slice(0, 8).map((t: string) => searchTMDBFirstMatch(tmdbMod, t))
            );
            extraFetches.forEach((item: any) => {
                if (item && !finalItems.some(existing => existing.id === item.id)) {
                    item.discovery_source = 'ai_agent';
                    finalItems.push(item);
                }
            });
        }

        const responsePayload = {
            type: 'chat',
            message: aiResponse.chat_message,
            items: finalItems.filter(item => item.discovery_source === 'ai_agent').slice(0, 10),
            matches: tmdbDirect.slice(0, 10),
            metadata: { used_exa: exaResults.length > 0 }
        };

        if (c.env.CACHE) {
            c.executionCtx.waitUntil(c.env.CACHE.put(cacheKey, JSON.stringify(responsePayload), { expirationTtl: CACHE_TTL }));
            c.executionCtx.waitUntil(saveSearchHistory(c.env, userEmail, query, mode));
        }

        return c.json(responsePayload);
    } catch (e: any) {
        console.error("Search Error:", e);
        return c.json({ error: e.message }, 500);
    }
});

async function saveSearchHistory(env: Env, userEmail: string | undefined, query: string, mode: 'agent' | 'library') {
    if (!userEmail || !env.CACHE || query.length <= 3) return;
    try {
        const historyKey = `history:${userEmail}`;
        const existingStr = await env.CACHE.get(historyKey);
        let history: any[] = existingStr ? JSON.parse(existingStr) : [];
        const newEntry = { text: query, type: mode === 'library' ? 'title' : 'query' };
        history = [newEntry, ...history.filter(h => h.text !== query)].slice(0, 10);
        await env.CACHE.put(historyKey, JSON.stringify(history));
    } catch (e) { /* ignore */ }
}

async function runSmartRepair(env: Env, query: string): Promise<string | null> {
    if (!env.GROQ_API_KEY) return null;
    const systemPrompt = `
    You are the HPRIME Search Repair Engine. 
    TASK: Identify if the user's movie/TV/actor/director search has a typo or misspelling. 
    If yes, return ONLY the corrected title/name.
    If no, return the original query.
    NO EXPLANTATIONS. NO PUNCTUATION unless part of title.
    Example: "Brad Pit" -> "Brad Pitt"
    Example: "Inseptun" -> "Inception"
    `;
    try {
        const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: "llama-3.1-8b-instant",
                messages: [{ role: "system", content: systemPrompt }, { role: "user", content: query }],
                temperature: 0.1,
                max_tokens: 20
            })
        });
        if (!resp.ok) return null;
        const data = await resp.json() as any;
        return data.choices[0].message.content.trim().replace(/['"]/g, '');
    } catch (e) { return null; }
}

app.get('/search/trending', async (c) => {
    const userEmail = c.req.header('X-User-Email');
    if (!userEmail || !c.env.CACHE) return c.json([]);
    try {
        const historyKey = `history:${userEmail}`;
        const historyStr = await c.env.CACHE.get(historyKey);
        if (historyStr) return c.json(JSON.parse(historyStr).slice(0, 10));
    } catch (e) { /* ignore */ }
    return c.json([]);
});

app.get('/search/suggest', async (c) => {
    const query = (c.req.query('q') || '').trim().toLowerCase();
    if (!query) return c.json({ data: [] });

    const cache = caches.default;
    const cacheKey = new Request(c.req.url);
    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) return cachedResponse;

    const matches = await searchTMDBMulti({ ...c.env, TMDB_API_KEY: getNextTMDBKey(c.env) }, query);
    const resPayload = { data: matches.slice(0, 5) };
    const response = c.json(resPayload, 200, {
        'Cache-Control': 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800'
    });
    c.executionCtx.waitUntil(cache.put(cacheKey, response.clone()));
    return response;
});

// AI & TMDB HELPERS
async function runAgentReasoning(env: Env, context: any) {
    const systemPrompt = "HPRIME Personal Curator. Output JSON ONLY: { \"chat_message\": \"...\", \"suggested_titles\": [\"Title (Year)\"] }";
    const userPrompt = JSON.stringify({ query: context.query, tmdb_current: context.tmdb_matches.map((m: any) => m.title), web_data: context.web_results });
    try {
        const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: "llama-3.3-70b-versatile",
                messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
                response_format: { type: "json_object" },
                temperature: 0.2
            })
        });
        const data = await resp.json() as any;
        return JSON.parse(data.choices[0].message.content);
    } catch (e) { return { chat_message: "Results based on your search.", suggested_titles: [] }; }
}

async function searchTMDBMulti(env: any, query: string) {
    const url = `https://api.themoviedb.org/3/search/multi?api_key=${env.TMDB_API_KEY}&query=${encodeURIComponent(query)}&include_adult=false&language=en-US`;
    const res = await fetch(url);
    if (!res.ok) return [];
    const data = await res.json() as any;
    return (data.results || [])
        .filter((i: any) => (i.media_type === 'movie' || i.media_type === 'tv') && i.poster_path)
        .map((m: any) => ({
            id: m.id, title: m.title || m.name, overview: m.overview, posterPath: m.poster_path,
            backdropPath: m.backdrop_path, mediaType: m.media_type,
            releaseDate: m.release_date || m.first_air_date,
            year: (m.release_date || m.first_air_date || "").split('-')[0],
            voteAverage: m.vote_average, genreIds: m.genre_ids
        }));
}

async function searchExa(query: string, env: Env): Promise<string[]> {
    if (!env.EXA_API_KEY) return [];

    // We don't import the SDK directly at the top level because it might contain Node.js specific code
    // that fails in Cloudflare Workers. We'll use the REST API approach for safety and speed.
    const url = 'https://api.exa.ai/search';
    try {
        const resp = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': env.EXA_API_KEY
            },
            body: JSON.stringify({
                query: `High quality movies or tv shows that match this description: ${query}`,
                useAutoprompt: true,
                numResults: 10,
                category: "entertainment",
            })
        });

        if (!resp.ok) {
            console.error("Exa Error:", await resp.text());
            return [];
        }

        const data = await resp.json() as any;

        // Exa returns titles of the web pages. We try to clean them up so TMDB can find them.
        // e.g. "Inception (2010) - IMDb" -> "Inception"
        let titles = (data.results || []).map((r: any) => {
            let t = r.title || "";
            // Clean common suffixes
            t = t.replace(/ - IMDb/i, '').replace(/ - Wikipedia/i, '').replace(/ \| Rotten Tomatoes/i, '');
            // Remove everything after a pipe or dash if it looks like a site name
            t = t.split(' | ')[0].split(' - ')[0];
            return t.trim();
        });

        // Remove duplicates
        return [...new Set<string>(titles)].filter(Boolean);
    } catch (e) {
        console.error("Exa Exception:", e);
        return [];
    }
}

function sanitizeInput(input: string): string { return input.replace(/[^\w\s\-\:]/gi, '').trim(); }

async function searchTMDBFirstMatch(env: any, query: string) {
    let cleanQ = query.replace(/\(\d{4}\)/, '').trim();
    const url = `https://api.themoviedb.org/3/search/multi?api_key=${env.TMDB_API_KEY}&query=${encodeURIComponent(cleanQ)}&include_adult=false&language=en-US`;
    try {
        const res = await fetch(url);
        const data = await res.json() as any;
        const results = (data.results || []).filter((i: any) => i.poster_path);
        if (results.length === 0) return null;
        let best = results[0];
        return {
            id: best.id, title: best.title || best.name, overview: best.overview, posterPath: best.poster_path,
            backdropPath: best.backdrop_path, mediaType: best.media_type,
            releaseDate: best.release_date || best.first_air_date,
            year: (best.release_date || best.first_air_date || "").split('-')[0],
            voteAverage: best.vote_average, genreIds: best.genre_ids
        };
    } catch (e) { return null; }
}

async function searchTMDBPerson(env: any, query: string) {
    const searchUrl = `https://api.themoviedb.org/3/search/person?api_key=${env.TMDB_API_KEY}&query=${encodeURIComponent(query)}&include_adult=false&language=en-US`;
    try {
        const searchRes = await fetch(searchUrl);
        const searchData = await searchRes.json() as any;
        const basicPerson = searchData.results?.[0];

        if (!basicPerson || basicPerson.popularity < 5) return { status: 'error' };

        // 2. Fetch Full Details (Bio, Known For)
        const detailsUrl = `https://api.themoviedb.org/3/person/${basicPerson.id}?api_key=${env.TMDB_API_KEY}&language=en-US`;
        const detailsRes = await fetch(detailsUrl);
        const detailsData = await detailsRes.json() as any;

        // 3. Fetch Combined Credits
        const creditsUrl = `https://api.themoviedb.org/3/person/${basicPerson.id}/combined_credits?api_key=${env.TMDB_API_KEY}&language=en-US`;
        const creditsRes = await fetch(creditsUrl);
        const creditsData = await creditsRes.json() as any;

        const works = (creditsData.cast || [])
            .filter((i: any) => i.poster_path && i.vote_count > 10)
            .sort((a: any, b: any) => {
                const dateA = a.release_date || a.first_air_date || '0000-00-00';
                const dateB = b.release_date || b.first_air_date || '0000-00-00';
                return dateB.localeCompare(dateA); // Newest First
            })
            .slice(0, 10)
            .map((m: any) => ({
                id: m.id,
                title: m.title || m.name,
                posterPath: m.poster_path,
                backdropPath: m.backdrop_path,
                mediaType: m.media_type,
                year: (m.release_date || m.first_air_date || "").split('-')[0],
                voteAverage: m.vote_average
            }));

        const personEntity = {
            id: basicPerson.id,
            name: basicPerson.name,
            profilePath: basicPerson.profile_path,
            knownFor: detailsData.known_for_department,
            biography: detailsData.biography || `Known for their work in ${detailsData.known_for_department}.`,
            popularity: basicPerson.popularity
        };

        return { status: 'success', data: { person: personEntity, items: works } };
    } catch (e) { return { status: 'error' }; }
}

export default app;
