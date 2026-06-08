export async function callOpenRouter(apiKeysString: string, systemPrompt: string, userPrompt: string): Promise<string | null> {
  const keys = apiKeysString.split(',').map(k => k.trim()).filter(Boolean);
  if (keys.length === 0) return null;
  
  // Shuffle keys to distribute load
  for (let i = keys.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [keys[i], keys[j]] = [keys[j], keys[i]];
  }

  for (const apiKey of keys) {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: 'meta-llama/llama-4-scout:free',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.7,
        max_tokens: 500,
        response_format: { type: 'json_object' },
      }),
    });

    if (res.ok) {
      const data = (await res.json()) as any;
      return data.choices?.[0]?.message?.content ?? null;
    }

    // If rate limited or out of quota, try the next key
    if (res.status === 429 || res.status === 402) {
      console.warn(`OpenRouter key failed with ${res.status}, trying next key...`);
      continue;
    }

    console.error(`OpenRouter error ${res.status}: ${await res.text()}`);
    return null;
  }

  console.error('All OpenRouter keys exhausted or rate-limited.');
  return null;
}

export async function callWorkersAI(apiKeysString: string | undefined, systemPrompt: string, userPrompt: string): Promise<string | null> {
  if (!apiKeysString) return null;
  const keys = apiKeysString.split(',').map(k => k.trim()).filter(Boolean);
  if (keys.length === 0) return null;

  // Shuffle keys to distribute load
  for (let i = keys.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [keys[i], keys[j]] = [keys[j], keys[i]];
  }

  for (const pair of keys) {
    const [accountId, apiToken] = pair.split(':');
    if (!accountId || !apiToken) continue;

    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/meta/llama-3.1-8b-instruct`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiToken}`,
        },
        body: JSON.stringify({
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ],
          max_tokens: 1500
        })
      });

      if (res.ok) {
        const data = (await res.json()) as any;
        if (data.success && data.result?.response) {
          return data.result.response;
        }
      }

      if (res.status === 429 || res.status === 402) {
        console.warn(`Cloudflare AI key failed with ${res.status}, trying next key...`);
        continue;
      }
      
      console.error(`Cloudflare AI error ${res.status}: ${await res.text()}`);
    } catch (error) {
      console.error(`Workers AI error:`, error);
    }
  }

  console.error('All Cloudflare AI keys exhausted or failed.');
  return null;
}

export async function callAI(
  config: { openRouterApiKeys: string; cloudflareAiKeys?: string },
  systemPrompt: string,
  userPrompt: string
): Promise<string | null> {
  // Attempt Workers AI first via REST API if keys are provided
  const workersAiResult = await callWorkersAI(config.cloudflareAiKeys, systemPrompt, userPrompt);
  if (workersAiResult) {
    return workersAiResult;
  }

  // Fallback to OpenRouter
  console.log('Falling back to OpenRouter');
  return callOpenRouter(config.openRouterApiKeys, systemPrompt, userPrompt);
}


// Dedicated copilot AI - higher tokens, lower temperature, text mode
export async function callAICopilot(
  config: { openRouterApiKeys: string; cloudflareAiKeys?: string },
  systemPrompt: string,
  userPrompt: string
): Promise<string> {
  // Try Workers AI FIRST (more reliable, no daily limits per key)
  const cfResult = await callWorkersAI(config.cloudflareAiKeys, systemPrompt, userPrompt);
  if (cfResult) return cfResult;

  // Fallback to OpenRouter
  const keys = config.openRouterApiKeys.split(',').map(k => k.trim()).filter(Boolean);
  for (let i = keys.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [keys[i], keys[j]] = [keys[j], keys[i]];
  }

  for (const apiKey of keys) {
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: 'meta-llama/llama-4-scout:free',
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.2,
          max_tokens: 1000,
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as any;
        const content = data.choices?.[0]?.message?.content;
        if (content) return content;
      }
      // On ANY error, try next key
      console.warn(`Copilot OR key ${apiKey.slice(-6)} failed: ${res.status}`);
      continue;
    } catch (e: any) {
      console.warn(`Copilot OR key error: ${e.message}`);
      continue;
    }
  }

  return 'Sorry, all AI providers are currently unavailable. Please try again in a few minutes.';
}
