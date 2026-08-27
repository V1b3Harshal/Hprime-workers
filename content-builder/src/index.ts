import type { ExecutionContext, Fetcher, KVNamespace, ScheduledEvent } from '@cloudflare/workers-types';

export interface Env {
    CACHE: KVNamespace;
    SUPABASE_URL: string;
    SUPABASE_ANON_KEY: string;
    TMDB_API_KEY?: string;
    TMDB_API_KEYS: string; // Comma separated list of keys
    ADMIN_BYPASS_TOKEN: string;
    WATCHMODE_API_KEY: string;
    // URL of this worker itself to fan-out
    BUILDER_URL: string;
    PROXY_WORKER: Fetcher;
}

interface CatalogRowConfig {
    id: string;
    title: string;
    source: 'tmdb' | 'watchmode';
    type: string;
    isLarge?: boolean;
    tmdbEndpoint?: string;
    tmdbParams?: Record<string, string>;
    watchmodeParams?: {
        region: string;
        types: string;
        limit?: number;
        sort_by?: string;
        source_ids?: string;
        genres?: string;
    };
}

export default {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
        const url = new URL(request.url); console.log('Incoming request:', url.toString(), 'Pathname:', url.pathname);

        // Security: Only allow internal builder access via Admin Token
        const adminKey = url.searchParams.get('admin_key');
        if (adminKey !== env.ADMIN_BYPASS_TOKEN) {
            return new Response('Unauthorized', { status: 401 });
        }

        if (url.pathname === '/internal/build-row') {
            return await handleBuildRow(request, env);
        }

        if (url.pathname === '/admin/manual-purge') {
            const region = url.searchParams.get('region') || 'GLOBAL';
            await buildFullCatalog(region, env);
            return new Response(`Successfully rebuilt catalog for region: ${region}`);
        }

        return new Response('Not Found', { status: 404 });
    },

    async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
        console.log("Cron triggered, rebuilding IN and GLOBAL catalogs via Fan-Out...");
        ctx.waitUntil(Promise.all([
            buildFullCatalog('IN', env),
            buildFullCatalog('GLOBAL', env)
        ]));
    }
};

async function buildFullCatalog(region: string, env: Env) {
    try {
        console.log(`Fetching configs for ${region}`);
        const configs = await fetchConfigsFromSupabase(region, env);
        
        console.log(`Starting Fan-Out for ${configs.length} rows...`);
        // Fan-Out: Request our own worker to process each row. 
        // This bypasses the 50 subrequests limit because each row gets its own invocation.
        const rowPromises = configs.map(config => {
            const proxyUrl = new URL('https://content-proxy.internal/internal/build-row');
            proxyUrl.searchParams.set('admin_key', env.ADMIN_BYPASS_TOKEN);
            
            // Use Service Binding to call content-proxy
            const request = new Request(proxyUrl.toString(), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ config, tmdbKey: getTmdbKey(env) })
            });

            return (env.PROXY_WORKER.fetch(request as any) as any).then(async (res: any) => {
                if (!res.ok) {
                    console.error(`Fan-Out failed for ${config.title}: ${res.statusText}`);
                    return null;
                }
                const data: any = await res.json();
                return {
                    id: config.id,
                    title: config.title,
                    type: config.type,
                    isLarge: config.isLarge || false,
                    items: data.items || []
                };
            }).catch((e: any) => {
                console.error(`Fan-Out exception for ${config.title}:`, e);
                return null;
            });
        });

        const completedRows = await Promise.all(rowPromises);
        const rows = completedRows.filter((r: any) => r !== null);

        const catalog = { rows, builtAt: new Date().toISOString() };
        
        // Final KV injection
        await env.CACHE.put(`catalog:${region}`, JSON.stringify(catalog));
        console.log(`Successfully injected updated catalog:${region} into KV!`);
    } catch (e: any) {
        console.error(`Failed to build full catalog for ${region}:`, e.message);
    }
}

async function handleBuildRow(request: Request, env: Env): Promise<Response> {
    const { config, region } = await request.json() as { config: CatalogRowConfig, region: string };
    let items: any[] = [];

    if (config.source === 'tmdb') {
        items = await fetchTmdbRow(config, env);
    } else if (config.source === 'watchmode') {
        items = await fetchWatchmodeRow(config, env);
    }

    // Deduplicate
    const uniqueItems = items.filter((item, index, self) => 
        index === self.findIndex((t) => t.id === item.id)
    );

    let finalItems = uniqueItems;
    if (region === 'GLOBAL') {
        const indianLangs = ['hi', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'pa', 'gu'];
        finalItems = uniqueItems.filter((item: any) => !indianLangs.includes(item.originalLanguage));
    }

    // Apply Adult Blacklist
    const GLOBAL_BLACKLIST_REGEX = /charmsukh|ullu|palang\s*tod|matka\s*king|ganteng|kavita\s*bhabhi|jalebi\s*bai|walkman|choodiwala|dunali|prabha\s*ki\s*diary|woodpecker|mastram|gandi\s*baat|khujli|rasbhari|kamasutra|erotic/i;
    finalItems = finalItems.filter((item) => {
        const title = item.title || item.name || "";
        return !GLOBAL_BLACKLIST_REGEX.test(title);
    });

    return new Response(JSON.stringify({ items: finalItems.slice(0, 100) }), { headers: { 'Content-Type': 'application/json' } });
}

// ---- HELPERS ----

function getTmdbKey(env: Env): string {
    const keysStr = env.TMDB_API_KEYS || env.TMDB_API_KEY || '';
    if (!keysStr) throw new Error("Missing TMDB_API_KEYS");
    const keys = keysStr.split(',').map(k => k.trim()).filter(Boolean);
    if (keys.length === 0) throw new Error("No valid keys found in TMDB_API_KEYS");
    return keys[Math.floor(Math.random() * keys.length)] || '';
}

async function fetchConfigsFromSupabase(region: string, env: Env): Promise<CatalogRowConfig[]> {
    const url = `${env.SUPABASE_URL}/rest/v1/homepage_collections?select=*&region=eq.${region}&active=eq.true&order=position.asc`;
    const res = await fetch(url, {
        headers: {
            'apikey': env.SUPABASE_ANON_KEY,
            'Authorization': `Bearer ${env.SUPABASE_ANON_KEY}`
        }
    });

    if (!res.ok) throw new Error("Failed to fetch configs from Supabase");
    const data: any = await res.json();
    return data.map((row: any) => {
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
                    if (key !== 'endpoint') tmdbParams[key] = String(val);
                }
            }
            config.tmdbParams = tmdbParams;
        } else if (row.source === 'watchmode') {
            config.watchmodeParams = row.params;
        }

        return config;
    });
}

async function fetchTMDB(endpoint: string, params: URLSearchParams, env: Env) {
    const url = new URL(`https://api.themoviedb.org/3${endpoint}`);
    params.set('api_key', getTmdbKey(env));
    url.search = params.toString();

    // In content-builder, we want fresh data, but we can respect edge cache
    const res = await fetch(url.toString(), {
        cf: { cacheTtl: 3600 }
    } as any);

    if (!res.ok) {
        throw new Error(`TMDB error ${res.status}: ${res.statusText}`);
    }
    return await res.json();
}

async function fetchWatchmodeRow(config: CatalogRowConfig, env: Env) {
    const p = config.watchmodeParams!;
    const url = `https://api.watchmode.com/v1/list-titles/?apiKey=${env.WATCHMODE_API_KEY}&region=${p.region}&types=${p.types}&sort_by=${p.sort_by || 'relevance_desc'}&limit=${p.limit || 100}${p.source_ids ? `&source_ids=${p.source_ids}` : ''}${p.genres ? `&genres=${p.genres}` : ''}`;

    const res = await fetch(url);
    if (!res.ok) {
        return [];
    }
    const data: any = await res.json();
    const titles = data.titles || [];

    const hydrated = await Promise.all(
        titles.slice(0, 100).map(async (t: any) => {
            if (!t.tmdb_id) return null;
            const type = t.tmdb_type === 'movie' ? 'movie' : 'tv';
            try {
                const details = await fetchTMDB(`/${type}/${t.tmdb_id}`, new URLSearchParams(), env);
                if (!details || details.status_message) return null;
                return mapTmdbObject(details, type);
            } catch { return null; }
        })
    );
    return hydrated.filter(Boolean);
}

async function fetchTmdbRow(config: CatalogRowConfig, env: Env) {
    // ALWAYS FETCH 5 PAGES NOW. Safe because we are inside a single Fan-Out request!
    const isHero = config.id === 'hero_trending' || config.id === 'global_trending';
    const pages = isHero ? [1] : [1, 2, 3, 4, 5];
    
    const fetchPromises = pages.map(page => {
        const params = new URLSearchParams(config.tmdbParams || {});
        params.set('page', page.toString());
        
        if (config.tmdbEndpoint?.includes('/discover/')) {
            const bannedKeywords = '9706,158546,193181,10036,207285,155477,211227,243553,236416,163013,10169';
            const existing = params.get('without_keywords');
            const updated = existing ? `${existing},${bannedKeywords}` : bannedKeywords;
            params.set('without_keywords', updated);
        }
        
        params.delete('include_video');
        params.set('include_video', 'false');
        
        return fetchTMDB(config.tmdbEndpoint!, params, env).catch(e => null);
    });

    const pageResults = await Promise.all(fetchPromises);
    const results: any[] = [];
    
    for (const data of pageResults) {
        if (data && data.results) {
            results.push(...data.results);
        }
    }

    return results.map(item => {
        const type = item.media_type || (config.tmdbEndpoint?.includes('/tv') ? 'tv' : 'movie');
        return mapTmdbObject(item, type);
    });
}

function mapTmdbObject(item: any, fallbackType: string) {
    return {
        id: item.id,
        title: item.title || item.name,
        name: item.name || item.title,
        posterPath: item.poster_path,
        backdropPath: item.backdrop_path,
        voteAverage: item.vote_average,
        type: item.media_type || fallbackType,
        overview: item.overview,
        releaseDate: item.release_date || item.first_air_date,
        originalLanguage: item.original_language,
        genres: (item.genre_ids || item.genres || []).map((g: any) => {
            if (typeof g === 'number') return { id: g, name: '' };
            return { id: g.id, name: g.name };
        })
    };
}
