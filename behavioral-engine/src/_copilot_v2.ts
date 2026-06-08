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
        if (!phRes.ok) return { ok: false, data: { error: `PostHog ${phRes.status}` } };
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
        const res = await supabaseQuery(env, 'user_profiles?select=user_id,display_name,email,is_premium,is_banned,created_at&limit=100&order=created_at.desc');
        return { ok: true, data: await res.json() };
      }
      case 'getUser': {
        const filter = args.email
          ? `email=eq.${encodeURIComponent(args.email)}`
          : args.userId
            ? `user_id=eq.${args.userId}`
            : `display_name=ilike.*${encodeURIComponent(args.name || '')}*`;
        const res = await supabaseQuery(env, `user_profiles?${filter}&select=user_id,display_name,email,is_premium,is_banned,behavioral_tags,subscription_plan,created_at`);
        return { ok: true, data: await res.json() };
      }
      case 'getDashboardStats': {
        const [uRes, tRes] = await Promise.all([
          supabaseQuery(env, 'user_profiles?select=user_id,is_premium,is_banned'),
          supabaseQuery(env, 'automated_triggers?select=id,is_active'),
        ]);
        const users = (await uRes.json()) as any[];
        const triggers = (await tRes.json()) as any[];
        return {
          ok: true,
          data: {
            totalUsers: users.length,
            premiumUsers: users.filter((u: any) => u.is_premium).length,
            bannedUsers: users.filter((u: any) => u.is_banned).length,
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
          method: 'PATCH', body: JSON.stringify({ is_banned: true }),
        });
        return { ok: true, data: { banned: true } };
      }
      case 'unbanUser': {
        await supabaseQuery(env, `user_profiles?user_id=eq.${args.userId}`, {
          method: 'PATCH', body: JSON.stringify({ is_banned: false }),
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
- queryPostHog(hogql) - run HogQL analytics query

RULES:
1. For simple tasks (ban, notify, list users), use Quick actions directly
2. For complex data questions, use queryDatabase with SQL
3. To call a tool: {"tool":"name","arguments":{...}}
4. After receiving tool data, answer naturally using that real data
5. NEVER make up data`;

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
      try {
        const parsed = JSON.parse(cleaned);
        if (parsed && typeof parsed.tool === 'string') toolCall = parsed;
      } catch {}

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
      loopMessages.push({ role: 'assistant', content: '[Tool: ' + toolCall.tool + ']' });
      loopMessages.push({ role: 'user', content: 'Tool "' + toolCall.tool + '" returned:\n' + truncated + '\n\nAnswer the user concisely using this data.' });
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
