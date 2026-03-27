import { KVNamespace } from '@cloudflare/workers-types';

interface Env {
    AI: any;
    CACHE: KVNamespace;
}
