export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  score?: number;
}

/**
 * Tavily — Fast factual search (trending movies, release dates, ratings)
 */
export async function searchTavily(
  query: string,
  apiKey: string,
  options?: { maxResults?: number; searchDepth?: 'basic' | 'advanced' }
): Promise<SearchResult[]> {
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: options?.maxResults ?? 5,
      search_depth: options?.searchDepth ?? 'basic',
      include_answer: false,
    }),
  });

  if (!res.ok) {
    console.error(`Tavily error: ${res.status}`);
    return [];
  }

  const data = (await res.json()) as { results?: Array<{ title: string; url: string; content: string; score?: number }> };
  return (data.results ?? []).map((r) => ({
    title: r.title,
    url: r.url,
    snippet: r.content,
    score: r.score,
  }));
}

/**
 * Exa — Semantic/neural search (find conceptually similar content)
 */
export async function searchExa(
  query: string,
  apiKey: string,
  options?: { numResults?: number; type?: 'neural' | 'keyword' }
): Promise<SearchResult[]> {
  const res = await fetch('https://api.exa.ai/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
    },
    body: JSON.stringify({
      query,
      num_results: options?.numResults ?? 5,
      type: options?.type ?? 'neural',
      use_autoprompt: true,
      contents: { text: { max_characters: 300 } },
    }),
  });

  if (!res.ok) {
    console.error(`Exa error: ${res.status}`);
    return [];
  }

  const data = (await res.json()) as { results?: Array<{ title: string; url: string; text?: string; score?: number }> };
  return (data.results ?? []).map((r) => ({
    title: r.title,
    url: r.url,
    snippet: r.text ?? '',
    score: r.score,
  }));
}

/**
 * Firecrawl — Extract content from a specific URL
 */
export async function scrapeFirecrawl(
  url: string,
  apiKey: string
): Promise<SearchResult> {
  const res = await fetch('https://api.firecrawl.dev/v1/scrape', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      url
    }),
  });

  if (!res.ok) {
    console.error(`Firecrawl error: ${res.status}`);
    return { title: '', url, snippet: '' };
  }

  const data = (await res.json()) as { success: boolean; data?: { metadata?: { title?: string }; title?: string; markdown?: string; content?: string } };
  
  const markdownContent = data.data?.markdown ?? data.data?.content ?? '';
  const title = data.data?.metadata?.title ?? data.data?.title ?? '';

  return {
    title,
    url,
    snippet: markdownContent
  };
}
