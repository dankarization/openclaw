import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { readLinkedChannelDisplays } from "../state/user-channel-identity-operations.js";
import type { UserChannelIdentityLink } from "../state/user-profiles.types.js";
import {
  readLinkedChannelSenderCandidate,
  type LinkedChannelSenderDisplay,
  type LinkedChannelSenderDisplayResolver,
} from "./chat-display-projection.linked-senders.js";
import { resolveCurrentUserProfileDisplay } from "./current-user-profile-display.js";

export type { LinkedChannelSenderDisplayResolver } from "./chat-display-projection.linked-senders.js";
export type LinkedChannelSenderDisplayPreparation = (
  messages: readonly unknown[],
) => Promise<LinkedChannelSenderDisplayResolver>;

type DisplayReadOptions = {
  source?: Parameters<typeof readLinkedChannelDisplays>[1];
  readDisplays?: typeof readLinkedChannelDisplays;
};

export type LinkedChannelDisplayFacts = Map<string, LinkedChannelSenderDisplay>;

/** Page-local display facts. Never infer authorship from a channel label or an earlier projection. */
export async function readLinkedChannelDisplayFacts(
  messages: readonly unknown[],
  options: DisplayReadOptions = {},
): Promise<LinkedChannelDisplayFacts> {
  const unique = new Map<string, UserChannelIdentityLink>();
  for (const message of messages) {
    const candidate = readLinkedChannelSenderCandidate(message);
    if (candidate) {
      unique.set(JSON.stringify(candidate), candidate);
    }
  }
  const displays: LinkedChannelDisplayFacts = new Map();
  if (!unique.size) {
    return displays;
  }
  const read =
    options.readDisplays ??
    (await import("../state/user-channel-identity-operations.js")).readLinkedChannelDisplays;
  const candidates = [...unique.values()];
  const verified = await read(candidates, options.source);
  for (const [index, profile] of verified ?? []) {
    const candidate = candidates[index];
    if (!candidate || profile.id === GATEWAY_OWNER_PROFILE_ID) {
      continue;
    }
    const display = resolveCurrentUserProfileDisplay(candidate.profileId, () => profile);
    if (display.kind === "resolved") {
      displays.set(JSON.stringify(candidate), display);
    }
  }
  return displays;
}

export function createLinkedChannelDisplayResolver(
  displays: ReadonlyMap<string, LinkedChannelSenderDisplay>,
): LinkedChannelSenderDisplayResolver {
  return (message) => {
    const candidate = readLinkedChannelSenderCandidate(message);
    return candidate ? displays.get(JSON.stringify(candidate)) : undefined;
  };
}

export async function prepareLinkedChannelSenderDisplay(
  messages: readonly unknown[],
  options: DisplayReadOptions = {},
): Promise<LinkedChannelSenderDisplayResolver> {
  return createLinkedChannelDisplayResolver(await readLinkedChannelDisplayFacts(messages, options));
}
