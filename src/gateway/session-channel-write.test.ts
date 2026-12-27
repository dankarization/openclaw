import { expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { authorizeOperatorScopesForMethod, requiresSessionParticipation } from "./method-scopes.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { createSessionParticipationAuthorization } from "./session-participation-authorization.js";
import {
  authorizeIncognitoSessionTarget,
  authorizeSessionAgentRun,
  authorizeSessionMutationTargetPolicy,
  hiddenSessionNotFound,
} from "./session-sharing-policy.js";
import { prepareProjectedSessionSharing } from "./session-sharing-read.js";
import { roleClient, rolePolicyConfig, sharingPolicyTarget } from "./session-sharing.test-utils.js";

const sessionKey = "agent:main:telegram:group:-100123450001:topic:7641";
const creatorId = "telegram-group-creator";

function groupTarget(access?: SessionEntry["access"]): ReturnType<typeof sharingPolicyTarget> {
  const target = sharingPolicyTarget({ type: "human", id: creatorId });
  target.canonicalKey = sessionKey;
  target.storeKey = sessionKey;
  target.storeKeys = [sessionKey];
  target.entry = {
    sessionId: "telegram-group-session",
    lifecycleRevision: "telegram-group-revision",
    updatedAt: 1,
    createdVia: "channel",
    ...(access ? { access } : {}),
    delivery: {
      kind: "external",
      route: {
        channel: "telegram",
        accountId: "default",
        target: { to: "telegram:-100123450001:topic:7641" },
        thread: { id: "7641" },
      },
      context: {},
      origin: {
        provider: "telegram",
        accountId: "default",
        chatType: "group",
        nativeChannelId: "-100123450001:topic:7641",
      },
    },
  };
  return target;
}

function authorize(params: {
  method: "chat.send" | "sessions.send";
  channelMember: boolean;
  kind?: "legacy-group" | "legacy-dm" | "account-dm";
  expectedRead?: boolean;
  maxInvitedAccess?: GatewayOperatorRoleDefinition["sessions"]["maxInvitedAccess"];
  scopes?: string[];
  access?: SessionEntry["access"];
  visibility?: SessionEntry["visibility"];
  incognito?: boolean;
  requireOwner?: boolean;
  role?: "none" | "write";
  creator?: boolean;
}) {
  const cfg = rolePolicyConfig();
  const role = params.role ?? "none";
  if (params.maxInvitedAccess) {
    cfg.gateway!.roles!.definitions![role]!.sessions.maxInvitedAccess = params.maxInvitedAccess;
  }
  const client = roleClient(
    role,
    `channel-writer-${params.method}-${params.channelMember}-${params.role ?? "none"}-${Boolean(params.creator)}`,
  );
  client.internal = { ...client.internal, authenticatedOperator: true };
  client.connect.scopes = params.scopes ?? ["operator.read", "operator.write"];
  const target = groupTarget(params.access);
  if (params.kind === "legacy-dm" || params.kind === "account-dm") {
    const peer = "123456";
    const accountSegment = params.kind === "account-dm" ? "default:" : "";
    const key = `agent:main:telegram:${accountSegment}direct:${peer}`;
    target.canonicalKey = key;
    target.storeKey = key;
    target.storeKeys = [key];
    target.entry.delivery = {
      kind: "external",
      route: { channel: "telegram", accountId: "default", target: { to: `telegram:${peer}` } },
      context: {},
      origin: { provider: "telegram", accountId: "default", chatType: "direct" },
    };
  }
  const key = target.canonicalKey;
  if (params.kind === "legacy-group" && target.entry.delivery?.kind === "external") {
    const targetId = "-100123450001:topic:7641";
    target.entry.delivery.origin = {
      provider: "telegram",
      chatType: "group",
      accountId: "default",
      from: `telegram:group:${targetId}`,
      to: `telegram:${targetId}`,
      threadId: "7641",
    };
  }
  if (params.creator) {
    target.entry.createdActor = {
      type: "human",
      source: "profile",
      id: client.authenticatedUserProfile!.profileId,
    };
  }
  target.entry.visibility = params.visibility ?? "shared";
  if (params.incognito) {
    target.entry.incognito = true;
  }
  const policy = prepareProjectedSessionSharing({
    cfg,
    client,
    isMember: () => false,
    channelRead: () => params.channelMember,
  });
  const denied =
    authorizeIncognitoSessionTarget({ client, sessionKey: key, target }) ??
    authorizeSessionAgentRun({ cfg, client, target }, { policy: policy.policy });
  if (denied) {
    return denied;
  }
  const canRead = policy.canReadDirectTarget(target);
  if (params.expectedRead !== undefined) {
    expect(canRead).toBe(params.expectedRead);
  }
  if (!canRead) {
    return hiddenSessionNotFound(key);
  }
  const requestParams = params.method === "chat.send" ? { sessionKey: key } : { key };
  const participation = createSessionParticipationAuthorization({
    client,
    method: params.method,
    requestParams,
    context: { getRuntimeConfig: () => cfg } as GatewayRequestContext,
  });
  const ownOnly = params.requireOwner
    ? authorizeSessionMutationTargetPolicy({
        cfg,
        client,
        target,
        method: params.method,
        requireOwner: true,
        policy,
      })
    : null;
  if (ownOnly) {
    return ownOnly;
  }
  const admitted = participation.authorize({
    targetRef: { sessionKey: key },
    target,
    policy,
    error: null,
  });
  if (admitted) {
    if (!admitted.error && params.method === "chat.send") {
      expect(participation.ceiling).toMatchObject({ kind: "send", sessionKey: key });
    }
    return admitted.error;
  }
  return authorizeSessionMutationTargetPolicy({
    cfg,
    client,
    target,
    method: params.method,
    requireOwner: params.requireOwner ?? false,
    policy,
  });
}

it.each(["chat.send", "sessions.send"] as const)(
  "%s preserves the bounded participation policy under sessions.others=none",
  (method) =>
    withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const result = authorize({ method, channelMember: true, visibility: "shared" });
      if (method === "chat.send") {
        expect(result).toBeNull();
      } else {
        expect(result).not.toBeNull();
      }
      expect(authorize({ method, channelMember: true, visibility: "read-only" })).not.toBeNull();
      expect(authorize({ method, channelMember: true, visibility: "suggest" })).not.toBeNull();
      for (const kind of ["legacy-group", "legacy-dm", "account-dm"] as const) {
        expect(authorize({ method, channelMember: true, kind, expectedRead: true })).not.toBeNull();
      }
      expect(authorize({ method, channelMember: false })).not.toBeNull();
      expect(
        authorize({
          method,
          channelMember: true,
          access: { mode: "creator" },
        }),
      ).not.toBeNull();
      expect(authorize({ method, channelMember: true, visibility: "draft" })).not.toBeNull();
      expect(authorize({ method, channelMember: true, incognito: true })).not.toBeNull();
      expect(authorize({ method, channelMember: true, requireOwner: true })).not.toBeNull();
      expect(authorize({ method, channelMember: true, scopes: ["operator.read"] })).not.toBeNull();
    }),
);

it.each(["read", "suggest", "send"] as const)(
  "caps verified native group participation at %s",
  (maxInvitedAccess) =>
    withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const result = authorize({
        method: "chat.send",
        channelMember: true,
        expectedRead: true,
        maxInvitedAccess,
      });
      expect(result === null).toBe(maxInvitedAccess === "send");
    }),
);

it("keeps sessions.send behind its own scope and target authorization", () =>
  withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    expect(
      requiresSessionParticipation("chat.send", ["operator.read", "operator.write"], {
        sessionKey,
      }),
    ).toBe(true);
    expect(
      requiresSessionParticipation("sessions.send", ["operator.read", "operator.write"], {
        key: sessionKey,
      }),
    ).toBe(false);
    expect(
      authorizeOperatorScopesForMethod("sessions.send", ["operator.read"], { key: sessionKey })
        .allowed,
    ).toBe(false);
    expect(
      authorizeOperatorScopesForMethod("sessions.send", ["operator.write"], { key: sessionKey })
        .allowed,
    ).toBe(true);
    expect(
      authorizeOperatorScopesForMethod("sessions.send", ["operator.sessions.write"], {
        key: sessionKey,
      }),
    ).toEqual({ allowed: true, sessionScope: "operator.sessions.write" });
    expect(authorize({ method: "sessions.send", channelMember: true })).not.toBeNull();
    expect(authorize({ method: "sessions.send", role: "write", channelMember: false })).toBeNull();
    expect(authorize({ method: "sessions.send", creator: true, channelMember: false })).toBeNull();
    expect(
      authorize({
        method: "sessions.send",
        creator: true,
        channelMember: false,
        scopes: ["operator.sessions.write"],
      }),
    ).toBeNull();
    expect(
      authorize({
        method: "sessions.send",
        role: "write",
        channelMember: false,
        access: { mode: "creator" },
      }),
    ).not.toBeNull();
  }));
