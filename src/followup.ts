import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

const REPLAY_TTL_MS = 15 * 60_000;
const WAKE_TTL_MS = 90_000;
const MAX_WAKE_IDS = 1024;
const MAX_TEXT_LENGTH = 4096;

interface Wake { deviceId: string; runId: string; key: string; expiresAt: number; claimed: boolean; verified: boolean }
interface WakeContext {
  sessionKey?: string;
  runId?: string;
  chatId?: string;
  channel?: string;
  channelId?: string;
  inputProvenance?: { kind: string; sourceSessionKey?: string; sourceTool?: string };
}

/** Bounded, socket-local windows for trusted wakes targeting a canonical device session. */
export class FollowupGate {
  private readonly windows = new Map<string, Wake>();
  private readonly active = new Map<string, Set<string>>();
  private readonly seen = new Map<string, number>();

  constructor(private readonly now = () => performance.now()) {}

  open(ctx: WakeContext, deviceId: string): string | undefined {
    const { runId, sessionKey, inputProvenance: source } = ctx;
    if (!runId || !sessionKey) return;
    this.sweep();
    const current = this.windows.get(sessionKey);
    const runs = this.active.get(sessionKey);
    if (runs?.has(runId)) return current?.runId === runId && !current.claimed ? current.deviceId : undefined;
    if (this.seen.has(runId)) return;
    const canRemember = this.seen.size < MAX_WAKE_IDS;
    if (canRemember) this.seen.set(runId, this.now() + REPLAY_TTL_MS);

    // sendText identifies a session, not the producing run. Once prompt builds
    // overlap, revoke the window and keep every participant until it finishes.
    // Neither TTL expiry nor a roster/connection failure ends a host run.
    if (runs) {
      runs.add(runId);
      this.windows.delete(sessionKey);
      return;
    }
    if (!canRemember || source?.kind !== "inter_session" || !source.sourceSessionKey ||
        source.sourceSessionKey === sessionKey ||
        (source.sourceTool !== "sessions_send" && source.sourceTool !== "subagent_announce" && source.sourceTool !== "subagent_settle")) return;
    if (ctx.channel === "vauxr" &&
        [ctx.chatId, ctx.channelId].some(target => target && target !== deviceId && target !== sessionKey)) return;
    this.active.set(sessionKey, new Set([runId]));
    const key = createHash("sha256").update(JSON.stringify(["vauxr-followup", sessionKey, deviceId, runId])).digest("hex");
    this.windows.set(sessionKey, { deviceId, runId, key,
      expiresAt: this.now() + WAKE_TTL_MS, claimed: false, verified: false });
    return deviceId;
  }

  verify(sessionKey: string, runId: string): boolean {
    this.sweep();
    const wake = this.windows.get(sessionKey);
    if (!wake || wake.runId !== runId || wake.claimed) return false;
    wake.verified = true;
    return true;
  }

  claim(sessionKey: string, deviceId: string, text: string): { key: string; text: string } | undefined {
    this.sweep();
    const wake = this.windows.get(sessionKey);
    const safeText = text.trim();
    if (!wake?.verified || wake.claimed || wake.deviceId !== deviceId || !safeText ||
        safeText.length > MAX_TEXT_LENGTH || /\bNO_REPLY\b/i.test(safeText)) return;
    // Claim before any I/O. An ambiguous send or reconnect never reopens it.
    wake.claimed = true;
    return { key: wake.key, text: safeText };
  }

  close(runId: string): void {
    for (const [session, runs] of this.active) {
      if (!runs.delete(runId)) continue;
      this.revoke(session, runId);
      if (!runs.size) this.active.delete(session);
      if (this.seen.has(runId) || this.seen.size < MAX_WAKE_IDS) {
        this.seen.set(runId, this.now() + REPLAY_TTL_MS);
      }
    }
  }

  revoke(sessionKey: string, runId?: string): void {
    if (!runId || this.windows.get(sessionKey)?.runId === runId) this.windows.delete(sessionKey);
  }

  clear(): void {
    this.windows.clear();
    // Reconnect retires speech authority, not host runs or replay tombstones.
    this.sweep();
  }

  private sweep(): void {
    const now = this.now();
    for (const [session, wake] of this.windows) if (wake.expiresAt <= now) this.windows.delete(session);
    for (const [run, ttl] of this.seen) if (ttl <= now) this.seen.delete(run);
  }
}
