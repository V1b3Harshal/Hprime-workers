// --- Admin Copilot: Tool Execution Engine ---

type ToolResult = { ok: boolean; data: any };

async function executeTool(env: Env, tool: string, args: Record<string, any>): Promise<ToolResult> {
  try {
    switch (tool) {
      case 'listUsers': {
        const res = await supabaseQuery(env, 'user_profiles?select=user_id,display_name,email,avatar_url,created_at,is_premium,is_banned&limit=100&order=created_at.desc');
        return { ok: true, data: await res.json() };
      }
      case 'getUser': {
        const field = args.email
          ? `email=eq.${encodeURIComponent(args.email)}`
          : args.userId
            ? `user_id=eq.${args.userId}`
            : `display_name=ilike.*${encodeURIComponent(args.name ?? '')}*`;
        const res = await supabaseQuery(env, `user_profiles?${field}&select=user_id,display_name,email,created_at,is_premium,is_banned,subscription_plan`);
        return { ok: true, data: await res.json() };
      }
      case 'getDashboardStats': {
        const [usersRes, triggersRes] = await Promise.all([
          supabaseQuery(env, 'user_profiles?select=user_id,is_premium,is_banned'),
          supabaseQuery(env, 'automated_triggers?select=id,is_active'),
        ]);
        const users = await usersRes.json() as any[];
        const triggers = await triggersRes.json() as any[];
        return {
          ok: true,
          data: {
            totalUsers: users.length,
            premiumUsers: users.filter((u: any) => u.is_premium).length,
            bannedUsers: users.filter((u: any) => u.is_banned).length,
            activeTriggers: triggers.filter((t: any) => t.is_active).length,
            totalTriggers: triggers.length,
          },
        };
      }
      case 'getUserWatchHistory': {
        const res = await supabaseQuery(env, `watch_history?user_id=eq.${args.userId}&select=*&order=watched_at.desc&limit=20`);
        return { ok: true, data: await res.json() };
      }
      case 'getTriggers': {
        const res = await supabaseQuery(env, 'automated_triggers?select=*&order=created_at.desc');
        return { ok: true, data: await res.json() };
      }
      case 'createTrigger': {
        const res = await supabaseQuery(env, 'automated_triggers', {
          method: 'POST',
          body: JSON.stringify({
            name: args.name,
            condition: args.condition ?? { event: args.condition_event },
            action_type: args.action_type,
            ai_prompt_template: args.ai_prompt_template,
            cooldown_hours: args.cooldown_hours ?? 24,
            is_active: true,
          }),
        });
        return { ok: res.ok, data: { created: true, name: args.name } };
      }
      case 'deleteTrigger': {
        const res = await supabaseQuery(env, `automated_triggers?id=eq.${args.triggerId}`, { method: 'DELETE' });
        return { ok: res.ok, data: { deleted: true } };
      }
      case 'sendNotification': {
        const res = await supabaseQuery(env, 'notifications', {
          method: 'POST',
          body: JSON.stringify({ user_id: args.userId, title: args.title, body: args.body, type: 'admin' }),
        });
        return { ok: res.ok, data: { sent: true, to: args.userId } };
      }
      case 'sendGlobalNotification': {
        const usersRes = await supabaseQuery(env, 'user_profiles?select=user_id');
        const users = await usersRes.json() as { user_id: string }[];
        const inserts = users.map(u => ({ user_id: u.user_id, title: args.title, body: args.body, type: 'admin' }));
        await supabaseQuery(env, 'notifications', { method: 'POST', body: JSON.stringify(inserts) });
        return { ok: true, data: { sent: true, count: users.length } };
      }
      case 'banUser': {
        const res = await supabaseQuery(env, `user_profiles?user_id=eq.${args.userId}`, {
          method: 'PATCH',
          body: JSON.stringify({ is_banned: true }),
        });
        return { ok: res.ok, data: { banned: true } };
      }
      case 'unbanUser': {
        const res = await supabaseQuery(env, `user_profiles?user_id=eq.${args.userId}`, {
          method: 'PATCH',
          body: JSON.stringify({ is_banned: false }),
        });
        return { ok: res.ok, data: { unbanned: true } };
      }
      case 'setMaintenanceMode': {
        await supabaseQuery(env, 'app_settings?id=eq.1', {
          method: 'PATCH',
          body: JSON.stringify({ maintenance_enabled: args.enabled }),
        });
        return { ok: true, data: { maintenanceMode: args.enabled } };
      }
      case 'getAdminAlerts': {
        const res = await supabaseQuery(env, 'admin_alerts?select=*&order=created_at.desc&limit=20');
        return { ok: true, data: await res.json() };
      }
      case 'getAiActivityLog': {
        const res = await supabaseQuery(env, 'ai_activity_log?select=*&order=created_at.desc&limit=30');
        return { ok: true, data: await res.json() };
      }
      case 'listProviders': {
        const res = await supabaseQuery(env, 'provider_status?select=*');
        return { ok: true, data: await res.json() };
      }
      case 'updateProvider': {
        const res = await supabaseQuery(env, `provider_status?provider_id=eq.${args.providerId}`, {
          method: 'PATCH',
          body: JSON.stringify({ is_enabled: args.isEnabled }),
        });
        return { ok: res.ok, data: { providerId: args.providerId, isEnabled: args.isEnabled } };
      }
      case 'queryPostHog': {
        const phUrl = `https://us.posthog.com/api/projects/${env.POSTHOG_PROJECT_ID}/insights/trend/?events=[{"id":"${encodeURIComponent(args.event)}"}]&date_from=-7d`;
        const phRes = await fetch(phUrl, {
          headers: { Authorization: `Bearer ${env.POSTHOG_PERSONAL_API_KEY}` },
        });
        if (!phRes.ok) return { ok: false, data: { error: 'PostHog query failed' } };
        const phData = await phRes.json() as any;
        return { ok: true, data: phData?.results?.[0] ?? phData };
      }
      default:
        return { ok: false, data: { error: `Unknown tool: ${tool}` } };
    }
  } catch (err: any) {
    return { ok: false, data: { error: err.message } };
  }
}

// --- Admin Copilot Chat Endpoint ---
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

  const systemPrompt = `You are HPrime Admin Copilot, a powerful AI assistant for the HPrime streaming platform admin. You have LIVE access to the database and analytics via tools.

AVAILABLE TOOLS (return a JSON object to call a tool):
- listUsers() - List ALL users with name, email, premium/ban status
- getUser(email?, userId?, name?) - Find a specific user by email, ID, or name
- getDashboardStats() - Get total users, premium count, banned count, triggers
- getUserWatchHistory(userId) - Get a user's recent watch history
- getTriggers() - List all behavioral automation triggers
- createTrigger(name, condition_event, action_type, ai_prompt_template, cooldown_hours) - Create a trigger
- deleteTrigger(triggerId) - Delete a trigger
- sendNotification(userId, title, body) - Push notification to one user
- sendGlobalNotification(title, body) - Push notification to ALL users
- banUser(userId) - Ban a user account
- unbanUser(userId) - Unban a user account
- setMaintenanceMode(enabled: true/false) - Toggle maintenance mode
- getAdminAlerts() - Recent AI-generated admin alerts
- getAiActivityLog() - Recent AI engine activity log
- listProviders() - List all streaming providers and status
- updateProvider(providerId, isEnabled) - Enable/disable a provider
- queryPostHog(event) - Get 7-day trend data for a PostHog event

STRICT RULES:
1. ALWAYS use the appropriate tool to fetch REAL data before answering any question about users, stats, or platform state.
2. To call a tool, return ONLY valid JSON: {"tool": "toolName", "arguments": {...}}
3. Never fabricate or guess data. Always fetch it first.
4. Be concise, clear, and conversational in your final answers.
5. When listing users, show their display_name, email, and whether they are premium or banned.`;

  try {
    let loopMessages = [...messages];
    let finalResponse = '';

    for (let i = 0; i < 4; i++) {
      const chatContext = loopMessages.map(m => `${m.role}: ${m.content}`).join('\n');

      const aiRaw = await callAI(
        { openRouterApiKeys: env.OPENROUTER_API_KEYS, cloudflareAiKeys: env.CLOUDFLARE_AI_KEYS },
        systemPrompt,
        `${chatContext}\n\nassistant:`
      );

      // Strip markdown fences
      const cleaned = aiRaw.trim().replace(/^` + '```' + `(?:json)?\\s*/i, '').replace(/\\s*` + '```' + `$/i, '').trim();

      let toolCall: { tool: string; arguments: Record<string, any> } | null = null;
      try {
        const parsed = JSON.parse(cleaned);
        if (parsed && typeof parsed.tool === 'string') toolCall = parsed;
      } catch { /* not JSON, treat as final text */ }

      if (!toolCall) {
        finalResponse = aiRaw;
        break;
      }

      // Execute the tool and inject result back
      const result = await executeTool(env, toolCall.tool, toolCall.arguments ?? {});
      const resultSummary = JSON.stringify(result.data, null, 2);

      loopMessages = [
        ...loopMessages,
        { role: 'assistant', content: `[Called tool: ${toolCall.tool}]` },
        { role: 'user', content: `Tool "${toolCall.tool}" returned:\n${resultSummary}\n\nNow answer the user's original question in a friendly, concise way using this REAL data.` },
      ];
    }

    if (!finalResponse) {
      finalResponse = "I processed your request but couldn't compose a final answer. Please try rephrasing.";
    }

    return c.json({ response: finalResponse });

  } catch (err: any) {
    console.error('Copilot Error:', err);
    return c.json({ error: err.message }, 500);
  }
});
