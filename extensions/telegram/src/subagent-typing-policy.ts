import { resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  finiteSecondsToTimerSafeMilliseconds,
  MAX_TIMER_TIMEOUT_MS,
} from "openclaw/plugin-sdk/number-runtime";

const DEFAULT_TYPING_INTERVAL_SECONDS = 6;
const MAX_TYPING_INTERVAL_MS = Math.floor(MAX_TIMER_TIMEOUT_MS / 2);

export type TelegramSubagentTypingPresentation = {
  enabled: boolean;
  intervalMs: number;
};

/**
 * Same conversion as core `resolveTypingIntervalMs`. Extensions cannot import
 * that core helper; keep the numeric contract aligned with recovery typing.
 */
export function resolveConfiguredTypingIntervalMs(seconds: number | undefined): number {
  if (Number.isFinite(seconds) && (seconds ?? 0) <= 0) {
    return 0;
  }
  const intervalMs =
    finiteSecondsToTimerSafeMilliseconds(seconds ?? DEFAULT_TYPING_INTERVAL_SECONDS) ??
    DEFAULT_TYPING_INTERVAL_SECONDS * 1000;
  return Math.min(intervalMs, MAX_TYPING_INTERVAL_MS);
}

/**
 * Requester typing policy, matching recovery typing: agent override, then defaults.
 * `requesterAgentId` is the core-recorded spawn fact; never re-derive it from session keys.
 */
export function resolveTelegramSubagentTypingPresentation(params: {
  config: OpenClawConfig;
  requesterAgentId?: string;
}): TelegramSubagentTypingPresentation {
  const typingMode =
    (params.requesterAgentId
      ? resolveAgentConfig(params.config, params.requesterAgentId)?.typingMode
      : undefined) ?? params.config.agents?.defaults?.typingMode;
  return {
    enabled: typingMode !== "never",
    intervalMs: resolveConfiguredTypingIntervalMs(
      params.config.agents?.defaults?.typingIntervalSeconds,
    ),
  };
}
