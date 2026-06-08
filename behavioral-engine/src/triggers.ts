export interface Trigger {
  id: string;
  name: string;
  condition: {
    tag?: string;
    event?: string;
    event_count?: { event: string; threshold: number; window_hours?: number };
    inactive_days?: number;
    event_property?: { event: string; property: string; value: string | number };
  };
  action_type: 
    | 'push_notification' 
    | 'survey' 
    | 'email' 
    | 'admin_insight'
    | 'admin_notification'
    | 'posthog_action';
  ai_prompt_template: string;
  cooldown_hours: number;
}

interface UserState {
  tags: string[];
  recentEvents: Array<{ event: string; timestamp: string }>;
  lastNotifiedAt?: string;
}

/**
 * Evaluate which triggers should fire for a given user + incoming event.
 */
export function evaluateTriggers(
  triggers: Trigger[],
  userState: UserState,
  incomingEvent: { event: string; timestamp: string; properties?: Record<string, unknown> }
): Trigger[] {
  const now = Date.now();

  return triggers.filter((trigger) => {
    // Cooldown check (skip entirely if cooldown_hours is 0)
    if (trigger.cooldown_hours > 0 && userState.lastNotifiedAt) {
      const cooldownMs = trigger.cooldown_hours * 60 * 60 * 1000;
      if (now - new Date(userState.lastNotifiedAt).getTime() < cooldownMs) {
        return false;
      }
    }

    const cond = trigger.condition;

    // Tag-based trigger
    if (cond.tag && userState.tags.includes(cond.tag)) {
      return true;
    }

    // Single event trigger
    if (cond.event && incomingEvent.event === cond.event) {
      return true;
    }

    // Event property trigger
    if (cond.event_property) {
      const { event, property, value } = cond.event_property;
      if (incomingEvent.event === event && incomingEvent.properties?.[property] === value) {
        return true;
      }
    }

    // Event count threshold trigger
    if (cond.event_count) {
      const windowMs = (cond.event_count.window_hours ?? 24) * 60 * 60 * 1000;
      const cutoff = now - windowMs;
      const count = userState.recentEvents.filter(
        (e) => e.event === cond.event_count!.event && new Date(e.timestamp).getTime() > cutoff
      ).length;

      // +1 for the incoming event if it matches
      const total = count + (incomingEvent.event === cond.event_count.event ? 1 : 0);
      if (total >= cond.event_count.threshold) {
        return true;
      }
    }

    // Inactivity trigger (checked separately via cron, not webhook)
    // Skipped here — handled by scheduled handler

    return false;
  });
}
