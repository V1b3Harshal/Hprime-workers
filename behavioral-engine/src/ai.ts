import type { SearchResult } from './search';

export interface AICategorizationResult {
  tags: string[];
  notification?: {
    title: string;
    body: string;
  };
  adminInsight?: {
    type: 'anomaly' | 'trend' | 'churn_risk' | 'bot_detected' | 'feedback_summary' | 'growth_spike' | 'content_gap';
    title: string;
    body: string;
    severity: 'info' | 'warning' | 'critical';
  };
  survey?: {
    question: string;
    type: 'rating' | 'text' | 'multiple_choice';
    options?: string[];
  };
  email?: {
    subject: string;
    body: string;
  };
  adminNotification?: {
    title: string;
    body: string;
    severity: 'info' | 'warning' | 'critical';
  };
  posthogAction?: {
    event_name: string;
    properties: Record<string, any>;
  };
}

import { callAI } from './providers';

/**
 * Call AI to analyze user behavior and generate personalized outputs.
 */
export async function analyzeWithAI(
  env: { OPENROUTER_API_KEYS: string; CLOUDFLARE_AI_KEYS: string },
  userContext: {
    displayName: string;
    recentEvents: Array<{ event: string; timestamp: string; properties?: Record<string, unknown> }>;
    currentTags: string[];
    triggerPrompt: string;
  },
  searchResults?: SearchResult[]
): Promise<AICategorizationResult> {
  const searchContext = searchResults?.length
    ? `\n\nInternet Search Results (verified, real data):\n${searchResults.map((r, i) => `${i + 1}. "${r.title}" — ${r.snippet}`).join('\n')}`
    : '';

  const systemPrompt = `You are the behavioral AI engine for HPrime, a streaming platform. Your job is to analyze user activity and generate hyper-personalized, warm, human-feeling outputs.

Rules:
- Write like a friendly human, NOT a corporate bot.
- Keep notification messages under 160 characters.
- Only recommend movies/shows that appear in the search results (never hallucinate titles).
- Tags should be lowercase_snake_case (e.g., "sci_fi_fan", "binge_watcher", "flight_risk").
- ALWAYS include all keys in your JSON response. If a key is not needed, set it to null.
- If the trigger context asks for an adminInsight, you MUST NOT leave it null. It MUST be populated.

Respond with ONLY valid JSON matching exactly this structure:
{
  "tags": ["string", "string"],
  "notification": { "title": "string", "body": "string" } | null,
  "adminInsight": { "type": "anomaly|trend|churn_risk", "title": "string", "body": "string", "severity": "info|warning|critical" } | null,
  "survey": { "question": "string", "type": "rating|text|multiple_choice", "options": ["string"] } | null,
  "email": { "subject": "string", "body": "string" } | null,
  "adminNotification": { "title": "string", "body": "string", "severity": "info|warning|critical" } | null,
  "posthogAction": { "event_name": "string", "properties": {} } | null
}`;

  const userPrompt = `User: ${userContext.displayName}
Current Tags: ${userContext.currentTags.join(', ') || 'none'}

Recent Activity (last 50 events):
${userContext.recentEvents.map((e) => `- [${e.timestamp}] ${e.event}${e.properties ? ` (${JSON.stringify(e.properties)})` : ''}`).join('\n')}
${searchContext}

Trigger Context: ${userContext.triggerPrompt}`;

  const content = await callAI(
    { openRouterApiKeys: env.OPENROUTER_API_KEYS, cloudflareAiKeys: env.CLOUDFLARE_AI_KEYS },
    systemPrompt,
    userPrompt
  );

  if (!content) return { tags: userContext.currentTags };

  try {
    return JSON.parse(content) as AICategorizationResult;
  } catch {
    console.error('Failed to parse AI response:', content);
    return { tags: userContext.currentTags };
  }
}
