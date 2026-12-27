import { getRuntimeConfig } from "../../config/config.js";
import { resolveGatewayOperatorRoleActor } from "../../gateway/operator-role-policy.js";
import { captureOperatorToolGatewayContinuationContext } from "../../gateway/server-plugin-in-process-dispatch.js";
import { captureFollowupResultAccess } from "../../gateway/session-access-authority.js";
import { resolveAdmittedTelegramParentRoute } from "../../gateway/session-channel-group.js";
import { SessionFollowupAccessError } from "../../gateway/session-mutation-authorization-error.js";
import {
  wasSessionSendAdmitted,
  type SessionSharingTarget,
} from "../../gateway/session-sharing-policy.js";
import { prepareSessionMutationFacts } from "../../gateway/session-sharing-preparation.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { assertionSucceeds } from "../../shared/assertion.js";
import { prepareUserProfileRoleAuthority } from "../../state/user-channel-identity-operations.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-operator-authority.types.js";
import type { FollowupRequest } from "../subagents/completion/session-followup-completion.types.js";
import { captureRequesterFollowupAuthority } from "../subagents/requester-cron-authority.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";

type GatewayToolCallerIdentity = NonNullable<ReturnType<typeof getGatewayToolCallerIdentity>>;

class FollowupAccessChangedError extends Error {}

/** Bind continuation custody to the active turn and its exact conversation. */
function captureFollowupRequester(caller: GatewayToolCallerIdentity) {
  const authority = caller.operatorAuthority;
  const instance = caller.operationalRunInstance;
  if (!caller.receiptAuthority || !authority?.source || !instance) {
    return undefined;
  }
  const run = getAgentRunContext(instance.runId);
  if (
    !run ||
    run.agentId !== caller.agentId ||
    run.sessionKey !== caller.sessionKey ||
    !run.sessionId
  ) {
    return undefined;
  }
  const sessionId = run.sessionId;
  const accountId = normalizeAccountId(caller.turnSourceAccountId);
  const peer = caller.turnSourceTo?.replace(/^telegram:(?:group:)?/u, "");
  const thread = String(caller.turnSourceThreadId ?? "");
  const matches = (
    target: SessionSharingTarget,
    retained: AdmittedRunOperatorAuthority | undefined,
  ) =>
    retained?.profileId === authority.profileId &&
    retained.source === authority.source &&
    target.agentId === caller.agentId &&
    target.canonicalKey === caller.sessionKey &&
    target.entry.sessionId === sessionId;
  return {
    matches,
    admitsReply(target: SessionSharingTarget, retained: AdmittedRunOperatorAuthority | undefined) {
      if (!matches(target, retained)) {
        return false;
      }
      if (wasSessionSendAdmitted(authority, target)) {
        return true;
      }
      const { entry } = target;
      // Native Telegram starts have no socket send marker. Their original host-issued
      // authority still names this group, account, and topic.
      if (
        caller.turnSourceChannel !== "telegram" ||
        caller.turnSourceLocal ||
        !authority.channelRecoverySource
      ) {
        return false;
      }
      const group = resolveAdmittedTelegramParentRoute(target.canonicalKey, entry, sessionId);
      return Boolean(
        group &&
        group.accountId === accountId &&
        entry.delivery?.kind === "external" &&
        (peer === group.groupId || peer === group.conversationId) &&
        (thread === String(entry.delivery.route.thread?.id ?? "") ||
          (!thread && peer === group.conversationId)),
      );
    },
  };
}

/** Prepare current facts through their worker owner; no stored identity becomes authority. */
export async function prepareSessionsSendFollowup(params: {
  runId: string;
  requesterTurnRunId?: string;
  withRequesterAuthority?: <T>(run: () => T) => T;
  requesterAgentId: string;
  requesterSessionKey: string;
  targetAgentId: string;
  targetSessionKey: string;
  admittedChild?: { sessionId: string; lifecycleRevision: string | undefined };
}): Promise<FollowupRequest | undefined> {
  const caller = getGatewayToolCallerIdentity();
  if (!caller) {
    return undefined;
  }
  if (
    caller.agentId !== params.requesterAgentId ||
    caller.sessionKey !== params.requesterSessionKey
  ) {
    throw new Error("Followup result requester differs from its admitted tool caller.");
  }
  const requester = captureFollowupRequester(caller);
  const captured = await captureOperatorToolGatewayContinuationContext(undefined, {
    retainRequester: true,
  });
  if (!captured) {
    throw new Error("Followup completion requires in-process caller custody.");
  }
  const facts: Awaited<ReturnType<typeof prepareSessionMutationFacts>>[] = [];
  let resultAccess: ReturnType<typeof captureFollowupResultAccess> | undefined;
  let released = false;
  let observationReleased = false;
  let authorityReleased = true;
  let requesterAuthority: ReturnType<typeof captureRequesterFollowupAuthority>;
  const releaseResources = () => {
    if (released || !observationReleased || !authorityReleased) {
      return;
    }
    released = true;
    resultAccess?.release();
    for (const read of facts) {
      read.release();
    }
    captured.release();
  };
  const release = () => {
    if (observationReleased) {
      return;
    }
    observationReleased = true;
    requesterAuthority?.release();
    releaseResources();
  };
  try {
    const cfg = getRuntimeConfig();
    const client = captured.run(() => getPluginRuntimeGatewayRequestScope()?.client);
    const actor = resolveGatewayOperatorRoleActor(client ?? null);
    if (!client || !actor) {
      throw new Error("Followup has no retained original caller policy.");
    }
    const policyClient = {
      ...client,
      connect: { ...client.connect, scopes: [...(client.connect.scopes ?? [])] },
      internal: { ...client.internal, operatorRoleActor: { ...actor } },
    };
    const profile =
      actor.kind === "operator"
        ? await prepareUserProfileRoleAuthority(actor.profileId)
        : undefined;
    if (actor.kind === "operator" && (!profile || profile.profileId !== actor.profileId)) {
      throw new FollowupAccessChangedError("Followup requester profile is unavailable.");
    }
    for (const target of [
      {
        agentId: params.requesterAgentId,
        sessionKey: params.requesterSessionKey,
        followLifecycle: true,
      },
      { agentId: params.targetAgentId, sessionKey: params.targetSessionKey },
    ]) {
      facts.push(await prepareSessionMutationFacts({ cfg, ...target, sessionAccessOnly: true }));
      captured.assertCurrent();
    }
    let parentMatched = false;
    resultAccess = captureFollowupResultAccess({
      facts,
      client: policyClient,
      getConfig: getRuntimeConfig,
      getPolicy: () =>
        actor.kind === "system"
          ? undefined
          : client.internal?.operatorRunAuthority?.readCurrentRoleFacts?.().policy,
      aliases: new Set(profile?.aliases ?? []),
      sourceSignal: captured.signal,
      assertSourceCurrent: () => {
        captured.assertCurrent();
        if (profile && !profile.isCurrent()) {
          throw new FollowupAccessChangedError("Followup requester identity changed.");
        }
      },
      retainedReply: (index, target) => {
        const matchesRequester =
          index === 0 && requester?.matches(target, captured.operatorAuthority);
        if (index === 0) {
          parentMatched = Boolean(matchesRequester);
        }
        if (
          actor.kind === "operator" &&
          matchesRequester &&
          requester?.admitsReply(target, captured.operatorAuthority)
        ) {
          return "admitted-source";
        }
        const entry = target.entry;
        return actor.kind === "operator" &&
          index === 1 &&
          parentMatched &&
          params.admittedChild?.sessionId === entry.sessionId &&
          params.admittedChild.lifecycleRevision === entry.lifecycleRevision &&
          entry.spawnedBy === params.requesterSessionKey &&
          (entry.parentSessionKey ?? entry.spawnedBy) === params.requesterSessionKey
          ? "owned-child"
          : undefined;
      },
    });
    const access = resultAccess;
    const assertCurrent = () => {
      if (released) {
        // Cleanup must not mask an earlier policy denial or re-open released readers.
        const reason = access.signal.reason;
        if (reason instanceof SessionFollowupAccessError) {
          throw reason;
        }
        throw new Error("Followup completion custody was released.");
      }
      access.assertCurrent();
    };
    assertCurrent();
    const requesterSessionId = facts[0]!.readCurrent(getRuntimeConfig()).target.entry.sessionId;
    if (params.requesterTurnRunId && params.withRequesterAuthority) {
      const requesterTurnRunId = params.requesterTurnRunId;
      requesterAuthority = params.withRequesterAuthority(() =>
        captureRequesterFollowupAuthority({
          requesterTurnRunId,
          requesterAgentId: params.requesterAgentId,
          requesterSessionKey: params.requesterSessionKey,
          requesterSessionId,
          sourceSessionKey: params.targetSessionKey,
          release: () => {
            authorityReleased = true;
            releaseResources();
          },
          isCurrent: () => assertionSucceeds(assertCurrent),
        }),
      );
      authorityReleased = requesterAuthority === undefined;
    }
    return {
      runId: params.runId,
      requesterSessionKey: params.requesterSessionKey,
      requesterSessionId,
      requesterAuthority,
      requesterAgentId: params.requesterAgentId,
      targetSessionKey: params.targetSessionKey,
      targetAgentId: params.targetAgentId,
      custody: {
        signal: access.signal,
        assertCurrent,
        release,
        run<T>(work: () => T): T {
          assertCurrent();
          return captured.run(work);
        },
        runWithRequester<T>(work: () => Promise<T>): Promise<T> {
          assertCurrent();
          return captured.requesterOrigin
            ? captured.runWithRequester(work, params.requesterAgentId)
            : captured.run(work);
        },
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
