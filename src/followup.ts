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
  private readonly seen = new Map<string, number>();

  constructor(private readonly now = () => performance.now()) {}

  open(ctx: WakeContext, deviceId: string): string | undefined {
    const { runId, sessionKey, inputProvenance: source } = ctx;
    if (!runId || !sessionKey) return;
    this.sweep();
    const current = this.windows.get(sessionKey);
    if (current?.runId === runId) return current.claimed ? undefined : current.deviceId;
    // sendText has no run ID. Once another run starts building a prompt in
    // this session, do not let either run borrow the other's send window.
    if (current) this.windows.delete(sessionKey);
    const replay = this.seen.has(runId);
    if (!replay && this.seen.size < MAX_WAKE_IDS) this.seen.set(runId, this.now() + REPLAY_TTL_MS);
    else return;
    if (current || source?.kind !== "inter_session" || !source.sourceSessionKey ||
        source.sourceSessionKey === sessionKey ||
        (source.sourceTool !== "sessions_send" && source.sourceTool !== "subagent_announce" && source.sourceTool !== "subagent_settle")) return;
    if (ctx.channel === "vauxr" &&
        [ctx.chatId, ctx.channelId].some(target => target && target !== deviceId && target !== sessionKey)) return;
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
    for (const [session, wake] of this.windows) {
      if (wake.runId === runId) this.windows.delete(session);
    }
  }

  closeSession(sessionKey: string): void {
    this.windows.delete(sessionKey);
  }

  clear(): void {
    this.windows.clear();
    // Keep live tombstones across socket reconnects.
    this.sweep();
  }

  private sweep(): void {
    const now = this.now();
    for (const [session, wake] of this.windows) if (wake.expiresAt <= now) this.windows.delete(session);
    for (const [run, ttl] of this.seen) if (ttl <= now) this.seen.delete(run);
  }
}
