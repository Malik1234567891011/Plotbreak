/** One turn of the model conversation, exactly as it went over the wire. */
export interface PureMessage {
  readonly user: string;
  readonly assistant: string;
}

import type {
  StoryDraft,
  GameEvent,
  NarrativeTurn,
  GameState,
  LedgerEntry,
  Locale,
  MemoryFact,
  SessionSummary,
  StoryArc,
  StoryVersion,
  TurnRecord,
} from '@plotbreak/contracts';

/**
 * Spec §33.5 — one row per purchase the store actually took money for.
 *
 * Separate from the ledger on purpose. The ledger says what the player's
 * balance did; this says what Apple or Google charged, in their currency, under
 * their transaction id, which is the only thing App Store Connect's reports can
 * be matched against. `priceLocal` and `currency` are null whenever the store
 * did not tell us — Google's verifier never does, and Apple only started
 * sending price on the transaction payload recently.
 */
export interface PurchaseTransaction {
  readonly transactionId: string;
  readonly accountId: string;
  readonly platform: 'APP_STORE' | 'PLAY_STORE' | 'SANDBOX';
  /** The store's own id. Reconciliation is idempotent on it (§33.5). */
  readonly storeTransactionId: string;
  readonly productId: string;
  readonly creditsGranted: number;
  readonly bonusGranted: number;
  readonly priceLocal: number | null;
  readonly currency: string | null;
  readonly status: 'PENDING' | 'VERIFIED' | 'REFUNDED' | 'FAILED';
  readonly createdAt: string;
}

/**
 * The persistence port.
 *
 * `MemoryRepository` implements it in-process so the API runs with zero
 * infrastructure; `infra/migrations` carries the Postgres schema the production
 * implementation targets. Keeping this a narrow interface is what lets the two
 * coexist without the routes knowing which is behind them.
 */

export interface UserRecord {
  readonly userId: string;
  displayName: string;
  handle: string;
  email: string | null;
  isGuest: boolean;
  avatarUrl: string | null;
  ageVerified: boolean;
  createdAt: string;
  settings: {
    showAdvancedRelationshipStats: boolean;
    showCheckMath: boolean;
    reduceMotion: boolean;
    voiceAutoplay: boolean;
    hapticsEnabled: boolean;
    defaultQualityTier: 'QUICK' | 'VIVID' | 'CINEMATIC' | 'APEX';
    contentFilters: string[];
    /**
     * The player's explicit language choice for new runs, or `null` when they
     * have never made one. Existing runs keep `GameState.locale`.
     */
    locale: Locale | null;
  };
  /** Guest sessions migrate into an authenticated account (spec §6.5). */
  migratedFromGuestId: string | null;
  deletionRequestedAt: string | null;
}

export interface SessionRecord {
  readonly sessionId: string;
  readonly userId: string;
  readonly storyId: string;
  readonly storyVersionId: string;
  displayName: string;
  status: 'ACTIVE' | 'COMPLETED' | 'ARCHIVED';
  createdAt: string;
  lastPlayedAt: string;
  /** Root seed for the whole run. Per-turn seeds derive from it (§12.1). */
  readonly sessionSeed: string;
  readonly forkedFromSessionId: string | null;
  readonly forkedAtTurnIndex: number | null;
  readonly branchKey: string;
}

/** Spec §17.3 — a stored idempotency record for turn submission. */
export interface IdempotencyRecord {
  readonly key: string;
  readonly userId: string;
  readonly sessionId: string;
  /** Hash of the request body. A same-key/different-hash retry is a 409. */
  readonly requestHash: string;
  turnId: string;
  status: 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  responseBody: unknown;
  readonly createdAt: string;
}

/**
 * Distinct reporters that hide a comment without waiting for a person.
 *
 * Three, not one: one is a heckler with a grudge. Not ten: ten is a number you
 * reach after the damage is done. Reversible either way — hiding is the same
 * soft delete an author gets, and `restoreComment` puts it back.
 */
export const AUTO_HIDE_REPORTS = 3;

/** A JavaScript crash on somebody's phone. */
export interface ClientErrorRecord {
  readonly errorId: string;
  readonly userId: string | null;
  readonly installId: string;
  readonly platform: string;
  readonly appVersion: string;
  readonly osVersion: string;
  readonly locale: string;
  readonly screen: string;
  readonly message: string;
  readonly stack: string;
  readonly fingerprint: string;
  readonly createdAt: string;
}

/** One fingerprint, with how often and how recently it has happened. */
export interface ClientErrorGroup {
  readonly fingerprint: string;
  readonly message: string;
  readonly screen: string;
  readonly count: number;
  readonly devices: number;
  readonly lastSeen: string;
  readonly appVersions: string;
}

/** One thing waiting on a human, from either of the two tables that hold them. */
export interface ModerationQueueItem {
  readonly kind: 'CASE' | 'REPORT';
  readonly id: string;
  readonly subjectType: string;
  readonly subjectId: string;
  /** The comment body, or the reason and details a reporter typed. */
  readonly detail: string;
  readonly reports: number;
  readonly createdAt: string;
}

export interface ReportRecord {
  readonly reportId: string;
  readonly reporterUserId: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly reason: string;
  readonly details: string;
  status: 'OPEN' | 'REVIEWING' | 'ACTIONED' | 'DISMISSED';
  readonly createdAt: string;
}

/** Spec §34.4 — discovery signals used by the ranking job. */
export interface StorySignals {
  runs: number;
  likes: number;
  saves: number;
  hides: number;
  reports: number;
  impressions: number;
  /** The curated view floor. Shown added to `impressions`, never alone. */
  views: number;
}

/** A world nobody has touched yet. One definition, shared by every repository. */
export const EMPTY_SIGNALS: StorySignals = {
  runs: 0,
  likes: 0,
  saves: 0,
  hides: 0,
  reports: 0,
  impressions: 0,
  views: 0,
};

/**
 * What a world has been doing lately: the input to every shelf that is meant to
 * move from one day to the next (Trending, New, Rising, the daily rotations).
 *
 * `StorySignals` is lifetime totals plus a curated launch floor, so a shelf
 * built on it shows the same worlds in the same order every day. These are read
 * from the rows themselves, inside a window, so they move as people play.
 */
export interface StoryActivity {
  /**
   * When the world was first published: the earliest `story_versions.published_at`
   * of any of its versions, or `stories.created_at` when no version records one.
   *
   * Not the definition's `publishedAt`. Three official fixtures (Hush House,
   * Uncounted, Window Seven) have none, and for a player-made world it is the
   * date of the *latest* version, so republishing would make an old world new.
   * Null only when nothing records a date at all.
   */
  readonly firstPublishedAt: string | null;
  /** Distinct players who started a run since `recentSince` (72 hours). */
  readonly recentPlayers: number;
  /** Likes given since `recentSince`. */
  readonly recentLikes: number;
  /** Distinct players who started a run since `weekSince` (7 days). */
  readonly weekPlayers: number;
  /** Likes given since `weekSince`. */
  readonly weekLikes: number;
}

/** A world nobody has played or liked in the window, with no known publish date. */
export const EMPTY_ACTIVITY: StoryActivity = {
  firstPublishedAt: null,
  recentPlayers: 0,
  recentLikes: 0,
  weekPlayers: 0,
  weekLikes: 0,
};

/** Where the two activity windows start. `weekSince` is the earlier of the two. */
export interface ActivityWindows {
  readonly recentSince: Date;
  readonly weekSince: Date;
}

export interface StoryComment {
  readonly commentId: string;
  readonly storyId: string;
  /** Null for seeded launch content, which has no account behind it. */
  readonly userId: string | null;
  readonly authorName: string;
  readonly body: string;
  readonly kind: 'USER' | 'SEEDED';
  readonly spoiler: boolean;
  readonly likes: number;
  readonly createdAt: string;
}

export interface StoryEditorial {
  readonly storyId: string;
  readonly featuredRank: number | null;
  readonly staffPick: boolean;
}

export interface DiscordLinkRow {
  readonly userId: string;
  readonly code: string;
  readonly discordUserId: string | null;
  readonly linkedAt: string | null;
}

export type DiscordLinkResult =
  | { readonly status: 'LINKED'; readonly userId: string }
  | { readonly status: 'UNKNOWN_CODE' }
  /** This code already belongs to a linked Discord account (maybe this one). */
  | { readonly status: 'CODE_USED'; readonly sameDiscordUser: boolean }
  /** This Discord account already linked a different Plotbreak account. */
  | { readonly status: 'DISCORD_TAKEN' };

/** One App Store subscription. Renewals share `originalTransactionId`. */
export interface SubscriptionRow {
  readonly originalTransactionId: string;
  readonly userId: string;
  readonly productId: string;
  readonly platform: 'APP_STORE' | 'PLAY_STORE' | 'SANDBOX';
  readonly environment: 'PRODUCTION' | 'SANDBOX';
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}

export interface StoryRequestRow {
  readonly requestId: string;
  readonly userId: string;
  readonly author: string | null;
  readonly body: string;
  readonly status: 'OPEN' | 'PLANNED' | 'MADE' | 'DECLINED';
  readonly votes: number;
  readonly votedByViewer: boolean;
  readonly createdAt: string;
}

/** One roll of one relic moment in one run. `relicId` null means the roll came up empty. */
export interface RelicRollRow {
  readonly userId: string;
  readonly sessionId: string;
  readonly storyId: string;
  readonly momentId: string;
  readonly relicId: string | null;
  readonly turnIndex: number;
  readonly rolledAt: string;
}

/** One climb of the Tower (docs/tower.md). */
export interface TowerRunRow {
  readonly runId: string;
  readonly userId: string;
  /** UTC day, YYYY-MM-DD. */
  readonly day: string;
  readonly seed: number;
  readonly fee: number;
  readonly free: boolean;
  readonly startedAt: string;
  readonly lastSeenAt: string | null;
  readonly finishedAt: string | null;
  readonly lastFloor: number;
  readonly fellOn: number | null;
  readonly cleared: boolean | null;
  readonly reward: number | null;
  readonly abandoned: boolean;
  readonly suspicious: boolean;
  readonly ticks: number | null;
  readonly realMs: number | null;
  readonly appVersion: string | null;
  readonly boons: string[] | null;
  readonly floors: unknown;
  readonly inputs: unknown;
  readonly practice: boolean;
  readonly streak: number;
  readonly modifier: string | null;
  readonly characterId: string | null;
  readonly startFloor: number;
}

export type TowerRunFinish = Pick<TowerRunRow, 'finishedAt' | 'fellOn' | 'cleared' | 'reward' | 'abandoned' | 'suspicious' | 'ticks' | 'realMs' | 'boons' | 'floors' | 'inputs' | 'lastFloor'>;

export interface UserBadgeRow {
  readonly userId: string;
  readonly badgeId: string;
  readonly progress: number;
  readonly unlockedAt: string | null;
  readonly claimedAt: string | null;
}

/** One language's overlay for one published version. Mirrors `story_version_text`. */
export interface StoryTextRow {
  readonly storyVersionId: string;
  readonly locale: 'en' | 'fr';
  readonly status: 'pending' | 'ready' | 'failed';
  readonly text: Readonly<Record<string, string | readonly string[]>>;
  /** Paths the model did not return; they fall back to the source language. */
  readonly missing: readonly string[];
  readonly attempts: number;
  readonly error: string | null;
}

export interface Repository {
  // --- Catalog ---
  listStories(): Promise<StoryVersion[]>;
  /**
   * Record where a version's translation into one language has got to.
   *
   * `pending` is written the moment a version is published, so the retry sweep
   * can find what is still owed rather than having to diff the catalogue.
   */
  putStoryText(entry: StoryTextRow): Promise<void>;
  /** Translations that were never finished, oldest first. */
  listPendingStoryText(limit: number): Promise<StoryTextRow[]>;
  getStoryVersion(storyVersionId: string): Promise<StoryVersion | null>;
  /** The overlay rows for one version, whatever state they are in. */
  getStoryText(storyVersionId: string): Promise<StoryTextRow[]>;
  getStoryByStoryId(storyId: string): Promise<StoryVersion | null>;
  getSignals(storyId: string): Promise<StorySignals>;
  /**
   * Signals for many worlds at once.
   *
   * Discover, search and the related-worlds strip each walked the catalogue
   * calling `getSignals` one story at a time, inside `for … await`, so the
   * round trips were sequential: twenty-three worlds meant twenty-three of
   * them end to end. Against a database on the other side of the country that
   * is most of a three-second response; against one in the same rack it is
   * still twenty-three times more than the one query this needs, and it grows
   * with the catalogue.
   */
  getSignalsFor(storyIds: readonly string[]): Promise<Map<string, StorySignals>>;
  /**
   * Recent activity and first-publish date for many worlds, in one query.
   *
   * One round trip per Discover request whatever the size of the catalogue,
   * for the same reason as `getSignalsFor`. Every id asked for is answered,
   * with `EMPTY_ACTIVITY` for a world nobody has touched.
   */
  getStoryActivity(
    storyIds: readonly string[],
    windows: ActivityWindows,
  ): Promise<Map<string, StoryActivity>>;
  bumpSignal(storyId: string, key: keyof StorySignals, delta: number): Promise<void>;

  // --- Users ---
  getUser(userId: string): Promise<UserRecord | null>;
  createUser(user: UserRecord): Promise<void>;
  updateUser(userId: string, patch: Partial<UserRecord>): Promise<UserRecord | null>;
  deleteUser(userId: string): Promise<void>;

  // --- Sessions ---
  createSession(record: SessionRecord, state: GameState): Promise<void>;
  getSession(sessionId: string): Promise<SessionRecord | null>;
  listSessions(userId: string): Promise<SessionRecord[]>;
  updateSession(sessionId: string, patch: Partial<SessionRecord>): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;

  // --- Game state ---
  getState(sessionId: string): Promise<GameState | null>;
  /**
   * Spec §17.4 — optimistic concurrency. The write only lands if the stored
   * revision still matches what the caller read, so two racing turns cannot both
   * commit against the same snapshot.
   */
  saveState(sessionId: string, expectedRevision: number, state: GameState): Promise<boolean>;

  /**
   * Spec §11.7 — the state a turn started from.
   *
   * A fork copies authoritative state *at the selected event*, so something has
   * to remember what that was. Without it a fork can only ever clone the
   * present, which is not a branch.
   */
  putStateSnapshot(sessionId: string, turnIndex: number, state: GameState): Promise<void>;
  getStateSnapshot(sessionId: string, turnIndex: number): Promise<GameState | null>;
  /** The turns a snapshot is still held for, which are the ones a fork can go back to. */
  listSnapshotTurns(sessionId: string): Promise<number[]>;

  // --- Turns and events ---
  appendTurn(turn: TurnRecord): Promise<void>;
  /**
   * Attaches generated media to an already-committed turn. Spec §17.2: once the
   * transaction commits the turn is authoritative, so this only ever decorates.
   */
  attachHeroImage(turnId: string, url: string): Promise<void>;
  /**
   * Records the picture drawn at the top of a beat. A separate write from
   * `appendTurn`, so a database without the `panel` column (a deploy that ran
   * before its migration) loses the picture and never the turn.
   */
  attachPanel(turnId: string, panel: NonNullable<TurnRecord['panel']>): Promise<void>;
  /**
   * Spec §20.9 — `Rephrase narration` rewrites the prose of a committed turn.
   *
   * Deliberately narrow: it can change what the turn *says* and nothing about
   * what the turn *did*. The mutations, checks and events stay exactly as they
   * committed, because re-rolling behind a rewrite button is the one thing that
   * button promises not to do.
   */
  replaceNarration(
    turnId: string,
    narration: {
      blocks: NarrativeTurn['blocks'];
      sceneSummary: string;
      endStatePrompt: string;
      stateDeltas: NarrativeTurn['stateDeltaPresentation'];
    },
  ): Promise<void>;
  getTurn(turnId: string): Promise<TurnRecord | null>;
  listTurns(sessionId: string): Promise<TurnRecord[]>;

  // --- The model conversation, stored verbatim ---
  /**
   * What was actually sent for one turn. Append-only and never updated: a
   * rewritten historical message invalidates the prompt cache for the whole
   * session from that point on.
   */
  appendPureMessage(sessionId: string, turnIndex: number, message: PureMessage): Promise<void>;
  /** The whole conversation for a session, oldest first. */
  listPureMessages(sessionId: string): Promise<PureMessage[]>;
  /**
   * The conversation from `fromTurn` onward, oldest first.
   *
   * What an open arc replays. The rows before it are not deleted — they are
   * covered by a `story_arcs` recap instead, so unsetting the arc limits
   * restores full replay on the next turn with nothing lost.
   */
  listPureMessagesFrom(sessionId: string, fromTurn: number): Promise<PureMessage[]>;
  /**
   * Copies what the storyteller remembers, up to and including `throughTurn`,
   * into a fork: the conversation rows and every arc closed by then.
   *
   * `turns` is only what the player sees. A fork given `turns` alone looks
   * right on screen while the storyteller starts from a blank page.
   */
  copyConversation(fromSessionId: string, toSessionId: string, throughTurn: number): Promise<void>;

  // --- Arcs ---
  /** Closed arcs for a session, oldest first. */
  listArcs(sessionId: string): Promise<StoryArc[]>;
  /** Record a closed arc. Idempotent on (session, arcIndex). */
  appendArc(sessionId: string, arc: StoryArc, closedAtTokens: number): Promise<void>;
  appendEvents(events: readonly GameEvent[]): Promise<void>;
  listEvents(sessionId: string): Promise<GameEvent[]>;

  // --- Memory ---
  listMemories(sessionId: string): Promise<MemoryFact[]>;
  appendMemories(sessionId: string, facts: readonly MemoryFact[]): Promise<void>;
  replaceMemories(sessionId: string, facts: readonly MemoryFact[]): Promise<void>;
  /**
   * WS-07 — the player pins a fact as canon they want kept.
   *
   * Not cosmetic: retrieval boosts a pinned fact, so pinning is how a player
   * says "this is the thing about my story that must not get lost".
   */
  setMemoryPinned(sessionId: string, factId: string, pinned: boolean): Promise<MemoryFact | null>;

  // --- Wallet ---
  listLedger(accountId: string): Promise<LedgerEntry[]>;
  appendLedgerEntry(entry: LedgerEntry): Promise<void>;
  findLedgerEntryByIdempotencyKey(accountId: string, key: string): Promise<LedgerEntry | null>;
  /**
   * The credit grant and the purchase record it came from, written together.
   *
   * Two writes, one transaction, deliberately. `purchase_transactions` is the
   * only row that can be reconciled against App Store Connect — the ledger
   * knows credits landed but not what the store charged for them — and for two
   * releases nothing wrote it at all, so the table was empty while the ledger
   * filled up. Splitting them into separate calls would put that gap back the
   * first time the second write failed, so the schema's promise is enforced
   * here: a PURCHASE entry never exists without its transaction row.
   */
  appendPurchase(entry: LedgerEntry, purchase: PurchaseTransaction): Promise<void>;
  listPurchaseTransactions(accountId: string): Promise<PurchaseTransaction[]>;

  // --- Idempotency ---
  getIdempotency(key: string): Promise<IdempotencyRecord | null>;
  putIdempotency(record: IdempotencyRecord): Promise<void>;
  updateIdempotency(key: string, patch: Partial<IdempotencyRecord>): Promise<void>;

  // --- Social ---
  getSaves(userId: string): Promise<string[]>;
  setSaved(userId: string, storyId: string, saved: boolean): Promise<void>;
  getHidden(userId: string): Promise<string[]>;
  setHidden(userId: string, storyId: string, hidden: boolean): Promise<void>;

  // --- Likes -----------------------------------------------------------
  //
  // A like is a row, not a counter bump. The old route incremented
  // `story_signals.likes` and returned `{liked:true}`, so the number counted
  // taps rather than people and unliking was not expressible.

  /** True if the like was newly created. False means it was already there. */
  setLiked(userId: string, storyId: string, liked: boolean): Promise<boolean>;
  getLikes(userId: string): Promise<string[]>;
  countLikes(storyIds: readonly string[]): Promise<Map<string, number>>;

  // --- Comments --------------------------------------------------------

  listComments(
    storyId: string,
    sort: 'TOP' | 'NEW',
    limit: number,
  ): Promise<StoryComment[]>;
  countComments(storyIds: readonly string[]): Promise<Map<string, number>>;
  addComment(comment: StoryComment): Promise<void>;
  deleteComment(commentId: string, userId: string): Promise<boolean>;
  setCommentLiked(userId: string, commentId: string, liked: boolean): Promise<boolean>;
  likedCommentIds(userId: string, storyId: string): Promise<string[]>;
  /** Returns whether this report crossed the threshold and hid the comment. */
  reportComment(reportId: string, commentId: string, reporterId: string, reason: string): Promise<boolean>;
  restoreComment(commentId: string): Promise<void>;
  listModerationQueue(limit?: number): Promise<ModerationQueueItem[]>;
  resolveModeration(kind: 'CASE' | 'REPORT', id: string, upheld: boolean): Promise<void>;
  recordClientError(error: ClientErrorRecord): Promise<void>;
  listClientErrorGroups(sinceHours: number, limit: number): Promise<ClientErrorGroup[]>;
  /** How many this person has posted since `since`. Rate limiting. */
  countRecentComments(userId: string, since: Date): Promise<number>;

  // --- Editorial placement ---------------------------------------------

  getEditorial(): Promise<StoryEditorial[]>;

  // --- Badges ----------------------------------------------------------

  getBadges(userId: string): Promise<UserBadgeRow[]>;
  upsertBadge(row: UserBadgeRow): Promise<void>;
  /** Claims exactly once. False means somebody already claimed it. */
  claimBadge(userId: string, badgeId: string, at: string): Promise<boolean>;

  // --- Relics (docs/relics.md) -----------------------------------------

  /** Every roll this player has made, newest first. */
  getRelicRolls(userId: string): Promise<RelicRollRow[]>;
  /**
   * Records a roll. False when this run already rolled this moment, which is
   * the guarantee that one moment drops at most once per run.
   */
  recordRelicRoll(row: RelicRollRow): Promise<boolean>;
  /** A guest's finds follow them into the account they sign up with. */
  moveRelicRolls(fromUserId: string, toUserId: string): Promise<void>;

  // --- The Tower (docs/tower.md) ---------------------------------------

  /** The daily (non-practice) run for that day. */
  getTowerRun(userId: string, day: string): Promise<TowerRunRow | null>;
  getTowerRunById(runId: string): Promise<TowerRunRow | null>;
  /** False when the player already has a run that day (the one-a-day rule). */
  insertTowerRun(row: TowerRunRow): Promise<boolean>;
  checkpointTowerRun(runId: string, inputs: unknown, lastFloor: number, at: string): Promise<void>;
  /** Settles a run once. False when it was already finished. */
  finishTowerRun(runId: string, fields: TowerRunFinish): Promise<boolean>;
  /** Started before `beforeDay` and never finished. */
  listUnfinishedTowerRuns(userId: string, beforeDay: string): Promise<TowerRunRow[]>;
  /** Highest floor reached on a daily run (31 = cleared), 0 if never played. */
  bestTowerFloor(userId: string): Promise<number>;
  /** UTC days with a daily run, newest first. */
  listTowerDays(userId: string, limit: number): Promise<string[]>;
  /** Credits practice runs have paid this player on `day`. */
  practiceCreditsOn(userId: string, day: string): Promise<number>;
  getTowerCharacters(userId: string): Promise<string[]>;
  /** False when the player already owns it. */
  addTowerCharacter(userId: string, characterId: string, at: string): Promise<boolean>;
  getSelectedTowerCharacter(userId: string): Promise<string | null>;
  setSelectedTowerCharacter(userId: string, characterId: string, at: string): Promise<void>;
  getTowerTimezone(userId: string): Promise<{ tz: string; changedAt: string } | null>;
  setTowerTimezone(userId: string, tz: string, at: string): Promise<void>;
  listTowerBridges(userId: string, limit: number): Promise<string[]>;
  /** Finished daily runs on `day`, and how many reached a lower floor than `reached` (31 = cleared). */
  towerStandings(day: string, reached: number): Promise<{ total: number; below: number }>;
  addTowerBridges(userId: string, days: readonly string[], cost: number, at: string): Promise<void>;

  // --- Plotbreak Pass (docs/plotbreak-pass.md) -------------------------

  /**
   * Record what Apple last said about a subscription. An existing row keeps its
   * owner and only ever moves its expiry forward, so a stale redelivery cannot
   * shorten a pass that has since renewed.
   */
  upsertSubscription(row: SubscriptionRow): Promise<void>;
  listSubscriptions(userId: string): Promise<SubscriptionRow[]>;

  createStoryRequest(input: { requestId: string; userId: string; body: string; createdAt: string }): Promise<void>;
  /** Open and planned requests, most votes first, with the viewer's own vote. */
  listStoryRequests(viewerId: string | null, limit: number): Promise<StoryRequestRow[]>;
  /** When this player last asked for a story, if ever. */
  lastStoryRequestAt(userId: string): Promise<string | null>;
  /** False when the request does not exist. */
  setStoryRequestVote(requestId: string, userId: string, voted: boolean): Promise<boolean>;

  // --- Discord quest (docs/discord-quest.md) ---------------------------

  /** The player's code, stored as `candidate` if they have none yet. */
  getOrCreateDiscordCode(userId: string, candidate: string): Promise<DiscordLinkRow>;
  /** Links a Discord account to whoever owns `code`. Each side links once. */
  linkDiscord(code: string, discordUserId: string, at: string): Promise<DiscordLinkResult>;

  // --- Create mode -----------------------------------------------------

  /** This creator's titles, newest first. Drafts and published, together. */
  listDrafts(ownerId: string): Promise<StoryDraft[]>;
  getDraft(draftId: string): Promise<StoryDraft | null>;
  /** Insert or replace. The caller owns `updatedAt`. */
  putDraft(draft: StoryDraft): Promise<void>;
  /** False when it was not theirs, or was not there. */
  deleteDraft(draftId: string, ownerId: string): Promise<boolean>;
  /**
   * Publish a draft as a new version of its story, creating the story on the
   * first publish.
   *
   * One call rather than three because it has to be atomic: a `stories` row
   * with no version, or a version nothing points at, is a world that exists
   * and cannot be played. Returns the draft as it now stands.
   */
  publishDraft(input: {
    readonly draft: StoryDraft;
    readonly story: StoryVersion;
    readonly slug: string;
    readonly visibility: 'PRIVATE' | 'UNLISTED' | 'PUBLIC';
    readonly at: string;
  }): Promise<StoryDraft>;
  /**
   * Take a world off the shelves for everybody, not just one reader.
   *
   * The moderation half of `setStoryVisibility`: that one is the creator's own
   * choice and is scoped to stories they own, which is exactly wrong for a
   * takedown. `status = 'REMOVED'` was in the schema from the start and
   * nothing ever set it, so until now a published story could be reported by
   * any number of people and still had no way off Discover.
   */
  removeStory(storyId: string, reason: string): Promise<boolean>;
  /** Puts back a world removed in error. A takedown that cannot be undone is a liability. */
  restoreStory(storyId: string): Promise<boolean>;
  /** Moves a published story between Discover, link-only and nobody. */
  setStoryVisibility(
    storyId: string,
    ownerId: string,
    visibility: 'PRIVATE' | 'UNLISTED' | 'PUBLIC',
  ): Promise<boolean>;

  // --- Safety ---
  createReport(report: ReportRecord): Promise<void>;
  listReports(userId: string): Promise<ReportRecord[]>;
  listBlocks(userId: string): Promise<string[]>;
  setBlocked(userId: string, targetId: string, blocked: boolean): Promise<void>;
}

export type { SessionSummary };
