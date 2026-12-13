/** Wire representation of an identified human on Vauxr `agent.transcript` / `agent.realtime.request`. */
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

/** Parsed speaker identification metadata from an inbound Vauxr turn frame. */
export interface TurnHumanContext {
  /** True when the server included `human` or `active_humans` on the turn frame. */
  present: boolean;
  /** Identified speaker (including sticky holds), or null when `"unknown"`, absent, or invalid. */
  human: IdentifiedHumanWire | null;
  /** Recently heard humans in the device's conversation window. */
  activeHumans: ActiveHumanWire[];
}

const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;

function isSafeText(value: unknown, maxLength = 128): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLength &&
    !CONTROL_OR_BIDI_RE.test(value)
  );
}

function isUnitScore(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/**
 * Parse Vauxr wire human identification fields (`human` and `active_humans`).
 * Fails closed to `human: null` on `"unknown"` or malformed/unsafe payloads.
 */
export function parseTurnHumanContext(rawHuman: unknown, rawActiveHumans: unknown): TurnHumanContext {
  const present = rawHuman !== undefined || rawActiveHumans !== undefined;
  let human: IdentifiedHumanWire | null = null;

  if (rawHuman && typeof rawHuman === "object" && !Array.isArray(rawHuman)) {
    const rec = rawHuman as Record<string, unknown>;
    if (
      isSafeText(rec.id) &&
      isSafeText(rec.name) &&
      isUnitScore(rec.confidence) &&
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
        isSafeText(rec.id) &&
        isSafeText(rec.name) &&
        typeof rec.last_heard_at === "string" &&
        rec.last_heard_at.length > 0 &&
        rec.last_heard_at.length <= 64 &&
        isUnitScore(rec.confidence)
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

/**
 * Format clean, non-authoritative speaker metadata for session prompt context
 * when Vauxr attached `human` or `active_humans` to the active turn.
 */
export function formatHumanPromptContext(humanCtx: TurnHumanContext | undefined): string | undefined {
  if (!humanCtx?.present) return undefined;

  const lines: string[] = [];
  if (humanCtx.human) {
    const stickyNote = humanCtx.human.sticky ? ", sticky" : "";
    lines.push(
      `Vauxr speaker identification: ${humanCtx.human.name} (id: ${humanCtx.human.id}, confidence: ${humanCtx.human.confidence.toFixed(2)}${stickyNote}).`,
    );
  } else {
    lines.push("Vauxr speaker identification: unknown speaker (unrecognized voice).");
  }

  if (humanCtx.activeHumans.length > 0) {
    const names = humanCtx.activeHumans.map((h) => `${h.name} (${h.id})`).join(", ");
    lines.push(`Recently active speakers on this device: ${names}.`);
  }

  return lines.join(" ");
}
