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

// --- STRICT INTERNAL SIGNATURE & ROUTER LOCK MIDDLEWARE ---
app.use('*', async (c, next) => {
    // Enforce 64KB Request Body Limit
    const contentLength = c.req.header('content-length');
    if (contentLength && parseInt(contentLength, 10) > 64 * 1024) {
        return c.json({ error: 'Payload size exceeds 64KB limit' }, 413);
    }

    const signature = c.req.header('x-hprime-internal-signature') || c.req.header('X-HPrime-Internal-Signature');
    const adminKey = c.req.header('x-admin-key') || c.req.header('X-Admin-Key') || c.req.query('admin_key');

    const BYPASS_KEY = 'V1B3_ADMIN_BYPASS_TOKEN_2026';
    if (adminKey === BYPASS_KEY) {
        await next();
        return;
    }

    const INTERNAL_SIG = 'HPRIME_INTERNAL_EDGE_AUTH_2026_v9x7';
    if (signature !== INTERNAL_SIG) {
        return c.json({ error: 'Forbidden. Direct worker access is restricted.' }, 403);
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

    // Enforce authentication for search
    if (!isBypassed && !userEmail && !c.req.header('Authorization')) {
        return c.json({ error: 'Unauthorized. Sign in required to search.' }, 401);
    }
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
            const searchRes = await searchTMDBMulti(tmdbMod, query);
            let results = searchRes.matches || [];
            let people = searchRes.people || [];

            if (results.length === 0 && people.length === 0 && query.length > 3) {
                const repairedQuery = await runSmartRepair(c.env, query);
                if (repairedQuery && repairedQuery !== query) {
                    const repairedRes = await searchTMDBMulti(tmdbMod, repairedQuery);
                    results = repairedRes.matches || [];
                    people = repairedRes.people || [];
                }
            }

            return c.json({
                type: 'library',
                people: people,
                matches: results
            });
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
            items: finalItems.slice(0, 15),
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
    const tmdbKey = c.env.TMDB_API_KEY || 'b9a19e9c2768f2348d21366541f10447';
    const cacheKey = 'trending:searches:v2';

    if (c.env.CACHE) {
        try {
            const cached = await c.env.CACHE.get(cacheKey, 'json');
            if (cached) {
                return c.json(cached, 200, {
                    'Cache-Control': 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800'
                });
            }
        } catch { /* ignore */ }
    }

    try {
        const [mediaRes, peopleRes] = await Promise.all([
            fetch(`https://api.themoviedb.org/3/trending/all/day?api_key=${tmdbKey}&language=en-US`),
            fetch(`https://api.themoviedb.org/3/trending/person/day?api_key=${tmdbKey}&language=en-US`)
        ]);

        const mediaData = (mediaRes && mediaRes.ok) ? await mediaRes.json() as any : {};
        const peopleData = (peopleRes && peopleRes.ok) ? await peopleRes.json() as any : {};

        const mediaTitles = (mediaData?.results || [])
            .filter((m: any) => (m.title || m.name) && m.poster_path && ((m.vote_count || 0) > 10 || (m.popularity || 0) > 8))
            .map((m: any) => m.title || m.name)
            .slice(0, 16);

        const peopleNames = (peopleData?.results || [])
            .filter((p: any) => p.name && p.profile_path && (p.popularity || 0) > 7)
            .map((p: any) => p.name)
            .slice(0, 10);

        const iconicHits = [
            "Oppenheimer", "Severance", "Stranger Things", "Interstellar",
            "Breaking Bad", "The Dark Knight", "Game of Thrones", "Fight Club",
            "The Matrix", "Attack on Titan", "Inception", "Dune"
        ];

        const trendingList = Array.from(new Set([...mediaTitles, ...peopleNames, ...iconicHits]));

        const payload = {
            status: 'success',
            data: trendingList,
            categories: {
                trending: mediaTitles.slice(0, 12),
                people: peopleNames.slice(0, 8),
                hits: iconicHits
            },
            updatedAt: new Date().toISOString()
        };
        if (c.env.CACHE) {
            c.executionCtx.waitUntil(c.env.CACHE.put(cacheKey, JSON.stringify(payload), { expirationTtl: 86400 })); // 24 Hour TTL
        }

        return c.json(payload, 200, {
            'Cache-Control': 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800'
        });
    } catch {
        return c.json({
            status: 'fallback',
            data: ["Oppenheimer", "Severance", "Stranger Things", "Cillian Murphy", "Interstellar", "Breaking Bad"],
            updatedAt: new Date().toISOString()
        });
    }
});

app.get('/search/suggest', async (c) => {
    const query = (c.req.query('q') || '').trim().toLowerCase();
    if (!query) return c.json({ data: [] });

    const cache = caches.default;
    const cacheKey = new Request(c.req.url);
    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) return cachedResponse;

    const searchRes = await searchTMDBMulti({ ...c.env, TMDB_API_KEY: getNextTMDBKey(c.env) }, query);
    const resPayload = { data: (searchRes.matches || []).slice(0, 5) };
    const response = c.json(resPayload, 200, {
        'Cache-Control': 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800'
    });
    c.executionCtx.waitUntil(cache.put(cacheKey, response.clone()));
    return response;
});
// --- DEDICATED PERSON / ACTOR PROFILE & FILMOGRAPHY ENDPOINT ---
app.get('/person/:id', async (c) => {
    const personId = c.req.param('id');
    const tmdbKey = c.env.TMDB_API_KEY || 'b9a19e9c2768f2348d21366541f10447';
    try {
        const [personRes, creditsRes] = await Promise.all([
            fetch(`https://api.themoviedb.org/3/person/${personId}?api_key=${tmdbKey}&language=en-US`),
            fetch(`https://api.themoviedb.org/3/person/${personId}/combined_credits?api_key=${tmdbKey}&language=en-US`)
        ]);
        const personData = await personRes.json() as any;
        const creditsData = await creditsRes.json() as any;

        const castWorks = (creditsData.cast || []).filter((i: any) => i.poster_path);
        const crewWorks = (creditsData.crew || []).filter((i: any) => i.poster_path && (i.job === 'Director' || i.department === 'Directing' || i.department === 'Writing' || i.job === 'Producer'));
        const combined = [...castWorks, ...crewWorks];
        const unique = Array.from(new Map(combined.map((m: any) => [m.id, m])).values());
        unique.sort((a: any, b: any) => (b.vote_count || 0) - (a.vote_count || 0));

        const works = unique.map((m: any) => ({
            id: m.id,
            title: m.title || m.name,
            posterPath: m.poster_path,
            backdropPath: m.backdrop_path,
            mediaType: m.media_type || (m.first_air_date ? 'tv' : 'movie'),
            releaseDate: m.release_date || m.first_air_date || '',
            year: (m.release_date || m.first_air_date || "").split('-')[0],
            voteAverage: m.vote_average,
            voteCount: m.vote_count,
            job: m.job || (castWorks.some((c: any) => c.id === m.id) ? 'Cast' : 'Crew')
        }));

        return c.json({
            status: 'success',
            data: {
                id: personData.id,
                name: personData.name,
                biography: personData.biography || '',
                birthday: personData.birthday || null,
                placeOfBirth: personData.place_of_birth || null,
                knownFor: personData.known_for_department || 'Acting',
                profilePath: personData.profile_path || null,
                works: works
            }
        });
    } catch (e: any) {
        return c.json({ status: 'error', message: e.message }, 500);
    }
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
                model: "openai/gpt-oss-120b",
                messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
                response_format: { type: "json_object" },
                temperature: 0.3
            })
        });
        const data = await resp.json() as any;
        return JSON.parse(data.choices[0].message.content);
    } catch (e) { return { chat_message: "Results based on your search.", suggested_titles: [] }; }
}

async function searchTMDBMulti(env: any, query: string): Promise<{ people: any[]; matches: any[] }> {
    const tmdbKey = env.TMDB_API_KEY || 'b9a19e9c2768f2348d21366541f10447';
    const url = `https://api.themoviedb.org/3/search/multi?api_key=${tmdbKey}&query=${encodeURIComponent(query)}&include_adult=false&language=en-US`;
    const res = await fetch(url);
    if (!res.ok) return { people: [], matches: [] };
    const data = await res.json() as any;
    const raw = data.results || [];
    const cleanQ = (query || '').trim().toLowerCase();

    // 1. Filter Famous Entities (Actors, Directors with popularity >= 7.5)
    const famousPeople = raw
        .filter((i: any) => i.media_type === 'person' && i.profile_path && (i.popularity || 0) >= 7.5 && i.known_for?.length > 0)
        .slice(0, 5)
        .map((p: any) => ({
            id: p.id,
            name: p.name,
            profilePath: p.profile_path,
            knownFor: p.known_for_department || 'Acting',
            popularity: p.popularity
        }));

    // 2. Filter Streamable Mainstream Media
    const streamable = raw.filter((item: any) => {
        if (!item.poster_path) return false;
        if (item.media_type !== 'movie' && item.media_type !== 'tv') return false;
        if (item.adult) return false;

        const title = (item.title || item.name || '').toLowerCase();
        if (title.includes('porn') || title.includes('erotic') || title.includes('xxx') || title.includes('hentai') || title.includes('sex tape')) return false;

        const releaseDate = item.release_date || item.first_air_date || '';
        const year = parseInt(releaseDate.split('-')[0], 10) || 0;
        const voteCount = item.vote_count || 0;
        const popularity = item.popularity || 0;

        // Eliminate 0-vote obscure junk (< 5 votes requires active popularity)
        if (voteCount === 0 && popularity < 3.0) return false;
        if (voteCount < 5 && popularity < 2.0) return false;

        // For older pre-1980 titles, require verified classic vote count
        if (year > 0 && year < 1980 && voteCount < 80) return false;

        return true;
    });

    // 3. Weighted Relevance Scoring Formula
    function scoreItem(item: any): number {
        const title = (item.title || item.name || '').toLowerCase();
        let score = 0;

        const votes = item.vote_count || 0;
        if (votes >= 1000) score += 600;
        else if (votes >= 100) score += 250;
        else if (votes >= 10) score += 80;
        else if (votes < 5) score -= 300;

        score += (item.popularity || 0) * 5;

        if (title === cleanQ) score += 400;
        else if (title.startsWith(cleanQ) || title.startsWith(`the ${cleanQ}`)) score += 200;
        else if (title.includes(cleanQ)) score += 50;

        return score;
    }

    streamable.sort((a: any, b: any) => scoreItem(b) - scoreItem(a));

    const finalMatches = streamable.filter((m: any) => scoreItem(m) > -150).map((m: any) => ({
        id: m.id,
        title: m.title || m.name,
        overview: m.overview,
        posterPath: m.poster_path,
        backdropPath: m.backdrop_path,
        mediaType: m.media_type,
        releaseDate: m.release_date || m.first_air_date,
        year: (m.release_date || m.first_air_date || "").split('-')[0],
        voteAverage: m.vote_average,
        voteCount: m.vote_count,
        popularity: m.popularity,
        genreIds: m.genre_ids
    }));

    return { people: famousPeople, matches: finalMatches };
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
    const tmdbKey = env.TMDB_API_KEY || 'b9a19e9c2768f2348d21366541f10447';
    const searchUrl = `https://api.themoviedb.org/3/search/person?api_key=${tmdbKey}&query=${encodeURIComponent(query)}&include_adult=false&language=en-US`;
    try {
        const searchRes = await fetch(searchUrl);
        const searchData = await searchRes.json() as any;
        const basicPerson = searchData.results?.[0];

        if (!basicPerson) return { status: 'error' };

        const personId = basicPerson.id;
        const [detailsRes, creditsRes] = await Promise.all([
            fetch(`https://api.themoviedb.org/3/person/${personId}?api_key=${tmdbKey}&language=en-US`).catch(() => null),
            fetch(`https://api.themoviedb.org/3/person/${personId}/combined_credits?api_key=${tmdbKey}&language=en-US`).catch(() => null)
        ]);

        const detailsData = (detailsRes && detailsRes.ok) ? await detailsRes.json() as any : {};
        const creditsData = (creditsRes && creditsRes.ok) ? await creditsRes.json() as any : {};

        const castWorks = (creditsData.cast || []).filter((i: any) => i.poster_path);
        const crewWorks = (creditsData.crew || []).filter((i: any) => i.poster_path && (i.job === 'Director' || i.department === 'Directing' || i.department === 'Writing' || i.job === 'Producer'));
        const combined = [...castWorks, ...crewWorks];
        const unique = Array.from(new Map(combined.map((m: any) => [m.id, m])).values());
        unique.sort((a: any, b: any) => (b.vote_count || 0) - (a.vote_count || 0));

        const works = unique
            .slice(0, 30)
            .map((m: any) => ({
                id: m.id,
                title: m.title || m.name,
                posterPath: m.poster_path,
                backdropPath: m.backdrop_path,
                mediaType: m.media_type || (m.first_air_date ? 'tv' : 'movie'),
                year: (m.release_date || m.first_air_date || "").split('-')[0],
                voteAverage: m.vote_average,
                job: m.job || (castWorks.some((c: any) => c.id === m.id) ? 'Cast' : 'Crew')
            }));

        const personEntity = {
            id: basicPerson.id,
            name: basicPerson.name,
            profilePath: basicPerson.profile_path,
            knownFor: detailsData.known_for_department || basicPerson.known_for_department || 'Film',
            biography: detailsData.biography || '',
            popularity: basicPerson.popularity
        };

        return { status: 'success', data: { person: personEntity, items: works } };
    } catch (e) { return { status: 'error' }; }
}
export default app;
