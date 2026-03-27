interface Env {
    TMDB_API_KEY: string;
    TMDB_KEYS?: string; // Comma separated keys for rotation
    CACHE: KVNamespace;
}
