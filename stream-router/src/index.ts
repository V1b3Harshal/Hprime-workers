import { ExecutionContext } from '@cloudflare/workers-types';

export interface Env {}

export default {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
        const url = new URL(request.url);
        // Forward the request to the stream-proxy worker hosted on Account B
        url.hostname = 'stream-proxy.v1b3-content.workers.dev';
        
        const newRequest = new Request(url.toString(), request);
        return fetch(newRequest);
    }
};
