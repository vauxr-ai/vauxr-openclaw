import type { MsgContext } from "openclaw/plugin-sdk/reply-runtime";

export function isCanonicalDeviceId(id: string): boolean {
  return id.length === 68 && /^dev_[a-f0-9]{64}$/.test(id);
}

/** Extract only the configured agent's canonical Vauxr session address. */
export function deviceIdFromVoiceSession(agentId: string, sessionKey: string): string | undefined {
  const prefix = `agent:${agentId}:vauxr:`;
  if (!sessionKey.startsWith(prefix)) return;
  const id = sessionKey.slice(prefix.length);
  return isCanonicalDeviceId(id) ? id : undefined;
}

/** Standard and Realtime share this device/session mapping. deviceId must come from the authenticated server. A validated friendly label
 * affects display only: sender, history key and tool policy continue using deviceId.
 * Timestamp uses milliseconds, unlike enrollment deadlines (Unix seconds). */
export function voiceContext(
  agentId: string,
  deviceId: string,
  displayName?: unknown,
  sessionKeyOverride?: string,
): MsgContext {
  return {
    From: deviceId,
    SenderId: deviceId,
    SenderName: deviceId,
    ConversationLabel: friendlyDeviceTitle(displayName) ?? deviceId,
    SessionKey: sessionKeyOverride ?? `agent:${agentId}:vauxr:${deviceId}`,
    Provider: "vauxr",
    Surface: "vauxr",
    Timestamp: Date.now(),
  };
}

// Reject malformed display metadata rather than coercing objects or rendering
// control/bidi characters. Raw legacy `name` / hello labels are not authoritative.
function friendlyDeviceTitle(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 128) return undefined;
  if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(value)) return undefined;
  return value.trim() || undefined;
}

