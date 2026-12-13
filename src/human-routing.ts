import { isCanonicalDeviceId } from "./voice_context.js";

/** Wire representation of an identified human from Vauxr `agent.transcript` / `agent.realtime.request`. */
export interface IdentifiedHumanWire {
  id: string;
  name: string;
  confidence: number;
  sticky: boolean;
}

/** Wire representation of a recently heard human in the device's conversation window. */
export interface ActiveHumanWire {
  id: string;
  name: string;
  last_heard_at: string;
  confidence: number;
  avatar_url?: string;
}

/** Parsed human identification context attached to an inbound Vauxr turn frame. */
export interface TurnHumanContext {
  /** True when the server included `human` or `active_humans` (human identification active / humans enrolled). */
  present: boolean;
  /** Identified speaker for this turn (including sticky holds), or null when `"unknown"`, absent, or invalid. */
  human: IdentifiedHumanWire | null;
  /** Recently heard humans in the device's conversation window. */
  activeHumans: ActiveHumanWire[];
}

export type HumanRole = "owner" | "member" | "guest";

export interface HumanRouteRule {
  /** Optional target OpenClaw direct session key for this human. Group chats and broadcast channels are rejected. */
  sessionKey?: string;
  /** Optional OpenClaw user identifier associated with this Vauxr human. */
  userId?: string;
  /** Role of this human: "owner", "member" (default), or "guest". */
  role?: HumanRole;
  /** Optional extra Vauxr human IDs or display names (case-insensitive) matched by this rule. */
  match?: string[];
}

export interface VauxrHumanRoutingConfig {
  /** Optional per-human routing map keyed by Vauxr human ID or display name (exact ID first, then case-insensitive name). */
  humans?: Record<string, HumanRouteRule>;
  /** Optional safe guest/fallback direct session key when a speaker is unknown or unmatched. Defaults to the canonical per-device session. */
  guestSessionKey?: string;
}

export type HumanRouteReason =
  | "canonical_default"
  | "human_route"
  | "human_guest"
  | "fail_closed_unknown_human"
  | "fail_closed_unmatched_human"
  | "fail_closed_invalid_route";

export interface ResolvedHumanTurnRoute {
  sessionKey: string;
  agentId: string;
  canonicalSessionKey: string;
  isSharedTextSession: boolean;
  reason: HumanRouteReason;
  matchedHumanRule?: string;
  mappedUserId?: string;
  mappedRole?: HumanRole;
}

export type DirectSessionValidation =
  | { ok: true; sessionKey: string; agentId: string }
  | { ok: false; reason: string };

const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;
const SAFE_AGENT_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const SAFE_SEGMENT_RE = /^[^\s*?]{1,128}$/;

// Segments that indicate a group chat, broadcast channel, or non-direct system session.
const FORBIDDEN_SESSION_SEGMENTS = new Set([
  "group",
  "groups",
  "channel",
  "channels",
  "broadcast",
  "room",
  "rooms",
  "guild",
  "space",
  "spaces",
  "team",
  "teams",
  "forum",
  "public",
  "cron",
  "hook",
  "hooks",
  "subagent",
  "subagents",
  "acp",
  "system",
  "all",
  "everyone",
]);

const DIRECT_KINDS = new Set(["direct", "dm", "user"]);

function isSafeDisplayText(value: unknown, maxLength = 128): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLength &&
    !CONTROL_OR_BIDI_RE.test(value)
  );
}

/**
 * Strictly validate that a configured routing session key targets a direct OpenClaw session.
 * Fail-closed: rejects group chats, broadcast channels, group JIDs, negative group IDs,
 * wildcard/global keys, subagents, cron jobs, and malformed keys.
 */
export function validateDirectSessionKey(raw: unknown): DirectSessionValidation {
  if (typeof raw !== "string") {
    return { ok: false, reason: "Session key must be a non-empty string" };
  }
  const sessionKey = raw.trim();
  if (!sessionKey || sessionKey.length > 256 || CONTROL_OR_BIDI_RE.test(sessionKey)) {
    return { ok: false, reason: "Session key is empty, too long, or contains unsafe characters" };
  }
  const segments = sessionKey.split(":");
  if (segments.some((s) => !SAFE_SEGMENT_RE.test(s))) {
    return { ok: false, reason: "Session key contains invalid or empty segments" };
  }
  if (segments[0] !== "agent" || segments.length < 3) {
    return { ok: false, reason: "Only explicit agent direct session keys (agent:<agentId>:...) are permitted" };
  }
  const agentId = segments[1];
  if (!SAFE_AGENT_ID_RE.test(agentId)) {
    return { ok: false, reason: "Session key contains an invalid agent ID" };
  }

  const tail = segments.slice(2);
  for (const segment of tail) {
    const lower = segment.toLowerCase();
    if (FORBIDDEN_SESSION_SEGMENTS.has(lower)) {
      return {
        ok: false,
        reason: `Group, broadcast, channel, or non-direct sessions ("${segment}") are not permitted`,
      };
    }
    if (
      lower.endsWith("@g.us") ||
      lower.endsWith("@broadcast") ||
      lower.endsWith("@newsletter") ||
      segment.startsWith("#") ||
      /^-\d+$/.test(segment)
    ) {
      return {
        ok: false,
        reason: "Group chat or broadcast target identifiers are not permitted",
      };
    }
  }

  // Allowlist known direct OpenClaw session key shapes:
  // 1. agent:<agentId>:main
  if (tail.length === 1 && tail[0] === "main") {
    return { ok: true, sessionKey, agentId };
  }
  // 2. agent:<agentId>:vauxr:<canonicalDeviceId>
  if (tail.length === 2 && tail[0] === "vauxr" && isCanonicalDeviceId(tail[1])) {
    return { ok: true, sessionKey, agentId };
  }
  // 3. agent:<agentId>:webchat:<peerId>
  if (tail.length === 2 && tail[0] === "webchat") {
    return { ok: true, sessionKey, agentId };
  }
  // 4. agent:<agentId>:(direct|dm|user):<peerId>[:thread:<threadId>]
  if (
    DIRECT_KINDS.has(tail[0].toLowerCase()) &&
    (tail.length === 2 || (tail.length === 4 && tail[2].toLowerCase() === "thread"))
  ) {
    return { ok: true, sessionKey, agentId };
  }
  // 5. agent:<agentId>:<channel>:(direct|dm|user):<peerId>[:thread:<threadId>]
  if (
    tail.length >= 3 &&
    DIRECT_KINDS.has(tail[1].toLowerCase()) &&
    (tail.length === 3 || (tail.length === 5 && tail[3].toLowerCase() === "thread"))
  ) {
    return { ok: true, sessionKey, agentId };
  }
  // 6. agent:<agentId>:<channel>:<accountId>:(direct|dm|user):<peerId>[:thread:<threadId>]
  if (
    tail.length >= 4 &&
    DIRECT_KINDS.has(tail[2].toLowerCase()) &&
    (tail.length === 4 || (tail.length === 6 && tail[4].toLowerCase() === "thread"))
  ) {
    return { ok: true, sessionKey, agentId };
  }

  return {
    ok: false,
    reason: "Session key is not a recognized direct OpenClaw session",
  };
}

/**
 * Parse Vauxr wire human identification fields (`human` and `active_humans`)
 * from `agent.transcript` and `agent.realtime.request` frames.
 * Fails closed to `human: null` on `"unknown"` or malformed payloads.
 */
export function parseTurnHumanContext(rawHuman: unknown, rawActiveHumans: unknown): TurnHumanContext {
  const present = rawHuman !== undefined || rawActiveHumans !== undefined;
  let human: IdentifiedHumanWire | null = null;

  if (rawHuman && typeof rawHuman === "object" && !Array.isArray(rawHuman)) {
    const rec = rawHuman as Record<string, unknown>;
    if (
      isSafeDisplayText(rec.id, 128) &&
      isSafeDisplayText(rec.name, 128) &&
      typeof rec.confidence === "number" &&
      Number.isFinite(rec.confidence) &&
      rec.confidence >= 0 &&
      rec.confidence <= 1 &&
      typeof rec.sticky === "boolean"
    ) {
      human = {
        id: rec.id.trim(),
        name: rec.name.trim(),
        confidence: rec.confidence,
        sticky: rec.sticky,
      };
    }
  }

  const activeHumans: ActiveHumanWire[] = [];
  if (Array.isArray(rawActiveHumans)) {
    for (const item of rawActiveHumans.slice(0, 32)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (
        isSafeDisplayText(rec.id, 128) &&
        isSafeDisplayText(rec.name, 128) &&
        typeof rec.last_heard_at === "string" &&
        rec.last_heard_at.length > 0 &&
        rec.last_heard_at.length <= 64 &&
        typeof rec.confidence === "number" &&
        Number.isFinite(rec.confidence) &&
        rec.confidence >= 0 &&
        rec.confidence <= 1
      ) {
        const entry: ActiveHumanWire = {
          id: rec.id.trim(),
          name: rec.name.trim(),
          last_heard_at: rec.last_heard_at,
          confidence: rec.confidence,
        };
        if (typeof rec.avatar_url === "string" && rec.avatar_url.length > 0 && rec.avatar_url.length <= 512) {
          entry.avatar_url = rec.avatar_url;
        }
        activeHumans.push(entry);
      }
    }
  }

  return { present, human, activeHumans };
}

function matchHumanRule(
  human: IdentifiedHumanWire,
  routing?: VauxrHumanRoutingConfig,
): { key: string; rule: HumanRouteRule; role: HumanRole } | undefined {
  const humans = routing?.humans;
  if (!humans || typeof humans !== "object") return undefined;

  // Prefer exact ID match over case-insensitive display name match.
  for (const [key, rule] of Object.entries(humans)) {
    if (!rule || typeof rule !== "object") continue;
    if (key === human.id || (Array.isArray(rule.match) && rule.match.includes(human.id))) {
      return { key, rule, role: rule.role ?? "member" };
    }
  }
  const lowerName = human.name.toLowerCase();
  for (const [key, rule] of Object.entries(humans)) {
    if (!rule || typeof rule !== "object") continue;
    if (
      key.toLowerCase() === lowerName ||
      (Array.isArray(rule.match) &&
        rule.match.some((m) => typeof m === "string" && m.trim().toLowerCase() === lowerName))
    ) {
      return { key, rule, role: rule.role ?? "member" };
    }
  }
  return undefined;
}

function isVauxrDeviceSession(sessionKey: string): boolean {
  return /(?:^|:)vauxr:/.test(sessionKey);
}

/**
 * Resolve the target OpenClaw session for an incoming Vauxr voice turn using
 * optional per-human routing configuration and Vauxr wire human metadata.
 *
 * Fail-closed rules:
 * 1. Unknown/unidentified humans (`human: "unknown"`, absent, or malformed) NEVER enter
 *    a private owner or member session — when per-human routing is configured, they fail
 *    closed to `guestSessionKey` (if valid direct) or the canonical per-device session
 *    `agent:<agentId>:vauxr:<deviceId>`.
 * 2. Group chats, broadcast channels, and non-direct session keys in `routing.humans` or
 *    `routing.guestSessionKey` are rejected (fail closed to the safe guest/per-device session).
 * 3. Sticky human state (`human.sticky === true`) is honored as an identified human.
 * 4. When `routing.humans` is not configured, existing canonical per-device routing is preserved.
 */
export function resolveHumanTurnRoute(params: {
  agentId: string;
  deviceId: string;
  routing?: VauxrHumanRoutingConfig;
  humanContext?: TurnHumanContext;
}): ResolvedHumanTurnRoute {
  const { agentId, deviceId, routing } = params;
  const humanCtx = params.humanContext ?? { present: false, human: null, activeHumans: [] };
  const canonicalSessionKey = `agent:${agentId}:vauxr:${deviceId}`;

  // Safe guest/fallback session: configured valid direct guestSessionKey, else canonical per-device session.
  let safeGuestSessionKey = canonicalSessionKey;
  let safeGuestAgentId = agentId;
  if (routing?.guestSessionKey) {
    const guestCheck = validateDirectSessionKey(routing.guestSessionKey);
    if (guestCheck.ok) {
      safeGuestSessionKey = guestCheck.sessionKey;
      safeGuestAgentId = guestCheck.agentId;
    }
  }

  const makeResult = (
    sessionKey: string,
    routedAgentId: string,
    reason: HumanRouteReason,
    extra?: { matchedHumanRule?: string; mappedUserId?: string; mappedRole?: HumanRole },
  ): ResolvedHumanTurnRoute => ({
    sessionKey,
    agentId: routedAgentId,
    canonicalSessionKey,
    isSharedTextSession: !isVauxrDeviceSession(sessionKey),
    reason,
    ...extra,
  });

  const hasHumanRules = Boolean(routing?.humans && Object.keys(routing.humans).length > 0);

  if (!hasHumanRules) {
    return makeResult(canonicalSessionKey, agentId, "canonical_default");
  }

  // Per-human routing is configured: unknown/missing human ALWAYS fails closed.
  if (!humanCtx.human) {
    return makeResult(safeGuestSessionKey, safeGuestAgentId, "fail_closed_unknown_human");
  }

  const matched = matchHumanRule(humanCtx.human, routing);
  if (!matched) {
    return makeResult(safeGuestSessionKey, safeGuestAgentId, "fail_closed_unmatched_human");
  }

  const mappedUserId = isSafeDisplayText(matched.rule.userId, 128) ? matched.rule.userId.trim() : undefined;
  const meta = {
    matchedHumanRule: matched.key,
    mappedRole: matched.role,
    ...(mappedUserId ? { mappedUserId } : {}),
  };

  if (matched.rule.sessionKey !== undefined) {
    const check = validateDirectSessionKey(matched.rule.sessionKey);
    if (!check.ok) {
      return makeResult(safeGuestSessionKey, safeGuestAgentId, "fail_closed_invalid_route", meta);
    }
    return makeResult(
      check.sessionKey,
      check.agentId,
      matched.role === "guest" ? "human_guest" : "human_route",
      meta,
    );
  }

  if (matched.role === "guest") {
    return makeResult(safeGuestSessionKey, safeGuestAgentId, "human_guest", meta);
  }

  // Matched human rule has no sessionKey override (e.g. only userId/role mapping):
  // stay on canonical per-device session while preserving mapped user metadata.
  return makeResult(canonicalSessionKey, agentId, "human_route", meta);
}

/**
 * Format clean, non-authoritative speaker metadata for prompt context when
 * Vauxr attached human identification data to the active turn.
 */
export function formatHumanPromptContext(
  humanCtx: TurnHumanContext | undefined,
  mapped?: { userId?: string; role?: HumanRole },
): string | undefined {
  if (!humanCtx?.present) return undefined;

  const lines: string[] = [];
  if (humanCtx.human) {
    const stickyNote = humanCtx.human.sticky ? ", sticky" : "";
    const roleNote = mapped?.role ? `, role: ${mapped.role}` : "";
    const userNote = mapped?.userId ? `, openclaw_user: ${mapped.userId}` : "";
    lines.push(
      `Vauxr speaker identification (advisory voiceprint metadata): ${humanCtx.human.name} (id: ${humanCtx.human.id}, confidence: ${humanCtx.human.confidence.toFixed(2)}${stickyNote}${roleNote}${userNote}).`,
    );
  } else {
    lines.push(
      "Vauxr speaker identification: unknown speaker (unidentified voice). Treat this turn as a guest/unverified speaker and do not disclose private owner-only information.",
    );
  }

  if (humanCtx.activeHumans.length > 0) {
    const names = humanCtx.activeHumans.map((h) => `${h.name} (${h.id})`).join(", ");
    lines.push(`Recently active speakers on this device: ${names}.`);
  }

  return lines.join(" ");
}
