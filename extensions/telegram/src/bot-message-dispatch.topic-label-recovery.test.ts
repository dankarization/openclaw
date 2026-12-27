import { createHash } from "node:crypto";
import {
  AsyncWorkScope,
  createDeferred,
  getAsyncWorkSignal,
} from "openclaw/plugin-sdk/concurrency-runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import * as skillRuntime from "openclaw/plugin-sdk/skill-commands-runtime";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  approveTopicInput,
  createBot,
  createContext,
  describeTelegramDispatch,
  dispatchAndDrainNaming,
  dispatchWithContext,
  dispatchReplyWithBufferedBlockDispatcher,
  generateTopicLabel,
  loadSessionStore,
  mockDefaultSessionEntry,
} from "./bot-message-dispatch.test-harness.js";
import { getTelegramRuntime } from "./runtime.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";
import {
  getTopicLabelMetadata,
  getTopicName,
  recordTopicCreation,
  resolveTelegramDirectTopicNameCacheScope,
  updateTopicName,
} from "./topic-name-cache.js";

const topicContext = (RawBody: string, ThreadLabel: string, accountId = "default", extra = {}) =>
  createContext({
    accountId,
    ctxPayload: { ...createContext().ctxPayload, RawBody, ThreadLabel, ...extra },
  });
const replyWith = (text: string) =>
  dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
    await dispatcherOptions.deliver({ text }, { kind: "final" });
    return { queuedFinal: true };
  });

// The approved-input harness reads a snapshot. The writer now commits a guarded SDK patch
// and re-reads the actual session before and after editing Telegram. Seed both views.
type TopicEntry = {
  sessionId: string;
  lifecycleRevision?: string;
  topicName?: string;
  displayName?: string;
  label?: string;
  systemSent?: boolean;
};
async function storeTopicEntry(entry: TopicEntry) {
  const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
    "openclaw/plugin-sdk/session-store-runtime",
  );
  const base = createContext();
  const stored = await sdk.prepareSessionEntryPatch({
    agentId: "default",
    storePath: base.turn.storePath,
    sessionKey: base.ctxPayload.SessionKey!,
    fallbackEntry: { ...entry, updatedAt: 1 },
    prepare: () => entry,
    authority: { kind: "host", assertCurrent() {} },
    requireWriteSuccess: true,
  });
  expect(stored).toMatchObject(entry);
  mockDefaultSessionEntry(entry);
}
async function readTopicEntry(sessionId = "s1") {
  const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
    "openclaw/plugin-sdk/session-store-runtime",
  );
  const base = createContext();
  const row = await sdk.getSessionEntryByIdAsync({
    agentId: "default",
    storePath: base.turn.storePath,
    sessionId,
  });
  expect(row?.sessionKey).toBe(base.ctxPayload.SessionKey);
  return row!.entry;
}
async function observeTopicEntry() {
  const current = await readTopicEntry();
  mockDefaultSessionEntry(current);
  return current;
}

async function seedLegacyUnnamedTopic(scope: string) {
  const namespace = `telegram.topic-name-cache.${createHash("sha256").update(scope).digest("hex").slice(0, 16)}`;
  const store = getTelegramRuntime().state.openKeyedStore<{ name: string; updatedAt: number }>({
    namespace,
    maxEntries: 2048,
  });
  await store.register("123:777", { name: "New Thread", updatedAt: 1 });
}

function captureTopicLabelJobs(scope: string) {
  const enqueue = vi.spyOn(KeyedAsyncQueue.prototype, "enqueue");
  const key = JSON.stringify([scope, 123, 777]);
  return async (index: number) => {
    const jobs = enqueue.mock.results.filter((_, i) => enqueue.mock.calls[i]?.[0] === key);
    expect(jobs).toHaveLength(index + 1);
    const job = jobs[index];
    expect(job?.type).toBe("return");
    await job?.value;
  };
}

describeTelegramDispatch("DM topic label recovery", () => {
  beforeEach(() => {
    mockDefaultSessionEntry();
    vi.spyOn(skillRuntime, "prepareSkillCommandsForWorkspace").mockResolvedValue([]);
  });
  afterEach(() => vi.restoreAllMocks());
  const http = useTelegramHttpFixture();
  it("names from the first real message after a command, outside the closed turn scope", async ({
    signal,
  }) => {
    dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
      return { queuedFinal: true };
    });
    generateTopicLabel.mockImplementation(async () => {
      await new Promise(setImmediate);
      getAsyncWorkSignal()?.throwIfAborted();
      return "Invoice review";
    });
    const named = createDeferred();
    const cache = await import("./topic-name-cache.js");
    const persistName = cache.updateTopicNameIfRevision;
    vi.spyOn(cache, "updateTopicNameIfRevision").mockImplementation(async (...args) => {
      const result = await persistName(...args);
      if (args[2].name === "Invoice review") {
        named.resolve();
      }
      return result;
    });
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    const command = topicContext("/model", "New Thread", "default", { CommandSource: "text" });
    await dispatchWithContext({ context: command, bot, streamMode: "off" });
    expect(generateTopicLabel).not.toHaveBeenCalled();
    const turn = new AsyncWorkScope();
    const real = topicContext("/tmp/report.csv summarize", "New Thread");
    await turn.track(() => dispatchWithContext({ context: real, bot, streamMode: "off" }));
    await turn.drain();
    await withinTest(named.promise, signal);
    expect(edit).toHaveBeenCalledWith(123, 777, { name: "Invoice review" });
  });
  it("uses unclassified slash-prefixed tasks for the opener and refinement", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    const identity = { sessionId: "s1", lifecycleRevision: "r1", displayName: "New Thread" };
    await storeTopicEntry({ ...identity, topicName: "New Thread" });
    replyWith("Done");
    generateTopicLabel
      .mockResolvedValueOnce("Invoice review")
      .mockResolvedValueOnce("Invoice details");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    const send = async (text: string, id: number, commandSource?: "text" | "native") => {
      const name = id === 1 ? "New Thread" : "Invoice review";
      const context = topicContext(text, name, "default", {
        MessageSid: String(id),
        ...(commandSource ? { CommandSource: commandSource } : {}),
      });
      await dispatchWithContext({ context, bot, streamMode: "off" });
      await waitForJob(id - 1);
      await observeTopicEntry();
    };

    await send("/report.csv summarize", 1);
    expect(generateTopicLabel).toHaveBeenCalledWith(
      expect.objectContaining({ userMessage: "/report.csv summarize" }),
    );
    expect((await getTopicLabelMetadata(123, 777, scope))?.labelState?.remainingMessages).toBe(6);
    await send("/report.csv reconcile", 2);
    expect((await getTopicLabelMetadata(123, 777, scope))?.labelState).toMatchObject({
      remainingMessages: 5,
      inputMessages: expect.arrayContaining(["/report.csv reconcile"]),
    });
    expect(skillRuntime.prepareSkillCommandsForWorkspace).not.toHaveBeenCalled();
    await send("/model", 3, "text");
    expect((await getTopicLabelMetadata(123, 777, scope))?.labelState?.remainingMessages).toBe(5);
    for (let id = 4; id <= 8; id++) {
      await send(`Task ${id}`, id);
    }
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect(generateTopicLabel).toHaveBeenLastCalledWith(
      expect.objectContaining({ userMessage: expect.stringContaining("/report.csv reconcile") }),
    );
    expect(edit).toHaveBeenNthCalledWith(1, 123, 777, { name: "Invoice review" });
    expect(edit).toHaveBeenNthCalledWith(2, 123, 777, { name: "Invoice details" });
  });
  it("uses an approved captionless media seed for an implicit DM topic", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ ctx, dispatcherOptions, replyOptions }) => {
        const approved = [{ kind: "image" as const }, { kind: "image" as const }];
        expect(replyOptions?.formatApprovedChannelMedia).toBeDefined();
        replyOptions?.onApprovedChannelInput?.({
          sessionKey: ctx.SessionKey!,
          sessionId: "s1",
          lifecycleRevision: undefined,
          text: replyOptions!.formatApprovedChannelMedia!(approved),
        });
        await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
        return { queuedFinal: true };
      },
    );
    generateTopicLabel.mockResolvedValue("Photo review");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({ context: topicContext("", "New Thread"), bot, streamMode: "off" });
    await waitForJob(0);
    expect(generateTopicLabel).toHaveBeenCalledWith(
      expect.objectContaining({ userMessage: "<media:image> (2 images)" }),
    );
    expect(edit).toHaveBeenCalledWith(123, 777, { name: "Photo review" });
    expect(await getTopicName(123, 777, scope)).toBe("Photo review");
  });

  beforeEach(async () => {
    const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
      "openclaw/plugin-sdk/session-store-runtime",
    );
    const base = createContext();
    await sdk.prepareSessionEntryPatch({
      agentId: "default",
      storePath: base.turn.storePath,
      sessionKey: base.ctxPayload.SessionKey!,
      fallbackEntry: { sessionId: "s1", updatedAt: 1 },
      prepare: () => ({ sessionId: "s1" }),
      authority: { kind: "host", assertCurrent() {} },
      requireWriteSuccess: true,
    });
    mockDefaultSessionEntry({ sessionId: "s1", systemSent: false });
  });

  it.each(["thread title", "session title", "display title"] as const)(
    "preserves a conflicting %s before initial naming",
    async (field) => {
      const scope = resolveTelegramDirectTopicNameCacheScope(
        createContext().turn.storePath,
        "default",
      );
      await recordTopicCreation(123, 777, { name: "Check wiring", isNameImplicit: true }, scope);
      mockDefaultSessionEntry({
        sessionId: "s1",
        ...(field === "session title" ? { topicName: "New Thread" } : {}),
        ...(field === "display title" ? { displayName: "New Thread" } : {}),
      });
      replyWith("Done");
      generateTopicLabel.mockResolvedValue("Solar planning");
      const bot = createBot();
      await dispatchAndDrainNaming(
        {
          context: topicContext(
            "Add a battery",
            field === "thread title" ? "New Thread" : "Check wiring",
          ),
          bot,
          streamMode: "off",
        },
        { requireEnqueued: true },
      );
      expect(generateTopicLabel).not.toHaveBeenCalled();
      expect(bot.api.editForumTopic).not.toHaveBeenCalled();
      expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({
        name: "Check wiring",
        isNameImplicit: true,
      });
    },
  );

  it("keeps the explicit New Chat name through reassessment and the next task", async () => {
    const base = createContext();
    const scope = resolveTelegramDirectTopicNameCacheScope(base.turn.storePath, "default");
    await updateTopicName(123, 777, { name: "New Chat", isNameExplicit: true }, scope);
    const initial = await getTopicLabelMetadata(123, 777, scope);
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
      return { queuedFinal: true };
    });
    generateTopicLabel.mockResolvedValueOnce("New Chat").mockResolvedValue("Unwanted title");
    const send = (id: number) =>
      dispatchAndDrainNaming(
        {
          context: topicContext("Review invoice " + id, "New Chat", "default", {
            MessageSid: String(id),
          }),
          bot,
          streamMode: "off",
        },
        { requireEnqueued: true },
      );
    for (let id = 1; id <= 7; id++) {
      await send(id);
    }
    expect(generateTopicLabel).toHaveBeenCalledOnce();
    await expect(getTopicLabelMetadata(123, 777, scope)).resolves.toMatchObject({
      name: "New Chat",
      isNameExplicit: true,
      nameRevision: initial?.nameRevision,
      labelState: { remainingMessages: 0 },
    });
    await send(8);
    expect(generateTopicLabel).toHaveBeenCalledOnce();
    expect(edit).not.toHaveBeenCalled();
    expect(await getTopicName(123, 777, scope)).toBe("New Chat");
  });

  it.each(["Manual invoice title", "New Chat", "New Thread"])(
    "preserves an explicit topic edit made while naming is in flight (%s)",
    async (name) => {
      const cfg = {
        ...http.cfg,
        channels: {
          telegram: {
            ...http.cfg.channels.telegram,
            accounts: { alerts: { botToken: "654321:topic-recovery-fixture" } },
            actions: { editForumTopic: true },
          },
        },
      };
      const base = createContext();
      const scope = resolveTelegramDirectTopicNameCacheScope(base.turn.storePath, "alerts");
      await updateTopicName(123, 777, { name: "New Thread" }, scope);
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
        await dispatcherOptions.deliver({ text: "Invoice details" }, { kind: "final" });
        return { queuedFinal: true };
      });
      let finishLabel!: (name: string) => void;
      generateTopicLabel.mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishLabel = resolve;
          }),
      );
      await dispatchWithContext({
        context: createContext({
          accountId: "alerts",
          ctxPayload: {
            ...base.ctxPayload,
            RawBody: "Review an invoice",
            ThreadLabel: "New Thread",
            MessageSid: "1",
          },
        }),
        cfg,
        bot,
        streamMode: "off",
      });
      await vi.waitFor(() => expect(generateTopicLabel).toHaveBeenCalledOnce());
      const { handleTelegramAction } = await import("./action-runtime.js");
      await handleTelegramAction(
        {
          action: "topic-edit",
          chatId: "123",
          threadId: 777,
          name,
          accountId: "alerts",
        },
        cfg,
      );
      finishLabel("Outdated title");
      await vi.waitFor(() => expect(generateTopicLabel).toHaveResolved());
      // Allow the detached continuation to run its metadata check after inference settles.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(http.requests).toEqual([
        {
          method: "editForumTopic",
          fields: { chat_id: "123", message_thread_id: 777, name },
        },
      ]);
      expect(await getTopicName(123, 777, scope)).toBe(name);
      expect(edit).not.toHaveBeenCalled();
    },
  );

  it("keeps a topic edited during the reply after earlier labeling failed", async ({ signal }) => {
    const cfg = {
      ...http.cfg,
      channels: {
        telegram: {
          ...http.cfg.channels.telegram,
          accounts: { alerts: { botToken: "654321:topic-recovery-fixture" } },
          actions: { editForumTopic: true },
        },
      },
    };
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "alerts",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    const context = () => topicContext("Review an invoice", "New Thread", "alerts");
    dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: "Invoice details" }, { kind: "final" });
      return { queuedFinal: true };
    });
    generateTopicLabel.mockResolvedValueOnce(null).mockResolvedValue("Invoice review");
    await dispatchWithContext({ context: context(), cfg, bot, streamMode: "off" });
    await waitForJob(0);
    expect(generateTopicLabel).toHaveBeenCalledTimes(1);
    expect(await getTopicName(123, 777, scope)).toBe("New Thread");
    mockDefaultSessionEntry({ sessionId: "s1", systemSent: true });
    const started = createDeferred();
    const release = createDeferred<string>();
    const staleRead = createDeferred();
    const cache = await import("./topic-name-cache.js");
    const readMetadata = cache.getTopicLabelMetadata;
    let released = false;
    vi.spyOn(cache, "getTopicLabelMetadata").mockImplementation(async (...args) => {
      const result = await readMetadata(...args);
      if (released) {
        staleRead.resolve();
      }
      return result;
    });
    generateTopicLabel.mockImplementationOnce(async () => {
      started.resolve();
      return await release.promise;
    });
    dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(
      async ({ dispatcherOptions }) => {
        await withinTest(started.promise, signal);
        const { handleTelegramAction } = await import("./action-runtime.js");
        await handleTelegramAction(
          {
            action: "topic-edit",
            chatId: "123",
            threadId: 777,
            name: "Manual invoice title",
            accountId: "alerts",
          },
          cfg,
        );
        released = true;
        release.resolve("Outdated title");
        await dispatcherOptions.deliver({ text: "Renamed the topic" }, { kind: "final" });
        return { queuedFinal: true };
      },
    );
    try {
      await dispatchWithContext({ context: context(), cfg, bot, streamMode: "off" });
      await withinTest(staleRead.promise, signal);
    } finally {
      release.resolve("Outdated title");
    }
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect(http.requests).toEqual([
      {
        method: "editForumTopic",
        fields: { chat_id: "123", message_thread_id: 777, name: "Manual invoice title" },
      },
    ]);
    expect(await getTopicName(123, 777, scope)).toBe("Manual invoice title");
    expect(edit).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "recovers a persisted legacy unnamed topic without restoring the obsolete channel counter (stored topicName: %s)",
    async (hasTopicName) => {
      const scope = resolveTelegramDirectTopicNameCacheScope(
        createContext().turn.storePath,
        "default",
      );
      await seedLegacyUnnamedTopic(scope);
      const entry = {
        sessionId: "s1",
        systemSent: true,
        lifecycleRevision: "r1",
        displayName: "New Thread",
        ...(hasTopicName ? { topicName: "New Thread" } : {}),
      };
      await storeTopicEntry(entry);
      replyWith("Done");
      generateTopicLabel.mockResolvedValueOnce(null).mockResolvedValue("Invoice review");
      const waitForJob = captureTopicLabelJobs(scope);
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      await dispatchWithContext({
        context: topicContext("First retry", "New Thread"),
        bot,
        streamMode: "off",
      });
      await waitForJob(0);
      expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({
        legacyUnnamed: true,
        nameRevision: 0,
      });
      await recordTopicCreation(
        123,
        777,
        { name: "New Thread", isNameImplicit: true, creatorUserId: 7 },
        scope,
      );
      expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({
        legacyUnnamed: true,
        isNameImplicit: undefined,
      });
      const next = topicContext("Second retry", "New Thread");
      await dispatchWithContext({ context: next, bot, streamMode: "off" });
      await waitForJob(1);
      expect(generateTopicLabel).toHaveBeenCalledTimes(2);
      expect(edit).toHaveBeenCalledExactlyOnceWith(123, 777, { name: "Invoice review" });
      expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({
        name: "Invoice review",
        nameRevision: 1,
        isNameImplicit: false,
        labelState: { sessionId: "s1", lifecycleRevision: "r1" },
      });
      expect(await observeTopicEntry()).toMatchObject({
        sessionId: "s1",
        lifecycleRevision: "r1",
        topicName: "Invoice review",
        displayName: "Invoice review",
      });

      await dispatchWithContext({
        context: topicContext("Later task", "Invoice review"),
        bot,
        streamMode: "off",
      });
      await waitForJob(2);
      expect(generateTopicLabel).toHaveBeenCalledTimes(2);
      expect((await getTopicLabelMetadata(123, 777, scope))?.refinement).toBeUndefined();
    },
  );

  it("recovers a stored New Thread after its cache row is absent without the obsolete channel counter", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    expect(await getTopicLabelMetadata(123, 777, scope)).toBeUndefined();
    const entry = {
      sessionId: "s1",
      lifecycleRevision: "r1",
      systemSent: true,
      topicName: "New Thread",
      displayName: "New Thread",
    };
    await storeTopicEntry(entry);
    replyWith("Done");
    generateTopicLabel.mockResolvedValueOnce(null).mockResolvedValue("Invoice review");
    const waitForJob = captureTopicLabelJobs(scope);
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({
      context: topicContext("First task", "New Thread"),
      bot,
      streamMode: "off",
    });
    await waitForJob(0);
    expect(await getTopicLabelMetadata(123, 777, scope)).toBeUndefined();
    const next = topicContext("Second task", "New Thread");
    await dispatchWithContext({ context: next, bot, streamMode: "off" });
    await waitForJob(1);
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenCalledExactlyOnceWith(123, 777, { name: "Invoice review" });
    expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({
      name: "Invoice review",
      nameRevision: 1,
      isNameImplicit: false,
      labelState: { sessionId: "s1", lifecycleRevision: "r1" },
    });
    expect(await observeTopicEntry()).toMatchObject({
      sessionId: "s1",
      lifecycleRevision: "r1",
      topicName: "Invoice review",
      displayName: "Invoice review",
    });

    await dispatchWithContext({
      context: topicContext("Later task", "Invoice review"),
      bot,
      streamMode: "off",
    });
    await waitForJob(2);
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect((await getTopicLabelMetadata(123, 777, scope))?.refinement).toBeUndefined();
  });

  it.each(["New Thread", "Manual Telegram title"])(
    "preserves an observed %s while recovering an absent cache row",
    async (manualName) => {
      const scope = resolveTelegramDirectTopicNameCacheScope(
        createContext().turn.storePath,
        "default",
      );
      expect(await getTopicLabelMetadata(123, 777, scope)).toBeUndefined();
      mockDefaultSessionEntry({
        sessionId: "s1",
        systemSent: true,
        topicName: "New Thread",
        displayName: "New Thread",
      });
      replyWith("Done");
      generateTopicLabel.mockImplementation(async () => {
        await updateTopicName(123, 777, { name: manualName, isNameExplicit: true }, scope);
        return "Generated title";
      });
      const waitForJob = captureTopicLabelJobs(scope);
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      await dispatchWithContext({
        context: topicContext("Next task", "New Thread"),
        bot,
        streamMode: "off",
      });
      await waitForJob(0);
      expect(generateTopicLabel).toHaveBeenCalledOnce();
      expect(edit).not.toHaveBeenCalled();
      expect(await getTopicName(123, 777, scope)).toBe(manualName);
    },
  );

  it("does not retry a legacy placeholder after an observed explicit same-name edit", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await seedLegacyUnnamedTopic(scope);
    await updateTopicName(123, 777, { name: "New Thread", isNameExplicit: true }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    mockDefaultSessionEntry({
      sessionId: "s1",
      systemSent: true,
      displayName: "New Thread",
      topicName: "New Thread",
    });
    replyWith("Done");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({
      context: topicContext("Next task", "New Thread"),
      bot,
      streamMode: "off",
    });
    await waitForJob(0);
    expect(generateTopicLabel).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({
      name: "New Thread",
      nameRevision: 1,
      isNameExplicit: true,
    });
  });

  it("keeps a no-op legacy placeholder eligible for a later retry", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await seedLegacyUnnamedTopic(scope);
    mockDefaultSessionEntry({
      sessionId: "s1",
      systemSent: true,
      topicName: "New Thread",
      displayName: "New Thread",
    });
    replyWith("Done");
    generateTopicLabel.mockResolvedValueOnce("New Thread").mockResolvedValue("Retry title");
    const waitForJob = captureTopicLabelJobs(scope);
    const bot = createBot();
    await dispatchWithContext({
      context: topicContext("First task", "New Thread"),
      bot,
      streamMode: "off",
    });
    await waitForJob(0);
    expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({
      legacyUnnamed: true,
      nameRevision: 0,
    });
    await dispatchWithContext({
      context: topicContext("Second task", "New Thread"),
      bot,
      streamMode: "off",
    });
    await waitForJob(1);
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect(await getTopicName(123, 777, scope)).toBe("Retry title");
    expect((await getTopicLabelMetadata(123, 777, scope))?.refinement).toBeUndefined();
  });

  it("names an implicitly created Telegram topic without treating its name as manual", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Chat", isNameImplicit: true }, scope);
    replyWith("Done");
    generateTopicLabel.mockResolvedValue("Invoice review");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({
      context: topicContext("Review an invoice", "New Chat"),
      bot,
      streamMode: "off",
    });
    await vi.waitFor(() => expect(edit).toHaveBeenCalledWith(123, 777, { name: "Invoice review" }));
  });

  it("names an implicit display mirror and refines it after six approved tasks", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    const identity = { sessionId: "s1", lifecycleRevision: "r1", displayName: "New Thread" };
    await storeTopicEntry({ ...identity, topicName: "New Thread" });
    replyWith("Done");
    generateTopicLabel
      .mockResolvedValueOnce("Invoice review")
      .mockResolvedValueOnce("Invoice details");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    for (let i = 0; i <= 6; i++) {
      const name = i === 0 ? "New Thread" : "Invoice review";
      const context = topicContext(`Task ${i}`, name, "default", { MessageSid: String(i + 1) });
      await dispatchWithContext({ context, bot, streamMode: "off" });
      await waitForJob(i);
      const metadata = await getTopicLabelMetadata(123, 777, scope);
      expect(metadata?.labelState?.remainingMessages).toBe(6 - i);
      const title = i === 6 ? "Invoice details" : "Invoice review";
      expect(await observeTopicEntry()).toMatchObject({
        lifecycleRevision: "r1",
        displayName: title,
        topicName: title,
      });
      expect(generateTopicLabel).toHaveBeenCalledTimes(i < 6 ? 1 : 2);
    }
    expect(edit).toHaveBeenNthCalledWith(1, 123, 777, { name: "Invoice review" });
    expect(edit).toHaveBeenNthCalledWith(2, 123, 777, { name: "Invoice details" });
    expect((await readTopicEntry()).label).toBeUndefined();
    const later = topicContext("Later task", "Invoice details", "default", { MessageSid: "8" });
    await dispatchWithContext({ context: later, bot, streamMode: "off" });
    await waitForJob(7);
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenCalledTimes(2);
  });

  it("honors a manual session label installed by a hook before input approval", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    mockDefaultSessionEntry({
      sessionId: "s1",
      displayName: "New Thread",
      topicName: "New Thread",
    });
    approveTopicInput.mockImplementationOnce((text) => {
      mockDefaultSessionEntry({
        sessionId: "s1",
        label: "New Thread",
        displayName: "New Thread",
        topicName: "New Thread",
      });
      return text;
    });
    replyWith("Done");
    const context = topicContext("Review invoice", "New Thread");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({ context, bot, streamMode: "off" });
    await waitForJob(0);
    expect(generateTopicLabel).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(context.turn.recordInboundSession)
        .mock.calls.some(([call]) => Boolean(call.expectedTitle)),
    ).toBe(false);
  });

  it("discards a title when a manual label arrives during inference from an implicit mirror", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    const entry = {
      sessionId: "s1",
      lifecycleRevision: "r1",
      displayName: "New Thread",
      topicName: "New Thread",
    };
    await storeTopicEntry(entry);
    replyWith("Done");
    generateTopicLabel.mockImplementation(async () => {
      mockDefaultSessionEntry({ ...entry, label: "New Thread" });
      return "Generated title";
    });
    const context = topicContext("Review invoice", "New Thread");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({ context, bot, streamMode: "off" });
    await waitForJob(0);
    expect(generateTopicLabel).toHaveBeenCalledOnce();
    expect(edit).not.toHaveBeenCalled();
    expect(await getTopicName(123, 777, scope)).toBe("New Thread");
    expect(
      vi
        .mocked(context.turn.recordInboundSession)
        .mock.calls.some(([call]) => Boolean(call.expectedTitle)),
    ).toBe(false);
  });

  it.each([
    { changed: { label: "Manual" } },
    { changed: { lifecycleRevision: "r2" } },
    { changed: { sessionId: "s2" } },
  ])(
    "records an accepted native edit without projecting onto a changed session",
    async ({ changed }) => {
      const scope = resolveTelegramDirectTopicNameCacheScope(
        createContext().turn.storePath,
        "default",
      );
      await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
      const waitForJob = captureTopicLabelJobs(scope);
      const entry = {
        sessionId: "s1",
        lifecycleRevision: "r1",
        displayName: "New Thread",
        topicName: "New Thread",
      };
      await storeTopicEntry(entry);
      replyWith("Done");
      generateTopicLabel.mockResolvedValue("Generated title");
      const context = topicContext("Review invoice", "New Thread");
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      edit.mockImplementationOnce(async () => {
        await storeTopicEntry({ ...entry, ...changed });
        return true;
      });
      await dispatchWithContext({ context, bot, streamMode: "off" });
      await waitForJob(0);
      expect(edit).toHaveBeenCalledOnce();
      expect(await getTopicLabelMetadata(123, 777, scope)).toEqual({
        name: "Generated title",
        nameRevision: 2,
        isNameImplicit: false,
        labelState: undefined,
      });
      expect(loadSessionStore()).toMatchObject({
        "agent:default:telegram:direct:123": { ...entry, ...changed },
      });
      expect(
        vi
          .mocked(context.turn.recordInboundSession)
          .mock.calls.some(([call]) => Boolean(call.expectedTitle)),
      ).toBe(false);
    },
  );

  it.each(["New Thread", "Manual Telegram title"])(
    "does not overwrite a native edit observed while inference edit is pending",
    async (manualName) => {
      const scope = resolveTelegramDirectTopicNameCacheScope(
        createContext().turn.storePath,
        "default",
      );
      await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
      const waitForJob = captureTopicLabelJobs(scope);
      const entry = {
        sessionId: "s1",
        lifecycleRevision: "r1",
        displayName: "New Thread",
        topicName: "New Thread",
      };
      await storeTopicEntry(entry);
      replyWith("Done");
      generateTopicLabel.mockResolvedValue("Generated title");
      const context = topicContext("Review invoice", "New Thread");
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      edit.mockImplementationOnce(async () => {
        await updateTopicName(123, 777, { name: manualName, isNameExplicit: true }, scope);
        await storeTopicEntry({ ...entry, label: "Manual session" });
        return true;
      });
      await dispatchWithContext({ context, bot, streamMode: "off" });
      await waitForJob(0);
      expect(await getTopicLabelMetadata(123, 777, scope)).toEqual({
        name: manualName,
        isNameExplicit: true,
        nameRevision: 2,
        isNameImplicit: undefined,
      });
      expect(loadSessionStore()).toMatchObject({
        "agent:default:telegram:direct:123": { label: "Manual session" },
      });
      expect(
        vi
          .mocked(context.turn.recordInboundSession)
          .mock.calls.some(([call]) => Boolean(call.expectedTitle)),
      ).toBe(false);
    },
  );

  it("does not treat an observed manual New Thread name as an implicit placeholder", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameExplicit: true }, scope);
    replyWith("Done");
    const waitForJob = captureTopicLabelJobs(
      resolveTelegramDirectTopicNameCacheScope(createContext().turn.storePath, "default"),
    );
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({
      context: topicContext("Review an invoice", "New Thread"),
      bot,
      streamMode: "off",
    });
    await waitForJob(0);
    expect(generateTopicLabel).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
  });

  it.each([
    { session: { sessionId: "s1", label: "Manual session name" }, name: "New Thread" },
    { session: { sessionId: "s1", displayName: "Manual display name" }, name: "New Thread" },
    { session: { sessionId: "s1" }, name: "Manual Telegram name" },
  ])("preserves an existing manual name before generation", async ({ session, name }) => {
    mockDefaultSessionEntry(session);
    replyWith("Done");
    const waitForJob = captureTopicLabelJobs(
      resolveTelegramDirectTopicNameCacheScope(createContext().turn.storePath, "default"),
    );
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({
      context: topicContext("Review an invoice", name),
      bot,
      streamMode: "off",
    });
    await waitForJob(0);
    expect(generateTopicLabel).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
  });

  it.each([
    { changed: { sessionId: "s1", label: "Manual session name" } },
    { changed: { sessionId: "s1", displayName: "Manual display name" } },
    { changed: { sessionId: "s2" } },
    { changed: { sessionId: "s1", lifecycleRevision: "after-reset" } },
    { changed: { sessionId: "s1", topicName: "Manual Telegram name" } },
  ])("discards an in-flight title after a manual edit or reset", async ({ changed }) => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    mockDefaultSessionEntry({ sessionId: "s1" });
    replyWith("Done");
    generateTopicLabel.mockImplementation(async () => {
      mockDefaultSessionEntry(changed);
      return "Generated title";
    });
    const waitForJob = captureTopicLabelJobs(
      resolveTelegramDirectTopicNameCacheScope(createContext().turn.storePath, "default"),
    );
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({
      context: topicContext("Review an invoice", "New Thread"),
      bot,
      streamMode: "off",
    });
    await waitForJob(0);
    expect(generateTopicLabel).toHaveBeenCalledOnce();
    expect(await getTopicName(123, 777, scope)).toBe("New Thread");
    expect(edit).not.toHaveBeenCalled();
  });

  it.each(["empty", "model error", "Telegram error"])(
    "retries after %s even when the reply has already completed",
    async (failure) => {
      dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
        await dispatcherOptions.deliver({ text: "Invoice details" }, { kind: "final" });
        return { queuedFinal: true };
      });
      const generate = generateTopicLabel;
      generate.mockImplementationOnce(async () => {
        if (failure === "model error") {
          throw new Error("model unavailable");
        }
        return failure === "empty" ? null : "Invoice review";
      });
      generate.mockResolvedValue("Invoice review");
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      if (failure === "Telegram error") {
        edit.mockRejectedValueOnce(new Error("edit unavailable"));
      }
      const scope = resolveTelegramDirectTopicNameCacheScope(
        createContext().turn.storePath,
        "default",
      );
      await updateTopicName(123, 777, { name: "Auto preview...", isNameImplicit: true }, scope);
      let messageId = 0;
      const context = () =>
        createContext({
          accountId: "default",
          ctxPayload: {
            ...createContext().ctxPayload,
            RawBody: "Review an invoice",
            ThreadLabel: "Auto preview...",
            MessageSid: String(++messageId),
          },
        });
      await dispatchAndDrainNaming(
        { context: context(), bot, streamMode: "off" },
        { requireEnqueued: true },
      );
      expect(generate).toHaveBeenCalledTimes(1);
      expect(edit).toHaveBeenCalledTimes(failure === "Telegram error" ? 1 : 0);
      if (failure === "Telegram error") {
        expect(edit).toHaveBeenCalledWith(123, 777, { name: "Invoice review" });
      }
      expect((await getTopicLabelMetadata(123, 777, scope))?.isNameImplicit).toBe(true);
      mockDefaultSessionEntry({ sessionId: "s1", systemSent: true });
      await dispatchAndDrainNaming(
        { context: context(), bot, streamMode: "off" },
        { requireEnqueued: true },
      );
      expect(generate).toHaveBeenCalledTimes(2);
      expect(edit).toHaveBeenCalledTimes(failure === "Telegram error" ? 2 : 1);
      expect(edit).toHaveBeenLastCalledWith(123, 777, { name: "Invoice review" });
      expect(await getTopicName(123, 777, scope)).toBe("Invoice review");
      expect((await getTopicLabelMetadata(123, 777, scope))?.isNameImplicit).toBe(false);
      for (let i = 1; i <= 7; i++) {
        await dispatchAndDrainNaming(
          {
            context: topicContext("Check invoice item " + i, "Auto preview...", "default", {
              MessageSid: String(++messageId),
            }),
            bot,
            streamMode: "off",
          },
          { requireEnqueued: true },
        );
        expect(generate).toHaveBeenCalledTimes(i < 6 ? 2 : 3);
      }
      expect(await getTopicName(123, 777, scope)).toBe("Invoice review");
      expect(edit).toHaveBeenCalledTimes(failure === "Telegram error" ? 2 : 1);
      const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
        "openclaw/plugin-sdk/session-store-runtime",
      );
      const base = createContext();
      await sdk.prepareSessionEntryPatch({
        agentId: "default",
        storePath: base.turn.storePath,
        sessionKey: base.ctxPayload.SessionKey!,
        prepare: () => ({
          sessionId: "s2",
          topicName: "Invoice review",
          displayName: "Invoice review",
        }),
        authority: { kind: "host", assertCurrent() {} },
        requireWriteSuccess: true,
      });
      mockDefaultSessionEntry({
        sessionId: "s2",
        systemSent: true,
        topicName: "Invoice review",
        displayName: "Invoice review",
      });
      await dispatchAndDrainNaming(
        {
          context: createContext({
            accountId: "default",
            ctxPayload: {
              ...base.ctxPayload,
              RawBody: "Continue invoice",
              ThreadLabel: "Invoice review",
              MessageSid: String(++messageId),
            },
          }),
          bot,
          streamMode: "off",
        },
        { requireEnqueued: true },
      );
      expect(generate).toHaveBeenCalledTimes(4);
      expect(generate.mock.calls[3]?.[0].prompt).toContain("Invoice review");
    },
  );
});
