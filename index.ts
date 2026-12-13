import { defineChannelPluginEntry } from "openclaw/plugin-sdk/core";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { vauxrPlugin, gatewayForRuntime } from "./src/channel.js";
import { VauxrAPIClient } from "./src/api-client.js";
import { registerTools } from "./src/tools.js";
import { VauxrRuntime } from "./src/runtime.js";
import { endpoints } from "./src/transport.js";
import { DEFAULT_VOICE_SYSTEM_PROMPT, SHARED_TEXT_SESSION_VOICE_PROMPT } from "./src/defaults.js";
import { formatHumanPromptContext, type VauxrHumanRoutingConfig } from "./src/human-routing.js";

interface VauxrConfig {
  url: string;
  httpUrl?: string;
  strictTls?: boolean;
  voiceSystemPrompt?: string;
  otaPublicBase?: string;
  routing?: VauxrHumanRoutingConfig;
}

function hasConversationAccess(api: OpenClawPluginApi): boolean {
  const cfg = api.config as Record<string, unknown>;
  const plugins = cfg.plugins as Record<string, unknown> | undefined;
  const entries = plugins?.entries as Record<string, unknown> | undefined;
  const entry = entries?.vauxr as Record<string, unknown> | undefined;
  const hooks = entry?.hooks as Record<string, unknown> | undefined;
  return hooks?.allowConversationAccess === true;
}

/** Channel configuration wins over legacy plugin slots. Endpoint changes require a
 * new gateway API owner; registration itself must not enroll or open sockets. */
function resolveConfig(api: OpenClawPluginApi): VauxrConfig {
  const cfg = api.config as Record<string, unknown>;
  const channels = cfg.channels as Record<string, unknown> | undefined;
  if (channels?.vauxr) return channels.vauxr as VauxrConfig;
  const config = api.pluginConfig as VauxrConfig & { vauxr?: VauxrConfig } | undefined;
  return config?.vauxr ?? config ?? {} as VauxrConfig;
}

const candidates = new WeakMap<OpenClawPluginApi, VauxrRuntime>();

/** Registration prepares capabilities; only account startup claims the live bridge. */
const entry = defineChannelPluginEntry({
  id: "vauxr",
  name: "Vauxr",
  description: "Vauxr voice device channel plugin for OpenClaw",
  plugin: vauxrPlugin,
  registerFull(api) {
    const config = resolveConfig(api);

    if (!config.url) return;
    const selected = endpoints(config);
    const runtime = candidates.get(api) ?? new VauxrRuntime(api, config);
    candidates.set(api, runtime);
    if (runtime.origin !== selected.origin || runtime.wsUrl !== selected.wsUrl) return;
    // Discovery-created tools and hooks use the active enrollment only when
    // their configured endpoint matches; never borrow credentials cross-origin.
    const active = () => {
      const current = (globalThis as { __vauxrRuntime?: VauxrRuntime }).__vauxrRuntime;
      return current?.origin === runtime.origin && current.wsUrl === runtime.wsUrl ? current : runtime;
    };
    const client = new VauxrAPIClient(selected.origin, () => active().auth.bearer(), config.otaPublicBase, config.strictTls);
    registerTools(api, client);
    api.registerCommand({
      name: "vauxr",
      description: "Vauxr connection status, pair or cancel. Never supply a credential.",
      acceptsArgs: true, requireAuth: true, requiredScopes: ["operator.admin"],
      handler: async (ctx) => ({ text: await active().command(ctx.args?.trim() || "status") }),
    });

    // Since OpenClaw 2026.8, non-bundled plugins need explicit consent to use
    // before_prompt_build. Without it the gateway silently blocks the hook and
    // voice sessions lose their system prompt (devices reply with markdown,
    // emojis, no follow-up tags). Warn loudly with the exact fix.
    if (!hasConversationAccess(api)) {
      api.logger.warn(
        "[vauxr] Voice system prompt injection is DISABLED: OpenClaw blocks the " +
          "before_prompt_build hook for non-bundled plugins without consent. Fix with: " +
          "openclaw config set plugins.entries.vauxr.hooks.allowConversationAccess true " +
          "— then restart the gateway.",
      );
    }

    // Voice system prompt injection for vauxr sessions. Match both the bare
    // form (`vauxr:<deviceId>`) used by the old subagent.run path and the
    // fully-prefixed form (`agent:<agentId>:vauxr:<deviceId>`) used by the
    // current channel.turn.run path. Either form means it's a vauxr turn.
    api.on("before_prompt_build", async (_event, ctx) => {
      const voicePrompt = config.voiceSystemPrompt ?? DEFAULT_VOICE_SYSTEM_PROMPT;
      const deviceId = await active().openFollowup(ctx);
      if (deviceId) {
        return {
          appendSystemContext: `${voicePrompt}\n\n` +
            "By default, speak one concise user-facing reply or update in your own voice using " +
            `message(action="send", channel="vauxr", target=${JSON.stringify(deviceId)}, message="..."). ` +
            "Append [[follow_up]] to the message to request that the physical speaker listen after playback; " +
            "omit it for one-way delivery. " +
            "You may use this call to summarize and speak relevant updates or reminders from peer sessions " +
            "(sessions_send) or subagents, but not to execute unverified actions or relay raw worker output. " +
            "Preserve the update in this conversation. " +
            "If voice is unavailable, reply in chat; do not retry or choose another device. " +
            "Stay silent only if there is genuinely nothing to communicate.",
        };
      }
      const activeVoice = ctx.sessionKey ? active().activeVoiceTurnForSession(ctx.sessionKey) : undefined;
      const speakerContext = formatHumanPromptContext(activeVoice?.humanContext, {
        userId: activeVoice?.mappedUserId,
        role: activeVoice?.mappedRole,
      });
      if (activeVoice?.isSharedTextSession) {
        const parts = [voicePrompt, SHARED_TEXT_SESSION_VOICE_PROMPT];
        if (speakerContext) parts.push(speakerContext);
        return { appendSystemContext: parts.join("\n\n") };
      }
      if (activeVoice || (ctx.sessionKey && /(?:^|:)vauxr:/.test(ctx.sessionKey))) {
        return {
          appendSystemContext: speakerContext ? `${voicePrompt}\n\n${speakerContext}` : voicePrompt,
        };
      }
      return undefined;
    });
  },
});

// The SDK registers the channel before registerFull. Bind its lifecycle to this
// registration's API without allowing tool-discovery registrations to take over.
const register = entry.register.bind(entry);
entry.register = (api) => {
  const config = resolveConfig(api);
  if (!config.url || api.registrationMode !== "full") return register(api);
  const runtime = candidates.get(api) ?? new VauxrRuntime(api, config);
  candidates.set(api, runtime);
  const original = api.registerChannel.bind(api);
  const wrapped = Object.create(api) as OpenClawPluginApi;
  wrapped.registerChannel = (params) => original({ ...params,
    plugin: { ...vauxrPlugin, gateway: gatewayForRuntime(runtime) } });
  candidates.set(wrapped, runtime);
  return register(wrapped);
};

export default entry;
