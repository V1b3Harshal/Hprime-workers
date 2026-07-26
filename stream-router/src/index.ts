import { ExecutionContext } from '@cloudflare/workers-types';

export interface Env {}

export default {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
        const url = new URL(request.url);
        // Forward the request to the stream-proxy worker on your active Cloudflare account
        url.hostname = 'stream-proxy.hraj1137.workers.dev';
        
        const newRequest = new Request(url.toString(), request);
        return fetch(newRequest);
    }
};
