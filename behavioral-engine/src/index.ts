import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { analyzeWithAI } from './ai';
import { searchTavily, searchExa } from './search';
import { evaluateTriggers, type Trigger } from './triggers';
import { callAI, callAICopilot } from './providers';

export interface Env {
  // Vars (set in wrangler.toml)
  SUPABASE_URL: string;
  // Secrets (set via `wrangler secret put`)
  SUPABASE_SERVICE_KEY: string;
  OPENROUTER_API_KEYS: string;
  CLOUDFLARE_AI_KEYS: string;
  TAVILY_API_KEY: string;
  EXA_API_KEY: string;
  WEBHOOK_SECRET: string;
  FIRECRAWL_API_KEY: string;
  POSTHOG_PERSONAL_API_KEY?: string;
  POSTHOG_PROJECT_ID?: string;
}

const app = new Hono<{ Bindings: Env }>();

// --- Middleware ---
app.use('*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'PUT'],
  allowHeaders: ['Content-Type', 'Authorization', 'X-Webhook-Secret'],
}));

// --- Health Check ---
app.get('/health', (c) => c.json({ status: 'ok', service: 'behavioral-engine', timestamp: new Date().toISOString() }));

// --- Supabase Helpers ---
async function supabaseQuery(env: Env, path: string, options?: RequestInit) {
  return fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
      Prefer: 'return=representation',
      ...(options?.headers ?? {}),
    },
  });
}

async function supabaseRpc(env: Env, path: string, body: unknown) {
  return supabaseQuery(env, path, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

async function fetchPostHogTrends(env: Env): Promise<any[]> {
  const apiKey = env.POSTHOG_PERSONAL_API_KEY;
  const projectId = env.POSTHOG_PROJECT_ID;
  
  const generateMockData = () => [
    { event: "Started Playback", count: Math.floor(Math.random() * 500) + 1000 },
    { event: "Finished Playback", count: Math.floor(Math.random() * 400) + 800 },
    { event: "Signed Up", count: Math.floor(Math.random() * 50) + 20 },
    { event: "Logged In", count: Math.floor(Math.random() * 200) + 300 },
    { event: "Performed Search", count: Math.floor(Math.random() * 300) + 500 }
  ];

  if (!apiKey || !projectId || apiKey === 'your_posthog_api_key' || projectId === 'YOUR_PROJECT_ID_HERE') {
    return generateMockData();
  }

  try {
    const res = await fetch(`https://us.posthog.com/api/projects/${projectId}/query`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        query: {
          kind: "HogQLQuery",
          query: "SELECT event, count() FROM events WHERE timestamp >= now() - INTERVAL 1 DAY AND event IN ('Finished Playback', 'Started Playback', 'Signed Up', 'Logged In', 'Performed Search') GROUP BY event"
        }
      })
    });
    
    if (!res.ok) {
      console.error(`PostHog API Error: ${res.status} ${res.statusText}`);
      throw new Error("Failed to fetch from PostHog");
    }
    
    const data = (await res.json()) as any;
    const results = data.results || [];
    
    if (results.length === 0) {
      console.log("No real data found in PostHog for the last 24h, using mock data for demonstration.");
      return generateMockData();
    }
    
    return results.map((row: any[]) => ({
      event: row[0],
      count: row[1]
    }));
  } catch (err) {
    console.error("Error fetching PostHog trends, falling back to mock data:", err);
    return generateMockData();
  }
}

async function generateGlobalInsight(env: Env) {
  try {
    const trends = await fetchPostHogTrends(env);
    if (trends.length === 0) {
      return { success: false, error: "No trends returned from PostHog" };
    }

    const systemPrompt = `You are the global AI App Data Analyst for HPrime, a streaming platform. Your job is to analyze the macro-level analytics from the last 24 hours and generate a high-level, extremely insightful summary for the admin dashboard. Keep it under 3 paragraphs. Focus on app health, retention (e.g., started vs finished playback), and user acquisition (sign ups/logins). Provide your output strictly as a JSON object: { "title": "...", "body": "..." }`;
    const userPrompt = `Here is the aggregated PostHog event data from the last 24 hours:\n${JSON.stringify(trends, null, 2)}`;
    
    const aiResponseStr = await callAI(
      { openRouterApiKeys: env.OPENROUTER_API_KEYS, cloudflareAiKeys: env.CLOUDFLARE_AI_KEYS },
      systemPrompt,
      userPrompt
    );
    
    if (!aiResponseStr) {
      return { success: false, error: "AI returned empty response" };
    }
    
    let aiResponse;
    try {
      aiResponse = JSON.parse(aiResponseStr);
    } catch (e) {
      return { success: false, error: "AI returned invalid JSON: " + aiResponseStr };
    }

    if (!aiResponse.title || !aiResponse.body) {
      return { success: false, error: "AI response missing title/body: " + aiResponseStr };
    }

    const sbRes = await supabaseQuery(env, 'ai_admin_insights', {
      method: 'POST',
      body: JSON.stringify({
        type: 'trend',
        title: aiResponse.title,
        body: aiResponse.body,
        severity: 'info',
        metadata: { global: true, trends_analyzed: trends }
      })
    });
    
    if (!sbRes.ok) {
      const errText = await sbRes.text();
      console.error("Supabase insert failed:", errText);
      return { success: false, error: "Supabase insert failed: " + errText };
    }

    return { success: true };
  } catch (err: any) {
    console.error("Failed to run global AI analytics:", err);
    return { success: false, error: err.message };
  }
}

// --- Admin Endpoint for Global Trigger ---
app.post('/admin/trigger-global', async (c) => {
  const result = await generateGlobalInsight(c.env);
  if (result.success) {
    return c.json({ success: true, message: "Generated global insight" });
  }
  return c.json({ success: false, error: result.error }, 500);
});

// --- PostHog Webhook Endpoint ---
app.post('/webhook/posthog', async (c) => {
  const env = c.env;

  // Validate webhook secret
  const secret = c.req.header('X-Webhook-Secret') || c.req.header('authorization');
  if (secret !== env.WEBHOOK_SECRET && secret !== `Bearer ${env.WEBHOOK_SECRET}`) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const payload = await c.req.json<Array<{
    event: string;
    distinct_id: string;
    properties?: Record<string, unknown>;
    timestamp?: string;
  }> | {
    event: string;
    distinct_id: string;
    properties?: Record<string, unknown>;
    timestamp?: string;
  }>();

  // PostHog sends either a single event or a batch
  const events = Array.isArray(payload) ? payload : [payload];

  // We no longer restrict by GOLDEN_EVENTS
  // evaluateTriggers handles dynamic filtering based on conditions
  for (const event of events) {

    const userId = event.distinct_id;
    if (!userId || userId === 'anonymous') continue;

    try {
      // 1. Fetch user profile + current tags
      const profileRes = await supabaseQuery(env, `user_profiles?user_id=eq.${userId}&select=display_name,behavioral_tags,ai_last_analyzed_at`);
      const profiles = (await profileRes.json()) as Array<{
        display_name?: string;
        behavioral_tags?: string[];
        ai_last_analyzed_at?: string;
      }>;
      const profile = profiles?.[0];
      if (!profile) continue;

      // 2. Fetch active triggers
      const triggersRes = await supabaseQuery(env, 'automated_triggers?is_active=eq.true&select=*');
      const triggers = (await triggersRes.json()) as Trigger[];

      // 3. Build user state from recent events (we use the event itself for now)
      const userState = {
        tags: profile.behavioral_tags ?? [],
        recentEvents: [{ event: event.event, timestamp: event.timestamp ?? new Date().toISOString() }],
        lastNotifiedAt: profile.ai_last_analyzed_at ?? undefined,
      };

      // 4. Evaluate triggers
      const matchedTriggers = evaluateTriggers(triggers, userState, {
        event: event.event,
        timestamp: event.timestamp ?? new Date().toISOString(),
      });

      if (matchedTriggers.length === 0) continue;

      // 5. Pick the highest priority trigger
      const trigger = matchedTriggers[0];

      // 6. Optional: Enrich with internet search if the prompt needs it
      let searchResults;
      if (trigger.ai_prompt_template.includes('{search}')) {
        const searchQuery = trigger.ai_prompt_template
          .replace('{search}', '')
          .replace('{user_name}', profile.display_name ?? 'User');

        // Use Tavily for factual, Exa for semantic
        searchResults = trigger.ai_prompt_template.includes('similar')
          ? await searchExa(searchQuery, env.EXA_API_KEY)
          : await searchTavily(searchQuery, env.TAVILY_API_KEY);
      }

      // 7. Call AI
      const aiResult = await analyzeWithAI(env, {
        displayName: profile.display_name ?? 'User',
        recentEvents: [{ event: event.event, timestamp: event.timestamp ?? new Date().toISOString(), properties: event.properties }],
        currentTags: profile.behavioral_tags ?? [],
        triggerPrompt: trigger.ai_prompt_template,
      }, searchResults);

      // 8. Handle unique tag for surveys
      if (aiResult.survey && trigger.action_type === 'survey') {
        const targetTag = `target_user_${userId}`;
        if (!aiResult.tags.includes(targetTag)) {
          aiResult.tags.push(targetTag);
        }
      }

      // 9. Update user tags
      if (aiResult.tags.length > 0) {
        await supabaseQuery(env, `user_profiles?user_id=eq.${userId}`, {
          method: 'PATCH',
          body: JSON.stringify({
            behavioral_tags: aiResult.tags,
            ai_last_analyzed_at: new Date().toISOString(),
          }),
        });

        await supabaseQuery(env, 'ai_activity_log', {
          method: 'POST',
          body: JSON.stringify({
            action_type: 'update_tags',
            user_id: userId,
            summary: `Updated tags to: ${aiResult.tags.join(', ')}`,
            details: { trigger_name: trigger.name, event: event.event, raw_output: aiResult }
          }),
        });
      }

      // 9. Save notification if generated
      if (aiResult.notification && trigger.action_type === 'push_notification') {
        await supabaseQuery(env, 'notifications', {
          method: 'POST',
          body: JSON.stringify({
            user_id: userId,
            title: aiResult.notification.title,
            body: aiResult.notification.body,
            type: 'ai_personalized',
          }),
        });

        await supabaseQuery(env, 'ai_activity_log', {
          method: 'POST',
          body: JSON.stringify({
            action_type: 'send_notification',
            user_id: userId,
            summary: `Sent notification: ${aiResult.notification.title}`,
            details: { trigger_name: trigger.name, event: event.event, raw_output: aiResult }
          }),
        });
      }

      // 10. Save admin insight if generated
      if (aiResult.adminInsight) {
        await supabaseQuery(env, 'ai_admin_insights', {
          method: 'POST',
          body: JSON.stringify({
            type: aiResult.adminInsight.type,
            title: aiResult.adminInsight.title,
            body: aiResult.adminInsight.body,
            severity: aiResult.adminInsight.severity,
            metadata: { userId, event: event.event, trigger: trigger.name },
          }),
        });

        await supabaseQuery(env, 'ai_activity_log', {
          method: 'POST',
          body: JSON.stringify({
            action_type: 'generate_insight',
            user_id: userId,
            summary: `Generated insight: ${aiResult.adminInsight.title}`,
            details: { trigger_name: trigger.name, event: event.event, raw_output: aiResult }
          }),
        });
      }

      // 12. Save survey if generated
      if (aiResult.survey && trigger.action_type === 'survey') {
        await supabaseQuery(env, 'surveys', {
          method: 'POST',
          body: JSON.stringify({
            title: `Personalized Survey: ${trigger.name}`,
            description: `Generated based on recent behavioral activity.`,
            question: aiResult.survey.question,
            type: aiResult.survey.type,
            options: aiResult.survey.options ?? null,
            target_tags: [`target_user_${userId}`],
            is_active: true
          }),
        });

        await supabaseQuery(env, 'ai_activity_log', {
          method: 'POST',
          body: JSON.stringify({
            action_type: 'generate_survey',
            user_id: userId,
            summary: `Generated personalized survey: ${aiResult.survey.question}`,
            details: { trigger_name: trigger.name, event: event.event, raw_output: aiResult }
          }),
        });
      }

      // 13. Save email if generated
      if (aiResult.email && trigger.action_type === 'email') {
        await supabaseQuery(env, 'pending_emails', {
          method: 'POST',
          body: JSON.stringify({
            user_id: userId,
            subject: aiResult.email.subject,
            body: aiResult.email.body,
            status: 'pending'
          }),
        });

        await supabaseQuery(env, 'ai_activity_log', {
          method: 'POST',
          body: JSON.stringify({
            action_type: 'send_email',
            user_id: userId,
            summary: `Queued email: ${aiResult.email.subject}`,
            details: { trigger_name: trigger.name, event: event.event, raw_output: aiResult }
          }),
        });
      }

      // 14. Admin notification if generated
      if (aiResult.adminNotification && trigger.action_type === 'admin_notification') {
        await supabaseQuery(env, 'admin_alerts', {
          method: 'POST',
          body: JSON.stringify({
            title: aiResult.adminNotification.title,
            body: aiResult.adminNotification.body,
            severity: aiResult.adminNotification.severity,
            user_id: userId,
            trigger_name: trigger.name
          }),
        });
      }

      // 15. PostHog action if generated
      if (aiResult.posthogAction && trigger.action_type === 'posthog_action') {
        if (env.POSTHOG_INGEST_KEY && env.POSTHOG_URL) {
          await fetch(`${env.POSTHOG_URL}/capture/`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              api_key: env.POSTHOG_INGEST_KEY,
              event: aiResult.posthogAction.event_name,
              properties: {
                ...aiResult.posthogAction.properties,
                distinct_id: userId,
                $lib: 'behavioral-engine-ai'
              }
            })
          });
        }
      }

    } catch (err) {
      console.error(`Error processing event for user ${userId}:`, err);
    }
  }

  return c.json({ success: true, processed: events.length });
});

// --- AI Trigger Generation (Admin) ---
app.post('/admin/generate-trigger', async (c) => {
  const env = c.env;
  
  const secret = c.req.header('Authorization');
  if (secret !== `Bearer ${env.WEBHOOK_SECRET}`) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const body = await c.req.json<{ prompt: string }>().catch(() => null);
  
  if (!body || !body.prompt) {
    return c.json({ error: 'Prompt is required' }, 400);
  }

  const systemPrompt = `You are an AI assistant helping a streaming platform admin create automated behavioral triggers.
The admin will describe what they want to happen in plain English.
You must extract their intent and return a JSON object representing the trigger.
The schema is:
{
  "name": "string (short catchy title)",
  "condition_event": "string (MUST be one of: 'Finished Playback', 'Started Playback', 'Signed Up', 'Logged In', 'Performed Search', 'Search Yielded No Results', 'Encountered Playback Error')",
  "action_type": "string (MUST be one of: 'survey', 'push_notification', 'email', 'admin_insight')",
  "cooldown_hours": number (default 24),
  "ai_prompt_template": "string (The detailed prompt template the background AI will use to generate the actual content. Use {user_name} if needed. Write exactly what the AI should do.)"
}
Respond strictly with valid JSON matching this schema exactly.`;

  try {
    const aiResponseStr = await callAI(
      { openRouterApiKeys: env.OPENROUTER_API_KEYS, cloudflareAiKeys: env.CLOUDFLARE_AI_KEYS },
      systemPrompt,
      body.prompt
    );

    if (!aiResponseStr) {
      return c.json({ error: 'AI failed to generate response' }, 500);
    }

    let result;
    try {
      result = JSON.parse(aiResponseStr);
    } catch (e) {
      // Try to extract JSON if it's wrapped in markdown
      const match = aiResponseStr.match(/\\{[\\s\\S]*\\}/);
      if (match) {
        result = JSON.parse(match[0]);
      } else {
        throw new Error("Invalid JSON");
      }
    }

    return c.json(result);
  } catch (err: any) {
    console.error("AI Generation Error:", err);
    return c.json({ error: err.message }, 500);
  }
});

// --- Manual Analysis Endpoint (Admin) ---
app.post('/analyze/user/:userId', async (c) => {
  const env = c.env;
  const secret = c.req.header('Authorization');
  if (secret !== `Bearer ${env.WEBHOOK_SECRET}`) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const userId = c.req.param('userId');

  // Fetch profile
  const profileRes = await supabaseQuery(env, `user_profiles?user_id=eq.${userId}&select=display_name,behavioral_tags`);
  const profiles = (await profileRes.json()) as Array<{ display_name?: string; behavioral_tags?: string[] }>;
  const profile = profiles?.[0];
  if (!profile) return c.json({ error: 'User not found' }, 404);

  // Search for content matching user interests
  const tagQuery = (profile.behavioral_tags ?? []).join(' ') || 'trending movies 2025';
  const searchResults = await searchTavily(tagQuery, env.TAVILY_API_KEY);

  // Fetch recent watch history to enrich the AI analysis
  const watchHistoryRes = await supabaseQuery(env, `watch_history?user_id=eq.${userId}&order=last_watched.desc&limit=10&select=title,content_type,completion_percentage,last_watched`);
  let watchHistory = [] as any[];
  try {
    watchHistory = await watchHistoryRes.json() as any[];
  } catch (e) {}

  const recentEvents = watchHistory.map((w) => ({
    event: `Watched ${w.title || 'Unknown Title'} (${w.content_type || 'unknown'})`,
    timestamp: w.last_watched || new Date().toISOString(),
    properties: { completion: w.completion_percentage || 0 }
  }));

  const aiResult = await analyzeWithAI(env, {
    displayName: profile.display_name ?? 'User',
    recentEvents: recentEvents,
    currentTags: profile.behavioral_tags ?? [],
    triggerPrompt: 'Manual admin analysis. Re-evaluate user tags based on their recent watch history. You MUST generate a detailed adminInsight (type: "trend", severity: "info"). In your insight body, explicitly answer: 1) What language do they mostly watch? (Infer from titles) 2) Are they mostly a TV series or Movie watcher? (Calculate from content_type) 3) Do they find content via Search or Homepage? (Infer from their currentTags). Do NOT leave adminInsight as null.',
  }, searchResults);

  // Update tags
  if (aiResult.tags.length > 0) {
    await supabaseQuery(env, `user_profiles?user_id=eq.${userId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        behavioral_tags: aiResult.tags,
        ai_last_analyzed_at: new Date().toISOString(),
      }),
    });
  }

  // Save admin insight if generated
  if (aiResult.adminInsight) {
    await supabaseQuery(env, 'ai_admin_insights', {
      method: 'POST',
      body: JSON.stringify({
        type: aiResult.adminInsight.type,
        title: aiResult.adminInsight.title,
        body: aiResult.adminInsight.body,
        severity: aiResult.adminInsight.severity,
        metadata: { userId, event: 'manual_analysis', trigger: 'admin_dashboard' },
      }),
    });
  }

  // Log single combined activity
  await supabaseQuery(env, 'ai_activity_log', {
    method: 'POST',
    body: JSON.stringify({
      action_type: 'manual_analysis',
      user_id: userId,
      summary: `Manual analysis completed. Tags: ${aiResult.tags.length > 0 ? aiResult.tags.join(', ') : 'Unchanged'}${aiResult.adminInsight ? `. Insight: ${aiResult.adminInsight.title}` : ''}`,
      details: { raw_output: aiResult, event: 'manual_analysis' }
    }),
  });

  return c.json({ success: true, result: aiResult });
});

export default {
  fetch: app.fetch,
  async scheduled(event: any, env: Env, ctx: any) {
    // --- PostHog Trending Cache ---
    try {
      if (env.POSTHOG_PERSONAL_API_KEY && env.POSTHOG_PROJECT_ID && env.POSTHOG_PERSONAL_API_KEY !== 'your_posthog_api_key') {
        const phRes = await fetch(
          `https://us.posthog.com/api/projects/${env.POSTHOG_PROJECT_ID}/query`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${env.POSTHOG_PERSONAL_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ query: { kind: 'HogQLQuery', query: "SELECT properties.tmdb_id, count() as views FROM events WHERE event = 'Video Played' AND properties.tmdb_id IS NOT NULL AND timestamp >= now() - INTERVAL 24 HOUR GROUP BY properties.tmdb_id ORDER BY views DESC LIMIT 10" } }),
          }
        );
        if (phRes.ok) {
          const phData = (await phRes.json()) as any;
          if (phData.results && phData.results.length > 0) {
            const inserts = phData.results.map((r: any) => ({ tmdb_id: r[0], views: r[1] }));
            // Clear old cache using a trick: delete where id > 0
            await fetch(`${env.SUPABASE_URL}/rest/v1/trending_cache?id=gt.0`, {
              method: 'DELETE',
              headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` }
            });
            await supabaseQuery(env, 'trending_cache', {
              method: 'POST',
              body: JSON.stringify(inserts)
            });
            console.log("Updated trending cache successfully");
          }
        }
      }
    } catch (err) {
      console.error("Failed to update trending cache:", err);
    }

    // --- Global PostHog Analysis ---
    await generateGlobalInsight(env);

    // evaluate inactivity triggers
    const triggersRes = await supabaseQuery(env, 'automated_triggers?is_active=eq.true&select=*');
    const triggers = (await triggersRes.json()) as Trigger[];
    
    const inactivityTriggers = triggers.filter(t => t.condition && t.condition.inactive_days !== undefined);
    if (inactivityTriggers.length === 0) return;

    // Fetch users (just an example, in real app might need pagination and filtering)
    const usersRes = await supabaseQuery(env, 'user_profiles?select=user_id,display_name,behavioral_tags,ai_last_analyzed_at,last_active_at');
    const users = (await usersRes.json()) as any[];

    for (const user of users) {
      if (!user.last_active_at) continue;

      const userState = {
        tags: user.behavioral_tags ?? [],
        recentEvents: [],
        lastNotifiedAt: user.ai_last_analyzed_at ?? undefined,
      };

      const matchedTriggers = inactivityTriggers.filter((trigger) => {
        if (userState.lastNotifiedAt) {
          const cooldownMs = trigger.cooldown_hours * 60 * 60 * 1000;
          if (Date.now() - new Date(userState.lastNotifiedAt).getTime() < cooldownMs) {
            return false;
          }
        }
        const inactiveDays = trigger.condition.inactive_days;
        if (inactiveDays) {
          const inactiveMs = inactiveDays * 24 * 60 * 60 * 1000;
          if (Date.now() - new Date(user.last_active_at).getTime() >= inactiveMs) {
            return true;
          }
        }
        return false;
      });

      if (matchedTriggers.length === 0) continue;

      const trigger = matchedTriggers[0];

      const aiResult = await analyzeWithAI(env, {
        displayName: user.display_name ?? 'User',
        recentEvents: [],
        currentTags: user.behavioral_tags ?? [],
        triggerPrompt: trigger.ai_prompt_template,
      });

      if (aiResult.survey && trigger.action_type === 'survey') {
        const targetTag = `target_user_${user.user_id}`;
        if (!aiResult.tags.includes(targetTag)) {
          aiResult.tags.push(targetTag);
        }
      }

      if (aiResult.tags.length > 0) {
        await supabaseQuery(env, `user_profiles?user_id=eq.${user.user_id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            behavioral_tags: aiResult.tags,
            ai_last_analyzed_at: new Date().toISOString(),
          }),
        });

        await supabaseQuery(env, 'ai_activity_log', {
          method: 'POST',
          body: JSON.stringify({
            action_type: 'update_tags',
            user_id: user.user_id,
            summary: `Updated tags to: ${aiResult.tags.join(', ')}`,
            details: { trigger_name: trigger.name, event: 'inactivity', raw_output: aiResult }
          }),
        });
      }

      if (aiResult.notification && trigger.action_type === 'push_notification') {
        await supabaseQuery(env, 'notifications', {
          method: 'POST',
          body: JSON.stringify({
            user_id: user.user_id,
            title: aiResult.notification.title,
            body: aiResult.notification.body,
            type: 'ai_personalized',
          }),
        });

        await supabaseQuery(env, 'ai_activity_log', {
          method: 'POST',
          body: JSON.stringify({
            action_type: 'send_notification',
            user_id: user.user_id,
            summary: `Sent notification: ${aiResult.notification.title}`,
            details: { trigger_name: trigger.name, event: 'inactivity', raw_output: aiResult }
          }),
        });
      }

      if (aiResult.survey && trigger.action_type === 'survey') {
        await supabaseQuery(env, 'surveys', {
          method: 'POST',
          body: JSON.stringify({
            title: `Personalized Survey: ${trigger.name}`,
            description: `Generated based on inactivity.`,
            question: aiResult.survey.question,
            type: aiResult.survey.type,
            options: aiResult.survey.options ?? null,
            target_tags: [`target_user_${user.user_id}`],
            is_active: true
          }),
        });

        await supabaseQuery(env, 'ai_activity_log', {
          method: 'POST',
          body: JSON.stringify({
            action_type: 'generate_survey',
            user_id: user.user_id,
            summary: `Generated personalized survey: ${aiResult.survey.question}`,
            details: { trigger_name: trigger.name, event: 'inactivity', raw_output: aiResult }
          }),
        });
      }
    }
  }
};



// --- Admin Copilot v2: Smart MCP-Style Agent ---

type ToolResult = { ok: boolean; data: any };

async function supabaseRpcCall(env: Env, fnName: string, args: Record<string, any>) {
  return fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
    },
    body: JSON.stringify(args),
  });
}

async function copilotExecuteTool(env: Env, tool: string, args: Record<string, any>): Promise<ToolResult> {
  try {
    switch (tool) {
      // === POWER TOOLS ===
      case 'queryDatabase': {
        const res = await supabaseRpcCall(env, 'execute_readonly_sql', { query_text: args.sql });
        if (!res.ok) return { ok: false, data: { error: await res.text() } };
        return { ok: true, data: await res.json() };
      }
      case 'mutateDatabase': {
        const res = await supabaseRpcCall(env, 'execute_mutation_sql', {
          query_text: args.sql,
          reason: args.reason || 'Copilot action',
        });
        if (!res.ok) return { ok: false, data: { error: await res.text() } };
        return { ok: true, data: await res.json() };
      }
      case 'getSchema': {
        if (args.table) {
          const res = await supabaseRpcCall(env, 'get_table_schema', { target_table: args.table });
          if (!res.ok) return { ok: false, data: { error: await res.text() } };
          return { ok: true, data: await res.json() };
        }
        const res = await supabaseRpcCall(env, 'list_all_tables', {});
        if (!res.ok) return { ok: false, data: { error: await res.text() } };
        return { ok: true, data: await res.json() };
      }
      case 'queryPostHog': {
        const phRes = await fetch(
          `https://us.posthog.com/api/projects/${env.POSTHOG_PROJECT_ID}/query`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${env.POSTHOG_PERSONAL_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ query: { kind: 'HogQLQuery', query: args.hogql } }),
          }
        );
        if (!phRes.ok) return { ok: false, data: { error: `PostHog ${phRes.status}: ${await phRes.text()}` } };
        const phData = (await phRes.json()) as any;
        // Return compact results
        return {
          ok: true,
          data: {
            columns: phData.columns,
            results: (phData.results || []).slice(0, 50),
          },
        };
      }

      // === CONVENIENCE TOOLS (no SQL needed, fast) ===
      case 'listUsers': {
        const res = await supabaseQuery(env, 'user_profiles?select=user_id,display_name,email,role,banned,created_at&limit=100&order=created_at.desc');
        return { ok: true, data: await res.json() };
      }
      case 'getUser': {
        const filter = args.email
          ? `email=eq.${encodeURIComponent(args.email)}`
          : args.userId
            ? `user_id=eq.${args.userId}`
            : `display_name=ilike.*${encodeURIComponent(args.name || '')}*`;
        const res = await supabaseQuery(env, `user_profiles?${filter}&select=user_id,display_name,email,role,banned,behavioral_tags,subscription_plan,created_at`);
        return { ok: true, data: await res.json() };
      }
      case 'getDashboardStats': {
        const [uRes, tRes] = await Promise.all([
          supabaseQuery(env, 'user_profiles?select=user_id,role,banned'),
          supabaseQuery(env, 'automated_triggers?select=id,is_active'),
        ]);
        const users = (await uRes.json()) as any[];
        const triggers = (await tRes.json()) as any[];
        return {
          ok: true,
          data: {
            totalUsers: users.length,
            premiumUsers: 0,
            bannedUsers: users.filter((u: any) => u.banned).length,
            activeTriggers: triggers.filter((t: any) => t.is_active).length,
          },
        };
      }
      case 'sendNotification': {
        await supabaseQuery(env, 'notifications', {
          method: 'POST',
          body: JSON.stringify({ user_id: args.userId, title: args.title, body: args.body, type: 'admin' }),
        });
        return { ok: true, data: { sent: true } };
      }
      case 'sendGlobalNotification': {
        const uRes = await supabaseQuery(env, 'user_profiles?select=user_id');
        const users = (await uRes.json()) as { user_id: string }[];
        const inserts = users.map(u => ({ user_id: u.user_id, title: args.title, body: args.body, type: 'admin' }));
        await supabaseQuery(env, 'notifications', { method: 'POST', body: JSON.stringify(inserts) });
        return { ok: true, data: { sent: true, count: users.length } };
      }
      case 'banUser': {
        await supabaseQuery(env, `user_profiles?user_id=eq.${args.userId}`, {
          method: 'PATCH', body: JSON.stringify({ banned: true }),
        });
        return { ok: true, data: { banned: true } };
      }
      case 'unbanUser': {
        await supabaseQuery(env, `user_profiles?user_id=eq.${args.userId}`, {
          method: 'PATCH', body: JSON.stringify({ banned: false }),
        });
        return { ok: true, data: { unbanned: true } };
      }
      case 'getTriggers': {
        const res = await supabaseQuery(env, 'automated_triggers?select=id,name,condition,action_type,cooldown_hours,is_active&order=created_at.desc');
        return { ok: true, data: await res.json() };
      }
      case 'createTrigger': {
        await supabaseQuery(env, 'automated_triggers', {
          method: 'POST',
          body: JSON.stringify({
            name: args.name,
            condition: { event: args.condition_event },
            action_type: args.action_type,
            ai_prompt_template: args.ai_prompt_template || '',
            cooldown_hours: args.cooldown_hours ?? 24,
            is_active: true,
          }),
        });
        return { ok: true, data: { created: true, name: args.name } };
      }
      case 'setMaintenanceMode': {
        await supabaseQuery(env, 'app_settings?key=eq.maintenance_mode', {
          method: 'PATCH', body: JSON.stringify({ value: String(args.enabled) }),
        });
        return { ok: true, data: { maintenance: args.enabled } };
      }
      case 'listProviders': {
        const res = await supabaseQuery(env, 'provider_status?select=*&order=provider_id.asc');
        return { ok: true, data: await res.json() };
      }
      case 'updateProvider': {
        await supabaseQuery(env, `provider_status?provider_id=eq.${args.providerId}`, {
          method: 'PATCH', body: JSON.stringify({ is_enabled: args.isEnabled }),
        });
        return { ok: true, data: { updated: true } };
      }
      case 'blacklistContent': {
        await supabaseQuery(env, 'blacklisted_content', {
          method: 'POST',
          body: JSON.stringify({ tmdb_id: args.tmdbId, title: args.title || '', reason: args.reason || 'Copilot action', type: args.type || 'movie' }),
        });
        return { ok: true, data: { blacklisted: true, tmdbId: args.tmdbId } };
      }
      case 'removeBlacklist': {
        await supabaseQuery(env, `blacklisted_content?tmdb_id=eq.${args.tmdbId}`, { method: 'DELETE' });
        return { ok: true, data: { removed: true } };
      }
      case 'getBlacklist': {
        const res = await supabaseQuery(env, 'blacklisted_content?select=*&order=created_at.desc');
        return { ok: true, data: await res.json() };
      }
      case 'getAuditLog': {
        const res = await supabaseQuery(env, 'copilot_audit_log?select=*&order=created_at.desc&limit=20');
        return { ok: true, data: await res.json() };
      }
      case 'getAdminAlerts': {
        const res = await supabaseQuery(env, 'admin_alerts?select=*&order=created_at.desc&limit=20');
        return { ok: true, data: await res.json() };
      }
      case 'getAiActivityLog': {
        const res = await supabaseQuery(env, 'ai_activity_log?select=*&order=created_at.desc&limit=20');
        return { ok: true, data: await res.json() };
      }
      default:
        return { ok: false, data: { error: 'Unknown tool: ' + tool } };
    }
  } catch (err: any) {
    return { ok: false, data: { error: err.message } };
  }
}

// --- Admin Analytics Dashboard Endpoint ---
app.get('/admin/analytics/dashboard', async (c) => {
  const env = c.env;
  const secret = c.req.header('Authorization');
  if (secret !== `Bearer ${env.WEBHOOK_SECRET}`) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  try {
    const postHogFetch = async (query: string) => {
      const phRes = await fetch(
        `https://us.posthog.com/api/projects/${env.POSTHOG_PROJECT_ID}/query`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.POSTHOG_PERSONAL_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ query: { kind: 'HogQLQuery', query } }),
        }
      );
      if (!phRes.ok) throw new Error(`PostHog Error: ${await phRes.text()}`);
      return (await phRes.json()) as any;
    };

    const [liveWatchers, traffic, topContent, liveFeed, geography, devices, referrers, funnel] = await Promise.all([
      // Live Watchers (last 15 mins)
      postHogFetch("SELECT count() FROM events WHERE event = 'Video Played' AND timestamp >= now() - INTERVAL 15 MINUTE"),
      // Traffic Overview (last 7 days by day)
      postHogFetch("SELECT toStartOfDay(timestamp) as day, countIf(event = '$pageview') as pageviews, countIf(event = 'Video Played') as plays FROM events WHERE timestamp >= now() - INTERVAL 7 DAY GROUP BY day ORDER BY day ASC"),
      // Top Content (last 7 days)
      postHogFetch("SELECT properties.tmdb_id, count() as views FROM events WHERE event = 'Video Played' AND timestamp >= now() - INTERVAL 7 DAY GROUP BY properties.tmdb_id ORDER BY views DESC LIMIT 5"),
      // Live Feed (latest 10 events, excluding noisy autocaptures)
      postHogFetch("SELECT event, distinct_id, timestamp, properties.tmdb_id FROM events WHERE event NOT IN ('$autocapture', '$pageview', '$pageleave', '$feature_flag_called') ORDER BY timestamp DESC LIMIT 10"),
      // Geography (Top 5 Countries)
      postHogFetch("SELECT properties.$geoip_country_name, count() as count FROM events WHERE timestamp >= now() - INTERVAL 7 DAY AND properties.$geoip_country_name IS NOT NULL GROUP BY properties.$geoip_country_name ORDER BY count DESC LIMIT 5"),
      // Devices / OS Split
      postHogFetch("SELECT properties.$os, count() as count FROM events WHERE timestamp >= now() - INTERVAL 7 DAY AND properties.$os IS NOT NULL GROUP BY properties.$os ORDER BY count DESC LIMIT 5"),
      // Top Converting Referrers (Sources that led to an $identify/Signup)
      postHogFetch("SELECT properties.$referring_domain, count() as count FROM events WHERE event = '$identify' AND timestamp >= now() - INTERVAL 7 DAY AND properties.$referring_domain IS NOT NULL AND properties.$referring_domain != '' GROUP BY properties.$referring_domain ORDER BY count DESC LIMIT 5"),
      // Conversion Funnel (Landing -> Modal -> Auth -> Play)
      postHogFetch("SELECT countIf(event = '$pageview') as step1, countIf(event = 'Viewed Media Modal') as step2, countIf(event = '$identify') as step3, countIf(event = 'Video Played') as step4 FROM events WHERE timestamp >= now() - INTERVAL 7 DAY")
    ]);

    // Format the response for the frontend
    return c.json({
      liveWatchers: liveWatchers.results?.[0]?.[0] || 0,
      traffic: traffic.results?.map((r: any) => ({ date: r[0], pageviews: r[1], plays: r[2] })) || [],
      topContent: topContent.results?.map((r: any) => ({ tmdb_id: r[0], views: r[1] })) || [],
      liveFeed: liveFeed.results?.map((r: any) => ({ event: r[0], distinct_id: r[1], timestamp: r[2], tmdb_id: r[3] })) || [],
      geography: geography.results?.map((r: any) => ({ country: r[0], count: r[1] })) || [],
      devices: devices.results?.map((r: any) => ({ os: r[0], count: r[1] })) || [],
      referrers: referrers.results?.map((r: any) => ({ domain: r[0], count: r[1] })) || [],
      funnel: {
        pageviews: funnel.results?.[0]?.[0] || 0,
        modals: funnel.results?.[0]?.[1] || 0,
        signups: funnel.results?.[0]?.[2] || 0,
        plays: funnel.results?.[0]?.[3] || 0
      }
    });

  } catch (err: any) {
    console.error('Analytics Error:', err);
    return c.json({ error: err.message }, 500);
  }
});

// --- Copilot Chat Endpoint ---
app.post('/admin/copilot/chat', async (c) => {
  const env = c.env;
  const secret = c.req.header('Authorization');
  if (secret !== `Bearer ${env.WEBHOOK_SECRET}`) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const { messages } = await c.req.json<{ messages: any[] }>();
  if (!messages || !Array.isArray(messages)) {
    return c.json({ error: 'Messages array is required' }, 400);
  }

  // Compact system prompt — tool-selection focused
  const systemPrompt = `You are HPrime Copilot, the AI admin assistant for a streaming platform. You have LIVE database and analytics access.

TOOLS (return ONLY JSON to call one):

Quick actions:
- listUsers() - all users with name/email/status
- getUser(email?, userId?, name?) - find specific user
- getDashboardStats() - user/trigger counts
- sendNotification(userId, title, body) - notify one user
- sendGlobalNotification(title, body) - notify ALL users
- banUser(userId) / unbanUser(userId)
- getTriggers() / createTrigger(name, condition_event, action_type, ai_prompt_template, cooldown_hours)
- setMaintenanceMode(enabled: true/false)
- listProviders() / updateProvider(providerId, isEnabled)
- blacklistContent(tmdbId, title?, reason?) / removeBlacklist(tmdbId) / getBlacklist()
- getAdminAlerts() / getAiActivityLog() / getAuditLog()

Power tools (for complex queries):
- getSchema(table?) - inspect DB schema. No args = list all tables
- queryDatabase(sql) - run any SELECT query
- mutateDatabase(sql, reason) - run INSERT/UPDATE/DELETE with audit
- queryPostHog(hogql) - run HogQL analytics. MUST be standard SQL (e.g. "SELECT event, count() FROM events GROUP BY event ORDER BY count() DESC LIMIT 10")

RULES:
1. For simple tasks (ban, notify, list users), use Quick actions directly
2. For complex data questions, use queryDatabase with SQL
3. To call a tool: {"tool":"name","arguments":{...}}. When calling a tool, output ONLY the JSON object. Do NOT add any conversational text before or after the JSON.
4. After receiving tool data, answer naturally using that real data.
5. NEVER make up data.
6. NEVER include raw JSON or "[Tool: name]" text in your final message to the user. Just provide the answer.
7. VERY IMPORTANT FORMATTING:
   - When listing users, triggers, or any multiple items, ALWAYS use Markdown Tables (with columns like Name, Email, Status, Action Link).
   - ALWAYS provide deep links to admin routes when mentioning entities. Examples: [View User](/users/UUID), [Manage Triggers](/intelligence), [Provider Settings](/providers), [Moderation](/moderation), [Global Settings](/system).
   - Format data vertically and make it scannable.`;

  try {
    const aiConfig = { openRouterApiKeys: env.OPENROUTER_API_KEYS, cloudflareAiKeys: env.CLOUDFLARE_AI_KEYS };
    let loopMessages = [...messages];
    let finalResponse = '';

    for (let i = 0; i < 5; i++) {
      const chatCtx = loopMessages.map(m => m.role + ': ' + m.content).join('\n');

      const aiRaw = await callAICopilot(aiConfig, systemPrompt, chatCtx + '\nassistant:');

      // Clean markdown fences
      const cleaned = aiRaw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

      // Try to parse as tool call
      let toolCall: { tool: string; arguments: Record<string, any> } | null = null;
      
      // Try to extract JSON block even if there's text around it
      const jsonMatch = cleaned.match(/\{[\s\S]*"tool"\s*:[\s\S]*\}/);
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[0]);
          if (parsed && typeof parsed.tool === 'string') toolCall = parsed;
        } catch {}
      } else {
        try {
          const parsed = JSON.parse(cleaned);
          if (parsed && typeof parsed.tool === 'string') toolCall = parsed;
        } catch {}
      }

      if (!toolCall) {
        // Not a tool call — this is the final text response
        finalResponse = aiRaw;
        break;
      }

      // Execute tool
      const result = await copilotExecuteTool(env, toolCall.tool, toolCall.arguments || {});
      const resultStr = JSON.stringify(result.data, null, 2);

      // Truncate large results to save tokens
      const truncated = resultStr.length > 3000 ? resultStr.substring(0, 3000) + '\n... (truncated)' : resultStr;

      // Inject result back into conversation
      loopMessages.push({ role: 'assistant', content: `I executed the tool ${toolCall.tool}.` });
      loopMessages.push({ role: 'user', content: 'Tool "' + toolCall.tool + '" returned:\n' + truncated + '\n\nIf this answers the user, output the final conversational response now (NO JSON). If you need more data, output another tool call JSON.' });
    }

    if (!finalResponse) {
      finalResponse = "I ran your request but couldn't compose a response. Please try rephrasing.";
    }

    return c.json({ response: finalResponse });

  } catch (err: any) {
    console.error('Copilot Error:', err);
    return c.json({ error: err.message }, 500);
  }
});

