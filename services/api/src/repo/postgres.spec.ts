import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { LAUNCH_CATALOG } from '@plotbreak/test-fixtures';
import { createInitialState } from '@plotbreak/engine';
import type { GameState, LedgerEntry, TurnRecord } from '@plotbreak/contracts';
import { PostgresRepository } from './postgres.js';
import type { PurchaseTransaction, SessionRecord, UserRecord } from './types.js';
import { EMPTY_ACTIVITY } from './types.js';

/**
 * The persistence tests that matter are the ones an in-process store cannot
 * answer: does a run survive the process that created it, and can two turns
 * race without both committing.
 *
 * Runs against a real Postgres when TEST_DATABASE_URL points at one. Without it
 * the suite is skipped rather than faked — a green run against a mock would say
 * nothing about the thing being tested.
 *
 *   createdb anima_test
 *   npm run migrate -- --url=postgres://localhost/anima_test --reset
 *   TEST_DATABASE_URL=postgres://localhost/anima_test npm test
 */
const URL = process.env.TEST_DATABASE_URL;
const STORY = LAUNCH_CATALOG[0]!;

const uuid = (): string => crypto.randomUUID();

describe.skipIf(!URL)('PostgresRepository', () => {
  let repo: PostgresRepository;
  let admin: Client;

  beforeAll(async () => {
    admin = new Client({ connectionString: URL });
    await admin.connect();
    repo = new PostgresRepository({ connectionString: URL! });
    await repo.ping();
  });

  afterAll(async () => {
    await repo.close();
    await admin.end();
  });

  async function makeUser(): Promise<UserRecord> {
    const user: UserRecord = {
      userId: uuid(),
      displayName: 'Test Player',
      handle: `player_${Math.random().toString(36).slice(2, 10)}`,
      email: 'player@example.com',
      isGuest: false,
      avatarUrl: null,
      ageVerified: true,
      createdAt: new Date().toISOString(),
      settings: {
        showAdvancedRelationshipStats: false,
        showCheckMath: false,
        reduceMotion: false,
        voiceAutoplay: false,
        hapticsEnabled: true,
        defaultQualityTier: 'VIVID',
        contentFilters: [],
        locale: null,
      },
      migratedFromGuestId: null,
      deletionRequestedAt: null,
    };
    await repo.createUser(user);
    return user;
  }

  async function makeSession(userId: string): Promise<{ record: SessionRecord; state: GameState }> {
    const sessionId = `sess_${uuid()}`;
    const state = createInitialState({
      sessionId,
      story: STORY,
      identity: {
        displayName: 'Rell',
        pronouns: 'they/them',
        ageBand: null,
        archetypeId: STORY.archetypes[0]!.id,
        worldKnowsAboutYou: 'Arrived a term late.',
        advanced: {},
        portraitAssetId: null,
      },
    });
    const record: SessionRecord = {
      sessionId,
      userId,
      storyId: STORY.storyId,
      storyVersionId: STORY.id,
      displayName: 'Rell',
      status: 'ACTIVE',
      createdAt: new Date().toISOString(),
      lastPlayedAt: new Date().toISOString(),
      sessionSeed: 'seed',
      forkedFromSessionId: null,
      forkedAtTurnIndex: null,
      branchKey: 'main',
    };
    await repo.createSession(record, state);
    return { record, state };
  }

  it('serves the seeded catalog', async () => {
    const stories = await repo.listStories();
    expect(stories.length).toBeGreaterThanOrEqual(LAUNCH_CATALOG.length);
    expect(await repo.getStoryByStoryId(STORY.storyId)).toMatchObject({ title: STORY.title });
  });

  it('serves the newest version that parses when a newer one does not', async () => {
    // A migrate run from a machine with an unpushed contract change published
    // versions this build cannot parse, and Discover answered 500 for every
    // world. The catalogue must survive one bad row.
    const good = (await repo.getStoryByStoryId(STORY.storyId))!;
    const badId = `${STORY.storyId}_bad_${Math.random().toString(36).slice(2, 8)}`;
    const bad = {
      ...good,
      id: badId,
      version: good.version + 1000,
      characters: good.characters.map((c) => ({ ...c, calledName: 'nope' })),
    };
    await admin.query(
      `INSERT INTO story_versions (story_version_id, story_id, version, definition, title,
                                   fantasy_label, hook, intensity, content_descriptors,
                                   clarity_passed, published_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,now())`,
      [badId, STORY.storyId, bad.version, JSON.stringify(bad), good.title,
       good.fantasyLabel, good.hook, good.intensity, good.contentDescriptors],
    );
    try {
      const fresh = new PostgresRepository({ connectionString: URL! });
      try {
        const listed = await fresh.listStories();
        expect(listed.find((s) => s.storyId === STORY.storyId)?.version).toBe(good.version);
        const single = new PostgresRepository({ connectionString: URL! });
        try {
          expect((await single.getStoryByStoryId(STORY.storyId))?.version).toBe(good.version);
        } finally {
          await single.close();
        }
      } finally {
        await fresh.close();
      }
    } finally {
      await admin.query(`DELETE FROM story_versions WHERE story_version_id = $1`, [badId]);
    }
  });

  it('keeps a user and their settings across a restart', async () => {
    const user = await makeUser();
    await repo.updateUser(user.userId, { settings: { ...user.settings, showCheckMath: true } });

    // A second repository is a second process as far as the database knows.
    const restarted = new PostgresRepository({ connectionString: URL! });
    try {
      const loaded = await restarted.getUser(user.userId);
      expect(loaded?.handle).toBe(user.handle);
      expect(loaded?.settings.showCheckMath).toBe(true);
      expect(loaded?.email).toBe('player@example.com');
    } finally {
      await restarted.close();
    }
  });

  it('copies the conversation and closed arcs into a fork, up to the fork point', async () => {
    const user = await makeUser();
    const { record: from, state } = await makeSession(user.userId);
    const { record: to } = await makeSession(user.userId);
    for (let i = 1; i <= 5; i += 1) await repo.appendPureMessage(from.sessionId, i, { user: `u${i}`, assistant: `a${i}` });
    const arc = { title: 'A', recap: 'r', carried: { standing: [], bonds: [], established: ['x'], open: [] } };
    await repo.appendArc(from.sessionId, { ...arc, arcIndex: 1, fromTurn: 0, toTurn: 2 }, 10);
    await repo.appendArc(from.sessionId, { ...arc, arcIndex: 2, fromTurn: 3, toTurn: 5 }, 10);

    await repo.copyConversation(from.sessionId, to.sessionId, 4);
    await repo.copyConversation(from.sessionId, to.sessionId, 4); // a retry changes nothing

    expect((await repo.listPureMessages(to.sessionId)).map((m) => m.user)).toEqual(['u1', 'u2', 'u3', 'u4']);
    expect((await repo.listArcs(to.sessionId)).map((a) => [a.arcIndex, a.carried.established])).toEqual([[1, ['x']]]);
    expect(await repo.listPureMessages(from.sessionId)).toHaveLength(5);

    await repo.putStateSnapshot(from.sessionId, 0, state);
    await repo.putStateSnapshot(from.sessionId, 7, state);
    expect(await repo.listSnapshotTurns(from.sessionId)).toEqual([0, 7]);
  });

  it('keeps the newest fork points once the cap is reached, not the oldest', async () => {
    const user = await makeUser();
    const { record, state } = await makeSession(user.userId);
    for (let turn = 0; turn < 65; turn += 1) await repo.putStateSnapshot(record.sessionId, turn, state);
    const held = await repo.listSnapshotTurns(record.sessionId);
    expect(held).toHaveLength(60);
    expect([held[0], held.at(-1)]).toEqual([5, 64]);
    // The live state shares the table and must never be swept up with them.
    expect(await repo.getState(record.sessionId)).not.toBeNull();
  });

  it('keeps a whole run across a restart', async () => {
    const user = await makeUser();
    const { record, state } = await makeSession(user.userId);

    const advanced: GameState = {
      ...structuredClone(state),
      revision: state.revision + 1,
      turnIndex: 1,
      flags: { ...state.flags, 'met:someone': true },
    };
    expect(await repo.saveState(record.sessionId, state.revision, advanced)).toBe(true);

    const turn: TurnRecord = {
      turnId: `turn_${uuid()}`,
      sessionId: record.sessionId,
      turnIndex: 1,
      actionText: 'I look around.',
      qualityTier: 'VIVID',
      creditsCharged: 1,
      sceneSummary: 'Looked around the stacks.',
      blocks: [],
      checks: [],
      stateDeltas: [],
      mutations: [],
      suggestions: [],
      endStatePrompt: 'What do you do?',
      mediaPlan: null,
      heroImageUrl: null,
      revisionAfter: advanced.revision,
      createdAt: new Date().toISOString(),
      repairViolations: [],
      resolution: null,
      beatPlan: null,
    };
    await repo.appendTurn(turn);
    await repo.appendEvents([
      {
        eventId: `ev_${uuid()}`,
        sessionId: record.sessionId,
        turnId: turn.turnId,
        sequence: 1,
        type: 'FLAG_SET',
        subjectId: 'session',
        reasonCode: 'OBSERVATION',
        payload: { flag: 'met:someone', value: true },
        worldMinute: 10,
        createdAt: new Date().toISOString(),
      },
    ]);
    await repo.appendMemories(record.sessionId, [
      {
        factId: `fact_${uuid()}`,
        subjectId: 'player',
        predicate: 'did',
        value: null,
        text: 'Looked around the stacks.',
        visibility: 'WORLD_PUBLIC',
        importance: 0.4,
        confidence: 1,
        pinned: false,
        createdAtTurn: 1,
        createdAtWorldMinute: 10,
        sourceEventIds: [],
        supersededByFactId: null,
        correctedByPlayer: false,
      },
    ]);

    const restarted = new PostgresRepository({ connectionString: URL! });
    try {
      expect((await restarted.getSession(record.sessionId))?.displayName).toBe('Rell');
      const loaded = await restarted.getState(record.sessionId);
      expect(loaded?.revision).toBe(advanced.revision);
      expect(loaded?.flags['met:someone']).toBe(true);
      expect(await restarted.listTurns(record.sessionId)).toHaveLength(1);
      expect(await restarted.listEvents(record.sessionId)).toHaveLength(1);
      expect(await restarted.listMemories(record.sessionId)).toHaveLength(1);
      expect((await restarted.listSessions(user.userId)).map((s) => s.sessionId)).toContain(
        record.sessionId,
      );
    } finally {
      await restarted.close();
    }
  });

  it('lets exactly one of two racing turns commit', async () => {
    const user = await makeUser();
    const { record, state } = await makeSession(user.userId);

    const attempt = (flag: string): Promise<boolean> =>
      repo.saveState(record.sessionId, state.revision, {
        ...structuredClone(state),
        revision: state.revision + 1,
        flags: { ...state.flags, [flag]: true },
      });

    const results = await Promise.all([attempt('first'), attempt('second')]);
    expect(results.filter(Boolean)).toHaveLength(1);

    const after = await repo.getState(record.sessionId);
    expect(after?.revision).toBe(state.revision + 1);
    // Exactly one of the two writes is visible, never a blend of both.
    expect(Boolean(after?.flags.first) !== Boolean(after?.flags.second)).toBe(true);
  });

  it('refuses a write against a revision that has moved on', async () => {
    const user = await makeUser();
    const { record, state } = await makeSession(user.userId);
    const next = { ...structuredClone(state), revision: state.revision + 1 };
    expect(await repo.saveState(record.sessionId, state.revision, next)).toBe(true);
    expect(await repo.saveState(record.sessionId, state.revision, next)).toBe(false);
  });

  it('remembers the state a turn started from, so a fork has something to return to', async () => {
    const user = await makeUser();
    const { record, state } = await makeSession(user.userId);
    await repo.putStateSnapshot(record.sessionId, 3, {
      ...structuredClone(state),
      flags: { ...state.flags, before_turn_three: true },
    });

    const restarted = new PostgresRepository({ connectionString: URL! });
    try {
      const snapshot = await restarted.getStateSnapshot(record.sessionId, 3);
      expect(snapshot?.flags.before_turn_three).toBe(true);
      expect(await restarted.getStateSnapshot(record.sessionId, 4)).toBeNull();
      // A snapshot is history, never mistaken for the live state.
      expect((await restarted.getState(record.sessionId))?.flags.before_turn_three).toBeUndefined();
    } finally {
      await restarted.close();
    }
  });

  it('credits a repeated grant exactly once', async () => {
    const user = await makeUser();
    const accountId = `acct_${user.userId}`;
    const entry: LedgerEntry = {
      id: `led_${uuid()}`,
      accountId,
      type: 'PURCHASE',
      amount: 500,
      balanceAfter: 500,
      reasonCode: 'STORE_PURCHASE',
      referenceId: 'txn_1',
      idempotencyKey: 'store:txn_1',
      createdAt: new Date().toISOString(),
      metadata: {},
    };

    await repo.appendLedgerEntry(entry);
    // The same purchase arriving twice — a retried request, or Apple replaying
    // a transaction — must not be a second 500 credits.
    await repo.appendLedgerEntry({ ...entry, id: `led_${uuid()}` });

    const ledger = await repo.listLedger(accountId);
    expect(ledger.filter((e) => e.idempotencyKey === 'store:txn_1')).toHaveLength(1);
    expect(await repo.findLedgerEntryByIdempotencyKey(accountId, 'store:txn_1')).toMatchObject({
      amount: 500,
    });
  });

  it('commits the credit and its purchase row together, once per transaction', async () => {
    const user = await makeUser();
    const accountId = `acct_${user.userId}`;
    const storeTransactionId = `txn_${uuid()}`;
    const entry: LedgerEntry = {
      id: `led_${uuid()}`,
      accountId,
      type: 'PURCHASE',
      amount: 2_000,
      balanceAfter: 2_000,
      reasonCode: 'STORE_PURCHASE',
      referenceId: storeTransactionId,
      idempotencyKey: `purchase:APP_STORE:${storeTransactionId}`,
      createdAt: new Date().toISOString(),
      metadata: {},
    };
    const purchase: PurchaseTransaction = {
      transactionId: `pt_${uuid()}`,
      accountId,
      platform: 'APP_STORE',
      storeTransactionId,
      productId: 'crd_2000',
      creditsGranted: 2_000,
      bonusGranted: 0,
      priceLocal: 2.99,
      currency: 'CAD',
      status: 'VERIFIED',
      createdAt: new Date().toISOString(),
    };

    await repo.appendPurchase(entry, purchase);
    // A replayed sync: both unique keys hold, so neither table grows.
    await repo.appendPurchase({ ...entry, id: `led_${uuid()}` }, { ...purchase, transactionId: `pt_${uuid()}` });

    const rows = await repo.listPurchaseTransactions(accountId);
    expect(rows).toHaveLength(1);
    // `numeric` round-trips as a number, not pg's string.
    expect(rows[0]).toMatchObject({ productId: 'crd_2000', creditsGranted: 2_000, priceLocal: 2.99, currency: 'CAD' });
    expect((await repo.listLedger(accountId)).filter((e) => e.type === 'PURCHASE')).toHaveLength(1);
  });

  it('keeps an idempotency record so a retried turn returns the first answer', async () => {
    const user = await makeUser();
    const { record } = await makeSession(user.userId);
    const key = `idem_${uuid()}`;
    await repo.putIdempotency({
      key,
      userId: user.userId,
      sessionId: record.sessionId,
      requestHash: 'hash',
      turnId: 'turn_1',
      status: 'IN_PROGRESS',
      responseBody: null,
      createdAt: new Date().toISOString(),
    });
    await repo.updateIdempotency(key, { status: 'COMPLETED', responseBody: { ok: true } });

    const restarted = new PostgresRepository({ connectionString: URL! });
    try {
      const loaded = await restarted.getIdempotency(key);
      expect(loaded?.status).toBe('COMPLETED');
      expect(loaded?.responseBody).toEqual({ ok: true });
    } finally {
      await restarted.close();
    }
  });

  it('stores saves, hides and blocks per user', async () => {
    const user = await makeUser();
    const other = await makeUser();
    await repo.setSaved(user.userId, STORY.storyId, true);
    await repo.setHidden(user.userId, LAUNCH_CATALOG[1]!.storyId, true);
    await repo.setBlocked(user.userId, other.userId, true);

    expect(await repo.getSaves(user.userId)).toEqual([STORY.storyId]);
    expect(await repo.getHidden(user.userId)).toEqual([LAUNCH_CATALOG[1]!.storyId]);
    expect(await repo.listBlocks(user.userId)).toEqual([other.userId]);
    // One player's shelf is not another's.
    expect(await repo.getSaves(other.userId)).toEqual([]);

    await repo.setSaved(user.userId, STORY.storyId, false);
    expect(await repo.getSaves(user.userId)).toEqual([]);
  });

  it('deletes an account and its runs, and keeps the financial record', async () => {
    const user = await makeUser();
    const { record } = await makeSession(user.userId);
    const accountId = `acct_${user.userId}`;
    await repo.appendLedgerEntry({
      id: `led_${uuid()}`,
      accountId,
      type: 'PURCHASE',
      amount: 100,
      balanceAfter: 100,
      reasonCode: 'STORE_PURCHASE',
      referenceId: null,
      idempotencyKey: null,
      createdAt: new Date().toISOString(),
      metadata: {},
    });

    await repo.deleteUser(user.userId);

    expect(await repo.getUser(user.userId)).toBeNull();
    expect(await repo.getSession(record.sessionId)).toBeNull();
    expect(await repo.getState(record.sessionId)).toBeNull();
    // Spec §30 — the ledger outlives the profile and is purged separately.
    expect(await repo.listLedger(accountId)).toHaveLength(1);
  });

  /**
   * The auto-hide, against real SQL.
   *
   * The memory repository has its own copy of this logic and passing there
   * says nothing about the statements that actually run in production — two
   * implementations of one rule is the shape of bug this codebase produces
   * most often. The threshold, the distinct-reporter constraint and the single
   * case all live in Postgres, so they get tested in Postgres.
   */
  it('hides a comment once three different people report it', async () => {
    const author = await makeUser();
    const commentId = `cmt_${uuid()}`;
    await repo.addComment({
      commentId,
      storyId: STORY.storyId,
      userId: author.userId,
      authorName: 'Test Player',
      body: 'three people will object to this',
      kind: 'USER',
      spoiler: false,
      likes: 0,
      createdAt: new Date().toISOString(),
    });

    const listed = async (): Promise<boolean> =>
      (await repo.listComments(STORY.storyId, 'NEW', 100)).some((c) => c.commentId === commentId);

    const reporters = [await makeUser(), await makeUser(), await makeUser()];
    expect(await repo.reportComment(`crp_${uuid()}`, commentId, reporters[0]!.userId, 'ABUSE')).toBe(false);
    expect(await repo.reportComment(`crp_${uuid()}`, commentId, reporters[1]!.userId, 'ABUSE')).toBe(false);
    expect(await listed()).toBe(true);

    expect(await repo.reportComment(`crp_${uuid()}`, commentId, reporters[2]!.userId, 'ABUSE')).toBe(true);
    expect(await listed()).toBe(false);

    const queue = await repo.listModerationQueue();
    const item = queue.find((i) => i.subjectId === commentId);
    expect(item?.kind).toBe('CASE');
    expect(item?.reports).toBe(3);

    // A fourth report after the takedown must not open a second case, or the
    // queue fills with duplicates of one decision.
    const fourth = await makeUser();
    expect(await repo.reportComment(`crp_${uuid()}`, commentId, fourth.userId, 'ABUSE')).toBe(false);
    expect((await repo.listModerationQueue()).filter((i) => i.subjectId === commentId)).toHaveLength(1);

    await repo.restoreComment(commentId);
    expect(await listed()).toBe(true);
    // And the case closes with it. A restored comment still sitting in the
    // queue is how a reviewer loses track of what is actually outstanding.
    expect((await repo.listModerationQueue()).some((i) => i.subjectId === commentId)).toBe(false);
  });

  it('does not hide on one person reporting repeatedly', async () => {
    const author = await makeUser();
    const commentId = `cmt_${uuid()}`;
    await repo.addComment({
      commentId,
      storyId: STORY.storyId,
      userId: author.userId,
      authorName: 'Test Player',
      body: 'one heckler is not a consensus',
      kind: 'USER',
      spoiler: false,
      likes: 0,
      createdAt: new Date().toISOString(),
    });

    const heckler = await makeUser();
    for (let i = 0; i < 5; i += 1) {
      // Same reporter, new report id each time. ON CONFLICT DO NOTHING is what
      // makes this a no-op, so this asserts the unique constraint is carrying
      // the weight rather than the id generator.
      expect(await repo.reportComment(`crp_${uuid()}`, commentId, heckler.userId, 'ABUSE')).toBe(false);
    }
    expect(
      (await repo.listComments(STORY.storyId, 'NEW', 100)).some((c) => c.commentId === commentId),
    ).toBe(true);
  });

  /**
   * The crash grouping, against real SQL.
   *
   * array_agg with an ORDER BY inside it, make_interval and string_agg DISTINCT
   * are not things the in-memory twin exercises in any meaningful way. If this
   * query is wrong the first anyone learns of it is during an outage, which is
   * the worst possible moment to debug a reporting tool.
   */
  it('groups crashes by fingerprint and counts devices rather than rows', async () => {
    // Unique per run. A fixed fingerprint makes the second `npm test` against
    // the same database fail on a count of ten, which looks like a bug in the
    // query rather than in the test.
    const fpA = `fp_${uuid()}`;
    const fpB = `fp_${uuid()}`;
    const loop = `ins_loop_${uuid()}`;
    const other = `ins_other_${uuid()}`;
    const third = `ins_third_${uuid()}`;
    const message = `grouping test failure ${fpA}`;
    const base = {
      userId: null,
      platform: 'ios',
      appVersion: '1.0.0',
      osVersion: '18.2',
      locale: 'en',
      screen: 'StoryDetail',
      stack: 'at StoryDetail\nat Navigation',
      createdAt: new Date().toISOString(),
    };

    // One handset looping, one other player hitting the same bug once.
    for (let i = 0; i < 4; i += 1) {
      await repo.recordClientError({
        ...base,
        errorId: `cer_${uuid()}`,
        installId: loop,
        message,
        fingerprint: fpA,
      });
    }
    await repo.recordClientError({
      ...base,
      errorId: `cer_${uuid()}`,
      installId: other,
      appVersion: '1.0.1',
      message,
      fingerprint: fpA,
    });
    // A different bug, one device.
    await repo.recordClientError({
      ...base,
      errorId: `cer_${uuid()}`,
      installId: third,
      message: `a different failure ${fpB}`,
      fingerprint: fpB,
    });

    const groups = await repo.listClientErrorGroups(24, 50);
    const a = groups.find((g) => g.fingerprint === fpA);
    expect(a?.count).toBe(5);
    expect(a?.devices).toBe(2);
    expect(a?.message).toBe(message);
    // Which builds it appears in, so "did we just make it worse" is answerable.
    expect(a?.appVersions.split(', ').sort()).toEqual(['1.0.0', '1.0.1']);

    // Two devices beats one, regardless of row count.
    expect(groups.findIndex((g) => g.fingerprint === fpA)).toBeLessThan(
      groups.findIndex((g) => g.fingerprint === fpB),
    );
  });

  it('excludes crashes older than the window', async () => {
    const ancient = `fp_${uuid()}`;
    await repo.recordClientError({
      errorId: `cer_${uuid()}`,
      userId: null,
      installId: `ins_ancient_${uuid()}`,
      platform: 'ios',
      appVersion: '0.9.0',
      osVersion: '17.0',
      locale: 'en',
      screen: 'Discover',
      message: 'a crash from last week',
      stack: '',
      fingerprint: ancient,
      createdAt: new Date(Date.now() - 8 * 24 * 3600_000).toISOString(),
    });
    // The limit has to be wide enough that the ranking cannot decide this.
    //
    // Groups rank by distinct devices and this one has exactly one, so it
    // sorts last — and because fingerprints are unique per run, a database
    // that has been tested against for a while holds more groups than a
    // fifty-row page. The assertion is about the time window; a limit small
    // enough for the ordering to matter was testing the ordering instead, and
    // it passed for twenty runs before it did not.
    const recent = await repo.listClientErrorGroups(24, 1000);
    expect(recent.some((g) => g.fingerprint === ancient)).toBe(false);
    const wider = await repo.listClientErrorGroups(24 * 30, 1000);
    expect(wider.some((g) => g.fingerprint === ancient)).toBe(true);
  });

  it('counts discovery signals without letting them go negative', async () => {
    await repo.bumpSignal(STORY.storyId, 'runs', 3);
    const after = await repo.getSignals(STORY.storyId);
    expect(after.runs).toBeGreaterThanOrEqual(3);
    await repo.bumpSignal(STORY.storyId, 'hides', -5);
    expect((await repo.getSignals(STORY.storyId)).hides).toBe(0);
  });

  it('dates a world by its first version and counts players and likes per window, in one query', async () => {
    // Worlds of their own, unlisted, so neither earlier runs against this
    // database nor the catalogue can move the numbers.
    const dated = `story_activity_${uuid().slice(0, 8)}`;
    const undated = `story_activity_${uuid().slice(0, 8)}`;
    const insertVersion = (storyId: string, version: number, publishedAt: string | null) =>
      admin.query(
        `INSERT INTO story_versions (story_version_id, story_id, version, definition, title,
                                     fantasy_label, hook, intensity, content_descriptors,
                                     clarity_passed, published_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$10)`,
        [`${storyId}_${version}`, storyId, version,
         JSON.stringify({ ...STORY, id: `${storyId}_${version}`, storyId, version }),
         STORY.title, STORY.fantasyLabel, STORY.hook, STORY.intensity, STORY.contentDescriptors, publishedAt],
      );
    for (const storyId of [dated, undated]) {
      await admin.query(
        `INSERT INTO stories (story_id, slug, official, status, created_at)
         VALUES ($1, $1, true, 'DRAFT', '2026-01-01T00:00:00Z')`,
        [storyId],
      );
    }
    // The newest version is the latest republish; the first one is the launch.
    await insertVersion(dated, 1, '2026-03-01T00:00:00Z');
    await insertVersion(dated, 2, '2026-06-01T00:00:00Z');
    // No version carries a date, so the stories row has to answer.
    await insertVersion(undated, 1, null);

    const now = new Date();
    const ago = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();
    const [first, second, third] = [await makeUser(), await makeUser(), await makeUser()];
    const state = createInitialState({
      sessionId: 'sess_activity',
      story: STORY,
      identity: {
        displayName: 'Rell', pronouns: 'they/them', ageBand: null,
        archetypeId: STORY.archetypes[0]!.id, worldKnowsAboutYou: '', advanced: {}, portraitAssetId: null,
      },
    });
    const start = (userId: string, hoursAgo: number) =>
      repo.createSession(
        {
          sessionId: `sess_${uuid()}`, userId, storyId: dated, storyVersionId: `${dated}_1`,
          displayName: 'Rell', status: 'ACTIVE', createdAt: ago(hoursAgo), lastPlayedAt: ago(0),
          sessionSeed: 'seed', forkedFromSessionId: null, forkedAtTurnIndex: null, branchKey: 'main',
        },
        state,
      );
    await start(first!.userId, 2);
    await start(first!.userId, 1); // the same player twice is one player
    await start(second!.userId, 24 * 4); // this week, not the last 72 hours
    await start(third!.userId, 24 * 10); // neither
    await repo.setLiked(first!.userId, dated, true);
    await admin.query(
      `INSERT INTO story_likes (user_id, story_id, created_at) VALUES ($1, $2, now() - interval '5 days')`,
      [second!.userId, dated],
    );

    try {
      const activity = await repo.getStoryActivity([dated, undated, 'story_nobody_wrote'], {
        recentSince: new Date(now.getTime() - 72 * 3_600_000),
        weekSince: new Date(now.getTime() - 7 * 24 * 3_600_000),
      });
      expect(activity.get(dated)).toEqual({
        firstPublishedAt: '2026-03-01T00:00:00.000Z',
        recentPlayers: 1,
        recentLikes: 1,
        weekPlayers: 2,
        weekLikes: 2,
      });
      expect(activity.get(undated)!.firstPublishedAt).toBe('2026-01-01T00:00:00.000Z');
      expect(activity.get('story_nobody_wrote')).toEqual(EMPTY_ACTIVITY);
    } finally {
      await admin.query(`DELETE FROM story_sessions WHERE story_id = ANY($1)`, [[dated, undated]]);
      await admin.query(`DELETE FROM stories WHERE story_id = ANY($1)`, [[dated, undated]]);
    }
  });
});
