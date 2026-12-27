import { deviceIdFromVoiceSession, isCanonicalDeviceId, voiceContext } from "./voice_context.js";
import { formatHumanPromptContext, parseTurnHumanContext, type TurnHumanContext } from "./human-identity.js";
import { RealtimeConversations } from "./realtime.js";
import { AsyncLocalStorage } from "node:async_hooks";
import WebSocket from "ws";
import { endpoints } from "./transport.js";
import type { VauxrAuth } from "./auth.js";
import type { OpenClawPluginApi, OpenClawConfig } from "openclaw/plugin-sdk/core";
import type { MsgContext } from "openclaw/plugin-sdk/reply-runtime";
import { VauxrAPIClient } from "./api-client.js";

/** Vauxr protocol frames sent by vauxr to the channel plugin */
interface VauxrInboundFrame {
  type: "agent.realtime.request" | "agent.transcript" | "agent.device_state" | "agent.ready" | "agent.ui.result" | "agent.followup.result" | "error";
  result?: unknown;
  error?: string;
  requestId?: string;
  session?: string;
  operation?: string;
  payload?: Record<string, unknown>;
  deviceId?: string;
  text?: string;
  state?: string;
  name?: string;
  // Optional server-stored display metadata; never an identity or routing key.
  deviceDisplayName?: unknown;
  // Optional Vauxr speaker identification metadata on turn frames.
  human?: unknown;
  active_humans?: unknown;
  code?: string;
  message?: string;
  agentId?: string;
  idempotencyKey?: string;
  status?: string;
}

/** Vauxr protocol frames sent by the channel plugin to vauxr */
type VauxrOutboundFrame =
  | { type: "agent.realtime.result"; requestId: string; deviceId: string; result?: unknown; error?: string }
  | { type: "agent.auth"; token: string }
  | { type: "agent.ui.action"; deviceId: string; requestId: string; action: Record<string, unknown> }
  | { type: "agent.followup"; deviceId: string; idempotencyKey: string; text: string }
  | { type: "agent.response.delta"; deviceId: string; runId: string; text: string }
  | { type: "agent.response.end"; deviceId: string; runId: string }
  | { type: "agent.response.error"; deviceId: string; runId: string; message: string };

interface VauxrBridgeConfig {
  url: string;
  httpUrl?: string;
  strictTls?: boolean;
  voiceSystemPrompt?: string;
}

interface ActiveVauxrTurn {
  deviceId: string;
  sessionKey: string;
  humanContext?: TurnHumanContext;
  protocolRunId: string;
  collect?: (text: string) => void;
  consultRunId?: string;
  yielded?: true;
  error?: boolean;
  terminalSent?: true;
  retired?: true;
  streamedAssistantText?: true;
  deliveredBlockText?: true;
  deliveredFinalText?: true;
  outboundSequence: number;
  spokenPreambleItems?: Set<string>;
}

interface PendingTranscript {
  deviceId: string;
  text: string;
  deviceDisplayName?: unknown;
  humanContext?: TurnHumanContext;
}

interface OutboundTurnContext {
  bridge: VauxrBridge;
  turn: ActiveVauxrTurn;
}

const outboundTurnContext = new AsyncLocalStorage<OutboundTurnContext>();

export function currentTurnContextState(): "absent" | "active" | "retired" {
  const context = outboundTurnContext.getStore();
  if (!context) return "absent";
  return context.bridge.ownsTurn(context.turn) ? "active" : "retired";
}

export interface FollowupPromptContext {
  sessionKey?: string;
  runId?: string;
  chatId?: string;
  channel?: string;
  channelId?: string;
  inputProvenance?: { kind: string; sourceSessionKey?: string; sourceTool?: string };
}

/** Deliver message-tool text only to the exact voice turn that invoked it. */
export function deliverCurrentTurnText(deviceId: string, text: string): string {
  const context = outboundTurnContext.getStore();
  if (!context) throw new Error("No active Vauxr voice turn for outbound text");
  return context.bridge.deliverTurnText(context.turn, deviceId, text);
}

export function currentContextAction(action: Record<string, unknown>): Promise<unknown> {
  const context = outboundTurnContext.getStore();
  if (!context) throw new Error("No Vauxr turn context");
  return context.bridge.contextAction(context.turn, action);
}

const INITIAL_RECONNECT_MS = 1000;
const MAX_RECONNECT_MS = 30000;
const SILENT_REPLY_SENTINEL = "NO_REPLY";
// Busy devices acknowledge custody with "held". An idle native device may
// spend up to 15s bootstrapping before audio starts, and replies only after
// playback. Bound the tool wait rather than waiting out the server's full TTS budget.
const FOLLOWUP_CONFIRMATION_MS = 20_000;
const MAX_FOLLOWUP_TEXT_LENGTH = 4096;

/** Owns authenticated socket output, not SDK task cancellation or device playback.
 * A bridge survives socket reconnect; realtime deduplication survives with it.
 * Standard and consult dispatch share per-device exclusion and durable history. */
export class VauxrBridge {
  private conversations?: RealtimeConversations;
  // Memoized results live for this bridge instance, including across socket
  // reconnects; release removes session scope, not request history.
  private realtimeRequests = new Map<string, Promise<unknown>>();
  private realtimeTails = new Map<string, Promise<unknown>>();
  private ws: WebSocket | null = null;
  private reconnectMs = INITIAL_RECONNECT_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeEvents: (() => void) | null = null;
  private started = false;
  // One inflight turn per device. SDK run IDs are registered by the
  // dispatch-specific onAgentRunStart callback, never inferred from a shared
  // session key: a retired dispatch can still emit events for that session.
  private activeRuns = new Map<string, ActiveVauxrTurn>(); // deviceId → turn
  private runIdToTurn = new Map<string, ActiveVauxrTurn>(); // sdkRunId → turn
  // Single-slot latest-wins replacement queue per device while an in-flight
  // OpenClaw turn is still holding the session lane.
  private pendingTranscripts = new Map<string, PendingTranscript>(); // deviceId → queued replacement
  // Per-device silent-reply sentinel state. "NO_REPLY" often arrives split
  // across streaming deltas (e.g. "NO" then "_REPLY"), so we buffer until
  // the accumulated text either matches the sentinel (suppress the whole
  // run) or diverges (flush and pass through).
  private sentinelBuffer = new Map<string, string>(); // deviceId → held delta text
  private sentinelMode = new Map<string, "passthrough" | "suppressed">();
  private wsUrl: string;
  private authenticated = false;
  private voiceActionRequests = new Map<string, { deviceId: string; resolve: (result: unknown) => void;
    reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private generation = 0;
  private readonly deviceRoster?: VauxrAPIClient;
  private readonly followupResults = new Map<string, {
    deviceId: string;
    settle: (accepted: boolean) => void;
  }>();
  #socketCredential?: string;

  constructor(
    private api: OpenClawPluginApi,
    private config: VauxrBridgeConfig,
    private auth?: VauxrAuth,
  ) {
    // Derive WS URL from HTTP base URL
    const selected = endpoints(config);
    this.wsUrl = selected.wsUrl;
    if (auth) this.deviceRoster = new VauxrAPIClient(selected.origin, () => auth.bearer(), undefined, config.strictTls);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.connect();
    this.subscribeAgentEvents();
  }

  stop(): void {
    this.generation++;
    if (!this.started) return;
    this.started = false;
    this.retireTurns();
    this.auth?.disconnected();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.unsubscribeEvents) {
      this.unsubscribeEvents();
      this.unsubscribeEvents = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    // Reset the backoff so a subsequent stop/start cycle (e.g. channel
    // aborts then restarts) begins reconnecting at INITIAL_RECONNECT_MS
    // instead of inheriting whatever escalated delay the previous run
    // had accumulated.
    this.reconnectMs = INITIAL_RECONNECT_MS;
  }

  // Retires output ownership only: SDK dispatches/tools may still finish.
  // There is no backend-cancel frame in this protocol.
  private retireTurns() {
    this.authenticated = false;
    for (const turn of this.activeRuns.values()) {
      turn.retired = true;
      turn.terminalSent = true;
    }
    for (const pending of this.voiceActionRequests.values()) {
      clearTimeout(pending.timer); pending.reject(new Error("Vauxr disconnected; check device state before retrying"));
    }
    this.voiceActionRequests.clear();
    this.activeRuns.clear(); this.runIdToTurn.clear();
    this.pendingTranscripts.clear();
    this.sentinelBuffer.clear(); this.sentinelMode.clear();
    for (const result of this.followupResults.values()) result.settle(false);
  }

  // Retires a single device's active turn before queuing a replacement
  // transcript. Leaves the retired turn in activeRuns until its OpenClaw
  // dispatch settles so the session lane is released before the replacement
  // dispatches. Does not emit a stale agent.response.end so the replacement
  // turn owns the device's next response frames cleanly.
  private retireDeviceTurn(deviceId: string): void {
    const existing = this.activeRuns.get(deviceId);
    if (!existing) return;
    existing.retired = true;
    existing.terminalSent = true;
    this.sentinelBuffer.delete(deviceId);
    this.sentinelMode.delete(deviceId);
    for (const [rid, turn] of this.runIdToTurn) {
      if (turn === existing) this.runIdToTurn.delete(rid);
    }
    for (const [requestId, pending] of this.voiceActionRequests) {
      if (pending.deviceId === deviceId) {
        clearTimeout(pending.timer);
        this.voiceActionRequests.delete(requestId);
        pending.reject(new Error("Vauxr voice turn retired"));
      }
    }
  }

  /** Reconcile saved authority with the socket credential. Generation guards prevent
   * an awaited bearer lookup from restarting a bridge stopped in the meantime. */
  async refresh(): Promise<void> {
    const generation = this.generation;
    let next: string;
    try { next = await this.auth!.bearer(); }
    catch { this.stop(); return; }
    if (generation !== this.generation) return;
    if (this.started && next !== this.#socketCredential) this.stop();
    this.start();
    if (this.authenticated) this.auth?.connected();
  }

  private async connect(): Promise<void> {
    const generation = this.generation;
    let token: string;
    try { token = await this.auth!.bearer(); }
    catch { this.stop(); return; }
    if (!this.started || generation !== this.generation) return;
    this.#socketCredential = token;
    const ws = new WebSocket(this.wsUrl, { rejectUnauthorized: true, followRedirects: false, maxPayload: 1_048_576 });
    this.ws = ws;

    ws.on("open", () => {
      this.api.logger.debug?.("[vauxr-bridge] Connected to vauxr");
      this.reconnectMs = INITIAL_RECONNECT_MS;

      if (this.ws !== ws || !this.started) return;
      ws.send(JSON.stringify({ type: "agent.auth", token }));
    });

    ws.on("message", (data) => {
      if (this.ws !== ws || !this.started) return;
      try {
        const frame = JSON.parse(String(data)) as VauxrInboundFrame;
        this.handleFrame(frame);
      } catch (err) {
        this.api.logger.warn("[vauxr-bridge] Invalid inbound frame");
      }
    });

    ws.on("close", () => {
      this.api.logger.debug?.("[vauxr-bridge] Disconnected from vauxr");
      // Identity check: a stop() during the close-event async delay can be
      // followed by another start() that opens a fresh ws. If we cleared
      // `this.ws` blindly here we'd wipe the new socket's reference and
      // also fire a duplicate reconnect. Only act if we're still the
      // bridge's current ws.
      if (this.ws !== ws) return;
      this.ws = null;
      this.retireTurns();
      this.auth?.disconnected();
      if (this.started) this.scheduleReconnect();
    });

    ws.on("error", (err) => {
      this.api.logger.warn("[vauxr-bridge] WebSocket connection failed");
      // 'close' event will fire after this — reconnect handled there
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.api.logger.debug?.(
      `[vauxr-bridge] Reconnecting in ${this.reconnectMs}ms`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, this.reconnectMs);
    this.reconnectMs = Math.min(this.reconnectMs * 2, MAX_RECONNECT_MS);
  }

  private handleFrame(frame: VauxrInboundFrame): void {
    if (!frame || typeof frame !== "object") return;
    if (!this.authenticated && !["agent.ready", "error"].includes(frame.type)) return;
    switch (frame.type) {
      case "agent.realtime.request":
        void this.handleRealtime(frame);
        break;
      case "agent.transcript":
        if (frame.deviceId && frame.text) {
          const humanContext = parseTurnHumanContext(frame.human, frame.active_humans);
          if (this.activeRuns.has(frame.deviceId)) {
            this.api.logger.info(
              "[vauxr-bridge] Retiring active voice turn and queuing replacement transcript until session lane settles",
            );
            this.retireDeviceTurn(frame.deviceId);
            this.pendingTranscripts.set(frame.deviceId, {
              deviceId: frame.deviceId,
              text: frame.text,
              deviceDisplayName: frame.deviceDisplayName,
              humanContext,
            });
            break;
          }
          // Never let a dispatch failure escape the ws message handler: an
          // unhandled rejection here takes down the whole gateway process.
          void this.dispatchTranscript(frame.deviceId, frame.text, frame.deviceDisplayName, undefined, humanContext).catch(
            () => {
              this.api.logger.warn(
                "[vauxr-bridge] Transcript dispatch failed",
              );
            },
          );
        }
        break;
      case "agent.device_state":
        // Device metadata is untrusted; do not mirror payloads into logs.
        break;
      case "agent.followup.result": {
        if (typeof frame.idempotencyKey !== "string") break;
        const pending = this.followupResults.get(frame.idempotencyKey);
        if (!pending || pending.deviceId !== frame.deviceId) break;
        if (frame.status === "played" || frame.status === "held" || frame.status === "duplicate") {
          // "held" acknowledges custody, not speech. No later result can
          // authorize another send, even if the server cancels the hold.
          pending.settle(true);
        } else if (["offline", "rejected", "cancelled", "expired"].some(status => frame.status === status)) {
          pending.settle(false);
        }
        break;
      }
      case "agent.ready":
        if (frame.agentId !== this.auth?.subject()) { this.stop(); return; }
        this.auth?.connected();
        if (this.auth?.status().state !== 'connected') { this.stop(); return; }
        this.authenticated = true;
        this.api.logger.debug?.("[vauxr-bridge] Agent authenticated");
        break;
      case "agent.ui.result": {
        const pending = this.voiceActionRequests.get(frame.requestId ?? "");
        if (!pending || frame.deviceId !== pending.deviceId) break;
        this.voiceActionRequests.delete(frame.requestId!); clearTimeout(pending.timer);
        if (frame.error) pending.reject(new Error("Vauxr voice action unavailable"));
        else pending.resolve(frame.result);
        break;
      }
      case "error":
        this.api.logger.warn("[vauxr-bridge] Server rejected Agent operation");
        if (frame.code === "UNAUTHORIZED") {
          this.stop();
          // The old socket may be retired by a just-committed rotation ACK.
          // Reconcile with the saved bearer before deciding this is revocation.
          void this.auth?.tick().catch(() => undefined);
        } else if (frame.code === "FORBIDDEN") this.stop();
        break;
      default:
        this.api.logger.warn(
          "[vauxr-bridge] Unknown frame type",
        );
    }
  }

  // Memoize the promise before replying: retries with the same compound key
  // reuse both successes and failures. Consult does not become the device tail,
  // allowing record operations to continue while backend tools are still running.
  private async handleRealtime(frame: VauxrInboundFrame): Promise<void> {
    const { requestId, deviceId, session, operation, payload = {} } = frame;
    if (!requestId || !deviceId || !session || !/^[a-zA-Z0-9_-]{1,100}$/.test(session)) return;
    const key = `${deviceId}:${session}:${requestId}`;
    const socket = this.ws;
    try {
      let work = this.realtimeRequests.get(key);
      if (!work) {
        if (this.realtimeRequests.size >= 4096) throw new Error("Realtime request capacity reached; reconnect integration");
        const previous = this.realtimeTails.get(deviceId) ?? Promise.resolve();
        work = previous.catch(() => undefined).then(async () => {
          this.conversations ??= new RealtimeConversations(this.api.config, resolveTargetAgentId(this.api.config),
            message => this.api.logger.warn(message));
          const humanContext = parseTurnHumanContext(frame.human, frame.active_humans);
          if (operation === "bootstrap") {
            return this.conversations.bootstrap(
              deviceId,
              session,
              frame.deviceDisplayName,
              formatHumanPromptContext(humanContext),
            );
          }
          if (operation === "release") return this.conversations.release(deviceId, session);
          this.conversations.scope(deviceId, session);
          if (operation === "record") return this.conversations.record(deviceId, session, payload.fragments as never, frame.deviceDisplayName);
          if (operation === "consult") {
            if (typeof payload.request !== "string" || payload.request.length > 32000) throw new Error("Invalid consultation");
            if (!payload.request.trim()) return { text: "" };
            if (this.activeRuns.has(deviceId)) throw new Error("A backend turn is already running");
            let text = "";
            // The server excludes this utterance from record; normal dispatch
            // persists it as the user turn and runs the backend with its usual tools.
            const yielded = await this.dispatchTranscript(deviceId, payload.request,
              frame.deviceDisplayName, delta => { text += delta; }, humanContext);
            return { text, ...(yielded ? { yielded } : {}) };
          }
          throw new Error("Unsupported realtime operation");
        });
        this.realtimeRequests.set(key, work);
        if (operation !== "consult") this.realtimeTails.set(deviceId, work);
      }
      const result = await work;
      if (this.ws === socket && this.authenticated) this.send({ type: "agent.realtime.result", requestId, deviceId, result });
    } catch {
      if (this.ws === socket && this.authenticated) this.send({ type: "agent.realtime.result", requestId, deviceId,
        error: "Backend realtime operation failed; an action may still be running. Check the backend before retrying." });
    }
  }

  private async dispatchTranscript(
    deviceId: string,
    text: string,
    deviceDisplayName?: unknown,
    collect?: (text: string) => void,
    humanContext?: TurnHumanContext,
  ): Promise<true | undefined> {
    const cfg = (this.api as { config?: OpenClawConfig }).config as OpenClawConfig;
    // Construct the sessionKey in the same form the old subagent.run path
    // ended up producing after openclaw's internal normalization
    // (`agent:<agentId>:vauxr:<deviceId>`). channel.turn.run does NOT apply
    // that same normalization to routeSessionKey — it stores under whatever
    // string we pass — so we have to build the full form ourselves to
    // preserve session continuity with prior turns / restarts.
    const agentId = resolveTargetAgentId(cfg);
    const identity = voiceContext(agentId, deviceId, deviceDisplayName);
    const sessionKey = identity.SessionKey!;
    // Protocol-level runId sent to vauxr-ws in response frames so it can
    // correlate delta/end/error chunks back to this transcript.
    const protocolRunId = crypto.randomUUID();
    const turnId = `vauxr-${protocolRunId}`;
    this.api.logger.info(
      "[vauxr-bridge] Dispatching voice turn",
    );

    // Register before dispatch so onAgentEvent can correlate any event the
    // agent runtime emits for this turn back to the originating device.
    const activeTurn: ActiveVauxrTurn = { deviceId, sessionKey, humanContext, protocolRunId, collect, outboundSequence: 0 };
    this.activeRuns.set(deviceId, activeTurn);

    // Minimal inbound context. Voice channels don't carry replies, media,
    // mentions, forwards, etc. — most MsgContext fields stay undefined.
    const ctxPayload = {
      // The host uses the inbound ID for steering identity and queue dedupe.
      MessageSid: turnId,
      MessageSidFull: turnId,
      Body: text,
      BodyForAgent: text,
      ...identity,
    } satisfies MsgContext;

    let rejectedDeferral = false;
    // Voice owns a live response listener, not a durable reply destination.
    // OpenClaw reserves steering candidates through the same enqueue gate:
    // decline custody there so neither injection nor a later run can outlive us.
    const turnAdoptionLifecycle = {
      onAdopted: () => {},
      onDeferred: () => {
        rejectedDeferral = true;
        return false;
      },
    };

    try {
      // OpenClaw 2026.8 requires an explicit agent id when resolving session
      // store paths (SessionStoreAgentIdRequiredError otherwise). Older
      // gateways ignore the extra options argument. Kept inside the try so a
      // future API change degrades to an error frame instead of a crash.
      const storePath = this.api.runtime.channel.session.resolveStorePath(
        (cfg as { session?: { store?: string } }).session?.store,
        { agentId },
      );

      // OpenClaw 2026.5.28 renamed `runtime.channel.turn` to
      // `runtime.channel.inbound` (pure rename — same signature, same
      // ChannelInboundEventRunnerParams shape as the prior
      // RunChannelTurnParams). Earlier vauxr-openclaw releases that
      // referenced `.turn.run` will throw `Cannot read properties of
      // undefined (reading 'run')` on gateways 2026.5.28+.
      await this.api.runtime.channel.inbound.run({
        channel: "vauxr",
        raw: { deviceId, text },
        turnAdoptionLifecycle,
        adapter: {
          ingest: () => ({
            id: turnId,
            timestamp: Date.now(),
            rawText: text,
            raw: { deviceId, text },
          }),
          classify: () => ({ kind: "message", canStartAgentTurn: true }),
          resolveTurn: () => ({
            channel: "vauxr",
            routeSessionKey: sessionKey,
            storePath,
            // FinalizedMsgContext has ~80 optional fields; ours is a minimal
            // voice-channel subset. The kernel reads what it needs and ignores
            // the rest, so an unsafe cast is acceptable here.
            ctxPayload: ctxPayload as never,
            recordInboundSession:
              this.api.runtime.channel.session.recordInboundSession,
            runDispatch: async () => {
              // Ordinary assistant output flows through the onAgentEvent delta
              // tap for lowest TTS latency. Runtimes that deliver final or block
              // replies without streaming assistant deltas fall back to `deliver`.
              // Explicit message-tool text uses the channel outbound adapter,
              // bound below to this exact turn.
              const reply = this.api.runtime.channel.reply;
              const { dispatcher, replyOptions, markRunComplete, markDispatchIdle } =
                reply.createReplyDispatcherWithTyping({
                  deliver: async (payload, info) => {
                    this.handleDeliveredReply(activeTurn, payload, info);
                  },
                });
              return await outboundTurnContext.run(
                { bridge: this, turn: activeTurn },
                () => reply.withReplyDispatcher({
                  dispatcher,
                  // waitForIdle alone cannot run host-registered settlement
                  // tasks that release follow-up admission and reset barriers.
                  onSettled: () => {
                    try { markRunComplete(); } finally { markDispatchIdle(); }
                  },
                  run: () => reply.dispatchReplyFromConfig({
                    ctx: ctxPayload as never,
                    cfg,
                    dispatcher,
                    replyOptions: {
                      ...replyOptions,
                      turnAdoptionLifecycle,
                      // This turn streams replies to its originating device.
                      sourceReplyDeliveryMode: "automatic",
                      onAgentRunStart: (runId) => {
                        if (this.ownsTurn(activeTurn) && !activeTurn.retired) {
                          this.runIdToTurn.set(runId, activeTurn);
                          if (collect && activeTurn.consultRunId !== runId) {
                            activeTurn.consultRunId = runId;
                            activeTurn.yielded = undefined;
                          }
                        }
                      },
                    },
                  }),
                }),
              );
            },
            // The prepared inbound turn and its dispatcher share custody policy.
            runDispatchLifecycle: {
              turnAdoptionLifecycle,
              onDispatchSkipped: () => {
                if (collect) { activeTurn.error = true; return; }
                if (!this.ownsTurn(activeTurn)) return;
                this.api.logger.warn(
                  "[vauxr-bridge] Dispatch skipped",
                );
                this.finishVoiceTurn(activeTurn, "Dispatch skipped");
              },
            },
          }),
        },
      });
      if (rejectedDeferral && this.ownsTurn(activeTurn)) {
        if (collect) throw new Error("Backend session is busy");
        this.finishVoiceTurn(activeTurn, "Voice session is busy");
      }
      if (collect && activeTurn.error) throw new Error("Backend consultation failed");
      if (collect && this.ownsTurn(activeTurn)) return activeTurn.yielded;
      // A parked inbound can settle without dispatch or lifecycle callbacks.
      // End the device's turn without reporting an error that did not occur.
      this.finishVoiceTurn(activeTurn);
    } catch (err) {
      this.api.logger.warn(
        "[vauxr-bridge] Transcript dispatch failed",
      );
      if (collect) throw err;
      this.finishVoiceTurn(activeTurn, "Transcript dispatch failed");
    } finally {
      // Inbound dispatch has finished and deferred custody was disallowed.
      // Only the turn still occupying activeRuns for this device may clear
      // correlation state and hand off the freed session lane to a queued
      // replacement transcript.
      if (this.activeRuns.get(deviceId) === activeTurn) {
        this.activeRuns.delete(deviceId);
        this.sentinelBuffer.delete(deviceId);
        this.sentinelMode.delete(deviceId);
        for (const [rid, turn] of this.runIdToTurn) {
          if (turn === activeTurn) this.runIdToTurn.delete(rid);
        }
        const pending = this.pendingTranscripts.get(deviceId);
        if (pending) {
          this.pendingTranscripts.delete(deviceId);
          if (this.authenticated && this.ws?.readyState === WebSocket.OPEN) {
            void this.dispatchTranscript(pending.deviceId, pending.text, pending.deviceDisplayName, undefined, pending.humanContext).catch(
              () => {
                this.api.logger.warn(
                  "[vauxr-bridge] Transcript dispatch failed",
                );
              },
            );
          }
        }
      }
    }
  }

  private subscribeAgentEvents(): void {
    this.unsubscribeEvents = this.api.runtime.events.onAgentEvent((event) => {
      // Only the dispatch that owns this SDK run can register it. Late
      // starts/events from a retired turn cannot latch onto its replacement.
      const active = this.runIdToTurn.get(event.runId);
      if (!active || active.retired || !this.ownsTurn(active)) return;
      if (active.collect) {
        if (event.stream === "assistant" && typeof event.data["delta"] === "string" && event.data["delta"].length > 0) {
          active.streamedAssistantText = true;
          active.collect(event.data["delta"]);
        }
        if (event.runId === active.consultRunId && event.stream === "lifecycle" &&
            event.data["phase"] === "end" && event.data["yielded"] === true) {
          active.yielded = true;
        }
        if (event.stream === "error") active.error = true;
        return;
      }
      const { deviceId, protocolRunId: runId } = active;

      // OpenClaw publishes native commentary/progress as completed preamble
      // items, not as assistant deltas or message-tool outbound text. Forward
      // the completed item once so partial update snapshots are not repeated
      // verbatim by TTS when the matching `end` event arrives.
      if (event.stream === "item"
          && event.data["kind"] === "preamble"
          && event.data["phase"] === "end") {
        const text = event.data["progressText"];
        if (typeof text !== "string" || text.length === 0) return;
        const itemId = event.data["itemId"];
        if (typeof itemId === "string" && itemId.length > 0) {
          active.spokenPreambleItems ??= new Set<string>();
          if (active.spokenPreambleItems.has(itemId)) return;
          active.spokenPreambleItems.add(itemId);
        }
        this.send({ type: "agent.response.delta", deviceId, runId, text });
        return;
      }

      if (event.stream === "assistant") {
        // Only forward the incremental delta. data.text is the running
        // accumulated reply — forwarding it as a delta would re-send
        // the entire reply on top of the deltas we've already sent,
        // duplicating it in TTS. The OpenClaw runtime emits at least
        // one final assistant event per run with `{ text }` only (no
        // `delta`); those carry no new content and must be dropped.
        if (active.deliveredFinalText) return;
        const delta = event.data["delta"];
        if (typeof delta !== "string" || delta.length === 0) return;

        const mode = this.sentinelMode.get(deviceId);
        if (mode === "suppressed") return;
        if (mode === "passthrough") {
          active.streamedAssistantText = true;
          this.send({ type: "agent.response.delta", deviceId, runId, text: delta });
          return;
        }

        // Buffering: hold deltas while the accumulated text could
        // still complete the silent-reply sentinel.
        const buffered = (this.sentinelBuffer.get(deviceId) ?? "") + delta;
        const normalized = buffered.trim().toUpperCase();

        if (normalized === SILENT_REPLY_SENTINEL) {
          // Confirmed sentinel — suppress everything for this run.
          this.sentinelMode.set(deviceId, "suppressed");
          this.sentinelBuffer.delete(deviceId);
          return;
        }
        if (SILENT_REPLY_SENTINEL.startsWith(normalized)) {
          // Could still become the sentinel — keep holding.
          this.sentinelBuffer.set(deviceId, buffered);
          return;
        }
        // Diverged from sentinel — flush the held text and pass through
        // the rest of the run.
        this.sentinelMode.set(deviceId, "passthrough");
        this.sentinelBuffer.delete(deviceId);
        active.streamedAssistantText = true;
        this.send({ type: "agent.response.delta", deviceId, runId, text: buffered });
      }

      if (event.stream === "lifecycle" && event.data["phase"] === "end") {
        // Finish immediately once assistant text has already been streamed or
        // delivered. Otherwise defer agent.response.end to dispatch settlement
        // so deliver-only runtimes can still emit their final reply after
        // lifecycle end.
        if (active.streamedAssistantText || active.deliveredBlockText || active.deliveredFinalText) {
          this.finishVoiceTurn(active);
        }
      }

      if (event.stream === "error") {
        this.api.logger.warn(
          "[vauxr-bridge] Agent error",
        );
        this.finishVoiceTurn(active, "Agent error");
      }
    });
  }

  async contextAction(turn: ActiveVauxrTurn, action: Record<string, unknown>): Promise<unknown> {
    if (!this.authenticated || this.ws?.readyState !== WebSocket.OPEN) throw new Error("Vauxr disconnected");
    if (!this.ownsTurn(turn)) throw new Error("No active Vauxr voice turn");
    if (action.op !== "voice_end" && action.op !== "voice_follow_up") throw new Error("Invalid Vauxr voice action");
    const requestId = crypto.randomUUID();
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.voiceActionRequests.delete(requestId);
        reject(new Error("Vauxr action timed out; check state before retrying"));
      }, 15000);
      this.voiceActionRequests.set(requestId, { deviceId: turn.deviceId, resolve, reject, timer });
      // Older servers still route these voice actions through the UI-named frames.
      this.send({ type: "agent.ui.action", deviceId: turn.deviceId, requestId, action });
    });
  }

  async isConnectedDevice(deviceId: string): Promise<boolean> {
    const socket = this.ws;
    if (!isCanonicalDeviceId(deviceId) || !this.deviceRoster || !this.authenticated ||
        socket?.readyState !== WebSocket.OPEN) return false;
    try {
      const roster = await this.deviceRoster.listDevices();
      // An HTTP snapshot cannot authorize a replacement Agent socket. The
      // server still checks the device route when it receives a follow-up.
      return this.ws === socket && this.authenticated && socket.readyState === WebSocket.OPEN &&
        roster.some(device => device.id === deviceId && device.state !== "offline");
    } catch { return false; }
  }

  async openFollowup(ctx: FollowupPromptContext): Promise<string | undefined> {
    const { sessionKey, inputProvenance: source } = ctx;
    if (!sessionKey) return;
    const deviceId = deviceIdFromVoiceSession(resolveTargetAgentId(this.api.config), sessionKey);
    if (!deviceId) return;
    if (source?.kind !== "inter_session" || !source.sourceSessionKey || source.sourceSessionKey === sessionKey) {
      return;
    }
    if (ctx.channel === "vauxr" &&
        [ctx.chatId, ctx.channelId].some(target => target && target !== deviceId && target !== sessionKey)) {
      return;
    }
    if (this.activeRuns.has(deviceId) || !await this.isConnectedDevice(deviceId)) {
      return;
    }
    return deviceId;
  }

  async deliverFollowup(deviceId: string, text: string): Promise<string> {
    if (typeof deviceId !== "string" || !isCanonicalDeviceId(deviceId)) {
      throw new Error("Invalid or missing Vauxr target device ID");
    }
    const safeText = typeof text === "string" ? text.trim() : "";
    if (!safeText || safeText.length > MAX_FOLLOWUP_TEXT_LENGTH || /\bNO_REPLY\b/i.test(safeText)) {
      throw new Error("Invalid Vauxr outbound text");
    }
    const socket = this.ws;
    if (!this.authenticated || socket?.readyState !== WebSocket.OPEN) {
      throw new Error("Vauxr bridge is not connected");
    }
    if (this.activeRuns.has(deviceId)) {
      throw new Error("Vauxr voice turn is already active for this device");
    }
    if (this.followupResults.size >= 128) {
      throw new Error("Too many pending Vauxr announcements");
    }
    const idempotencyKey = crypto.randomUUID();
    const accepted = await new Promise<boolean>(resolve => {
      const settle = (ok: boolean) => {
        clearTimeout(timer);
        this.followupResults.delete(idempotencyKey);
        resolve(ok);
      };
      const timer = setTimeout(() => settle(false), FOLLOWUP_CONFIRMATION_MS);
      this.followupResults.set(idempotencyKey, { deviceId, settle });
      try {
        socket.send(JSON.stringify({
          type: "agent.followup", deviceId, idempotencyKey, text: safeText,
        } satisfies VauxrOutboundFrame), error => { if (error) settle(false); });
      } catch { settle(false); }
    });
    if (!accepted) throw new Error("Vauxr follow-up not confirmed; preserve the chat reply and do not retry");
    return idempotencyKey;
  }

  ownsTurn(turn: ActiveVauxrTurn): boolean {
    return !turn.retired && this.activeRuns.get(turn.deviceId) === turn;
  }

  /** Return parsed speaker identification metadata for an active voice turn in this session. */
  activeHumanContextForSession(sessionKey: string): TurnHumanContext | undefined {
    for (const turn of this.activeRuns.values()) {
      if (!turn.retired && turn.sessionKey === sessionKey) return turn.humanContext;
    }
    return undefined;
  }

  /** Outbound message-tool path: require the exact live turn and device. The return
   * value is a local sequence ID, not a server/device delivery receipt. Consult
   * collection cannot send a second independent spoken reply through this path. */
  deliverTurnText(turn: ActiveVauxrTurn, deviceId: string, text: string): string {
    if (!text || turn.collect || turn.deviceId !== deviceId
        || !this.ownsTurn(turn)
        || !this.authenticated || this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error("Vauxr voice turn is no longer available for outbound text");
    }
    const messageId = `${turn.protocolRunId}:${++turn.outboundSequence}`;
    this.send({
      type: "agent.response.delta",
      deviceId,
      runId: turn.protocolRunId,
      text,
    });
    return messageId;
  }

  private handleDeliveredReply(
    turn: ActiveVauxrTurn,
    payload: { text?: string } | undefined,
    info?: { kind?: string },
  ): void {
    if (!this.ownsTurn(turn) || turn.retired || turn.terminalSent) return;
    const kind = info?.kind;
    if (kind === "tool") return;
    if (turn.streamedAssistantText) return;
    if (kind === "block") {
      if (turn.deliveredFinalText) return;
    } else if (turn.deliveredBlockText || turn.deliveredFinalText) {
      return;
    }

    const text = payload?.text;
    if (typeof text !== "string" || text.trim().length === 0) return;
    if (text.trim().toUpperCase() === SILENT_REPLY_SENTINEL) {
      if (!turn.collect) {
        this.sentinelMode.set(turn.deviceId, "suppressed");
        this.sentinelBuffer.delete(turn.deviceId);
      }
      return;
    }
    if (!turn.collect && this.sentinelMode.get(turn.deviceId) === "suppressed") return;

    if (kind === "block") {
      turn.deliveredBlockText = true;
    } else {
      turn.deliveredFinalText = true;
    }

    if (turn.collect) {
      turn.collect(text);
      return;
    }

    this.sentinelMode.set(turn.deviceId, "passthrough");
    this.sentinelBuffer.delete(turn.deviceId);
    this.send({
      type: "agent.response.delta",
      deviceId: turn.deviceId,
      runId: turn.protocolRunId,
      text,
    });
  }

  private finishVoiceTurn(turn: ActiveVauxrTurn, errorMessage?: string): void {
    // Lifecycle, skip, and dispatch settlement can all close the same turn.
    if (turn.collect || turn.terminalSent || !this.ownsTurn(turn)) return;
    turn.terminalSent = true;
    const { deviceId, protocolRunId: runId } = turn;
    this.send(errorMessage === undefined
      ? { type: "agent.response.end", deviceId, runId }
      : { type: "agent.response.error", deviceId, runId, message: errorMessage });
  }

  // Drop output from retired protocol runs, even if an old SDK operation finishes
  // after reconnect. No offline queue or replay is provided by this transport.
  private send(frame: VauxrOutboundFrame): void {
    if ("runId" in frame) {
      const current = this.activeRuns.get(frame.deviceId);
      if (!current || current.retired || current.protocolRunId !== frame.runId) return;
    }
    if (this.authenticated && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
    }
  }
}

/**
 * Resolve the agent id that vauxr turns should route to.
 *
 * Preference order:
 *   1. channels.vauxr.targetAgent (explicit operator config)
 *   2. plugins.entries.vauxr.config.targetAgent (alternate config slot)
 *   3. agents.list[].default === true
 *   4. agents.list[0].id (first declared agent)
 *   5. "default" sentinel (last resort — produces an obviously-wrong key the
 *      operator can spot in logs)
 */
export function resolveTargetAgentId(cfg: OpenClawConfig): string {
  const raw = cfg as Record<string, unknown>;
  const fromChannels = (raw.channels as Record<string, unknown> | undefined)?.vauxr as
    | { targetAgent?: string }
    | undefined;
  if (fromChannels?.targetAgent) return fromChannels.targetAgent;
  const fromPlugins = (
    (raw.plugins as Record<string, unknown> | undefined)?.entries as
      | Record<string, unknown>
      | undefined
  )?.vauxr as { config?: { targetAgent?: string } } | undefined;
  if (fromPlugins?.config?.targetAgent) return fromPlugins.config.targetAgent;
  const agents = (raw.agents as { list?: Array<{ id?: string; default?: boolean }> } | undefined)
    ?.list;
  if (Array.isArray(agents)) {
    const defaultAgent = agents.find((a) => a.default && a.id);
    if (defaultAgent?.id) return defaultAgent.id;
    if (agents[0]?.id) return agents[0].id;
  }
  return "default";
}
