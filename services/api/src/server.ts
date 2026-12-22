import { createHash, randomUUID } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BADGES, BADGES_BY_ID, RELICS } from '@plotbreak/contracts';
import { buildCollection, clientShowsRelics, relicsEnabledFor } from './relics.js';
import { hasWorldText, localizeStory } from '@plotbreak/contracts';
import { syncBadges, type PlayerRecord } from './badges.js';
import { rankTopRanked, rankTrending, trendingScore } from './ranking.js';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  CanonCorrectionRequest,
  ClientErrorRequest,
  CreateReportRequest,
  CreateSessionRequest,
  DEFAULT_QUALITY_TIER,
  FIRST_PURCHASE_OFFER,
  FLASH_OFFER,
  FORK_COST_CREDITS,
  offerForProduct,
  PurchaseRestoreRequest,
  UpdateIdentityRequest,
  PurchaseSyncRequest,
  QUALITY_TIERS,
  STORE_OFFERS,
  PASS_PRODUCT_IDS,
  PASS_REFERENCE_PRICE_USD,
  CreateStoryRequestBody,
  STORY_REQUEST_COOLDOWN_DAYS,
  STORY_REQUEST_MAX_CHARS,
  StoryRequestVoteBody,
  SubmitTurnRequest,
  type ContentDescriptor,
  type ContinueCard,
  type DiscoverRail,
  type StorySummary,
} from '@plotbreak/contracts';
import { createInitialState, forkState, sha256Hex } from '@plotbreak/engine';
import { formatList, resolveDeviceLocale, resolveLocale, translatorFor, type Locale } from '@plotbreak/i18n';
import {
  applyCorrection,
  buildRecap,
  checkCorrectionConflict,
  rephraseNarration,
} from '@plotbreak/director';
import {
  CONTRACT_HEADER,
  recentDegradations,
  CONTRACT_VERSION,
  createAppContext,
  newUserRecord,
  optionalUser,
  readAuth,
  requireUser,
  resolveUser,
  sendError,
  type AppContext,
} from './context.js';
import { NoVerifierError } from './store-verifier.js';
import { detach, detachedTracker, tracker } from './analytics.js';
import { newDiscordCode } from './discord-bot.js';
import { TurnStreamHub, formatSse } from './stream.js';
import { RATE_LIMITS, ruleFor } from './rate-limit.js';
import {
  ContentBlockedError,
  StaleRevisionError,
  submitTurn,
  InsufficientCreditsError,
} from './turn-service.js';
import {
  resolveAssetUrl,
  toContinueCard,
  toPlayerPanel,
  toPlayerTurn,
  toSceneState,
  toSessionSummary,
  toStoryDetail,
  toStorySummary,
  toTimeline,
  toWorldSheet,
} from './projections.js';
import { deriveCustomBuildWithModel } from '@plotbreak/director';
import { availableCategories, categoriesFor, searchCatalog } from './catalog-taxonomy.js';
import { searchCharacters } from './search-characters.js';
import { registerMediaRoutes } from './media-routes.js';
import { registerCreateRoutes } from './create-routes.js';
import { TowerError, TowerService, towerEnabledFor } from './tower.js';
import { CHARACTERS_BY_ID } from '@plotbreak/tower';
import { visibilityContext, visibleStories } from './catalogue-visibility.js';
import {
  NEW_LIMIT,
  activityWindows,
  freshWorlds,
  genreRails,
  interleave,
  newestFirst,
  utcDay,
  type ShelfWorld,
} from './discover-feed.js';
import type { StoryVersion } from '@plotbreak/contracts';
import type { SessionRecord, StorySignals } from './repo/types.js';
import { EMPTY_ACTIVITY, EMPTY_SIGNALS } from './repo/types.js';

/**
 * Spec §33 — the `/v1` surface.
 *
 * The API is stateless apart from short-lived stream metadata; everything
 * durable lives in the repository (§32.1).
 */

/**
 * The taste vocabulary, derived from what the catalog actually contains.
 *
 * It used to be a hand-written list including Isekai, Sci-fi and Cozy, none of
 * which any world is tagged with — so a player could pick three things and be
 * shown nothing related to any of them. An option with nothing behind it is
 * worse than a shorter list.
 */
/**
 * The player's own runs, newest first.
 *
 * Spec §7.2 item 3 — this only ever renders when there is genuinely something
 * to continue, so it is built here and the client decides nothing.
 */
/**
 * Whether a world belongs on this language's shelf.
 *
 * A player-made world is written in one language and published to everybody, so
 * until it has been written into the other one it would sit on that shelf in a
 * language its reader did not ask for. It stays off until its translation
 * lands — which is minutes after publishing, and the creator sees their world
 * go live immediately either way.
 *
 * Official worlds are always in: their French is authored into the fixtures and
 * registered at import. And this is only about the *shelf* — a direct link to a
 * world still opens it, in whatever language it has, because somebody who was
 * handed a link is asking for that world specifically.
 */
/**
 * What this account can buy right now: the five standing packs, plus whichever
 * of the two value-adds it has earned.
 *
 * The value-adds go **first** because they are the better deal and burying a
 * better deal under five worse ones is just a worse shop. Everything after them
 * is the ordinary ladder, unchanged — they are meant to read as exceptions to
 * it, which only works while it stays put.
 *
 * One function, so the authenticated wallet and the public offers list can
 * never disagree about what is on sale.
 */
function ladderFor(options: { firstPurchaseBonusAvailable: boolean; flashExpiresAt: string | null }) {
  const extras = [
    ...(options.firstPurchaseBonusAvailable ? [{ ...FIRST_PURCHASE_OFFER }] : []),
    ...(options.flashExpiresAt ? [{ ...FLASH_OFFER, expiresAt: options.flashExpiresAt }] : []),
  ];
  return [...extras, ...STORE_OFFERS];
}

/**
 * Ask Apple about a Pass that looks lapsed before believing it.
 *
 * A renewal is a new transaction on the same original id, and the client only
 * forwards it while the app is running. A holder whose week rolled over with
 * the app closed would otherwise read as expired until their phone caught up.
 * Only for a recent lapse: a pass that ended a month ago is over.
 */
async function refreshPass(ctx: AppContext, userId: string): Promise<void> {
  const latest = await ctx.wallet.latestSubscription(userId).catch(() => null);
  if (!latest || latest.revokedAt) return;
  const now = Date.now();
  const expires = Date.parse(latest.expiresAt);
  if (expires > now || now - expires > 30 * 24 * 3600 * 1000) return;
  const fresh = await ctx.storeVerifier
    .subscriptionExpiry?.(latest.originalTransactionId, latest.platform)
    .catch(() => null);
  if (!fresh) return;
  await ctx.wallet.recordSubscription({ ...latest, expiresAt: fresh.expiresAt, revokedAt: fresh.revokedAt });
}

/** When a player may make their next story request, or null for now. */
function nextStoryRequestAt(last: string | null): string | null {
  if (!last) return null;
  const next = Date.parse(last) + STORY_REQUEST_COOLDOWN_DAYS * 24 * 3600 * 1000;
  return next > Date.now() ? new Date(next).toISOString() : null;
}

function readableIn(story: StoryVersion, locale: Locale): boolean {
  if (story.official) return true;
  if (story.sourceLocale === locale) return true;
  return hasWorldText(locale, story.id) || hasWorldText(locale, story.storyId);
}

function labelFor(categories: readonly { id: string; label: string }[], id: string): string {
  return categories.find((c) => c.id === id)?.label ?? id;
}

async function continueCardsFor(
  ctx: AppContext,
  user: { userId: string } | null,
): Promise<ContinueCard[]> {
  if (!user) return [];
  const cards: ContinueCard[] = [];
  for (const session of (await ctx.repo.listSessions(user.userId)).slice(0, 5)) {
    const story = await ctx.repo.getStoryVersion(session.storyVersionId);
    const state = await ctx.repo.getState(session.sessionId);
    if (!story || !state || session.status === 'ARCHIVED') continue;
    const turns = await ctx.repo.listTurns(session.sessionId);
    cards.push(toContinueCard(session, story, state, turns));
  }
  return cards;
}

/**
 * The browse vocabulary, for clients that ask at boot.
 *
 * Previously this returned every author tag ordered by frequency: 25 entries
 * for 9 worlds, most of them used exactly once. That is metadata, not a menu.
 */
async function genresFrom(repo: AppContext['repo']): Promise<Array<{ id: string; label: string }>> {
  return availableCategories(await repo.listStories()).map(({ id, label }) => ({ id, label }));
}

const CONTENT_DESCRIPTORS: ContentDescriptor[] = [
  'FANTASY_VIOLENCE',
  'ROMANCE',
  'SUGGESTIVE_THEMES',
  'HORROR',
  'PSYCHOLOGICAL_THEMES',
  'ALCOHOL_REFERENCES',
  'LANGUAGE',
  'PERMANENT_DEATH',
  'MORAL_AMBIGUITY',
];

export interface BuildServerOptions {
  readonly ctx?: AppContext;
  readonly logger?: boolean;
  /**
   * The clock the Discover shelves rotate on. Injected so a spec can pin the
   * day: "the same all day, different tomorrow" is not testable against
   * `Date.now()`.
   */
  readonly now?: () => Date;
}

/**
 * Is the art where this build expects it?
 *
 * Counts world directories and confirms one file that has existed since the
 * first catalogue. Cheap — two directory reads and a stat — and it answers the
 * question that took an afternoon to work out by hand: the API was serving
 * every world's text and none of the new worlds' pictures, and nothing said so.
 */
async function assetHealth(): Promise<{
  root: string;
  worlds: number;
  sentinelPresent: boolean;
}> {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const root = process.env.ASSET_ROOT ?? join(repoRoot, 'infra/seed/assets');
  // The volume holds generated art and the image holds the authored art, so
  // both are searched when they differ. See media-routes.
  const seed = join(repoRoot, 'infra/seed/assets');
  const roots = root === seed ? [root] : [root, seed];

  const worlds = new Set<string>();
  for (const dir of roots) {
    try {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith('story_')) worlds.add(entry.name);
      }
    } catch {
      // A volume that has not been written to yet is not an error.
    }
  }

  let sentinelPresent = false;
  for (const dir of roots) {
    try {
      // Itachi's cover: the oldest asset in the catalogue, so its absence
      // means the art did not ship rather than that one world is behind.
      await stat(join(dir, 'story_itachi/cover.webp'));
      sentinelPresent = true;
      break;
    } catch {
      // Try the next root.
    }
  }

  return { root, worlds: worlds.size, sentinelPresent };
}

export function buildServer(options: BuildServerOptions = {}): FastifyInstance & { ctx: AppContext; hub: TurnStreamHub } {
  const ctx = options.ctx ?? createAppContext();
  const clock = options.now ?? (() => new Date());
  const hub = new TurnStreamHub();
  const app = Fastify({ logger: options.logger ?? false });

  app.addHook('onSend', async (_request, reply, payload) => {
    void reply.header(CONTRACT_HEADER, CONTRACT_VERSION);
    return payload;
  });

  /**
   * Spec §31.7. Keyed on the account where there is one and on the address
   * where there is not, so a signed-out caller cannot spend the budget of
   * everybody behind the same NAT and a signed-in one cannot escape their own
   * by rotating addresses.
   *
   * Deliberately before authentication resolves the profile: verifying a token
   * is cheap, and creating one on first sight is not.
   */
  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/health') || request.url.startsWith('/media')) return;

    const auth = await readAuth(ctx, request);
    const key = auth.kind === 'OK' ? `user:${auth.user.userId}` : `ip:${request.ip}`;
    const rule = RATE_LIMITS[ruleFor(request.method, request.url.split('?')[0] ?? '')];
    const verdict = ctx.rateLimiter.check(`${key}:${ruleFor(request.method, request.url)}`, rule.limit, rule.windowMs);

    void reply.header('x-ratelimit-limit', String(verdict.limit));
    void reply.header('x-ratelimit-remaining', String(verdict.remaining));

    if (!verdict.allowed) {
      void reply.header('retry-after', String(verdict.retryAfterSeconds));
      request.log.warn({ key, url: request.url }, 'rate limited');
      return sendError(
        reply,
        429,
        'RATE_LIMITED',
        verdict.limit === RATE_LIMITS.turn.limit
          ? 'You are playing faster than the world can keep up. Give it a moment.'
          : 'Too many requests. Give it a moment.',
        { retryAfterSeconds: verdict.retryAfterSeconds },
      );
    }
  });

  registerMediaRoutes(app, ctx);
  registerCreateRoutes(app, ctx);

  // --- Health ---

  app.get('/health', async () => {
    const degraded = recentDegradations();
    return {
      ok: true,
      environment: ctx.config.environment,
      // Which narrative runtime is live. Two replay files came back identical
      // because the experiment flag was not actually on in the API process and
      // nothing said so.
      narrative: process.env.PLOTBREAK_NARRATIVE === 'engine' ? 'engine' : 'llm_first',
      storyModel: process.env.PLOTBREAK_STORY_MODEL ?? 'gpt-5.6-terra',
      // The relaunch path always uses the Responses API with an append-only
      // conversation. Reported rather than inferred, because two replay files
      // once came back identical from what were supposed to be different arms.
      conversation: process.env.PLOTBREAK_NARRATIVE === 'engine' ? 'n/a' : 'append-only',
      imageGeneration: process.env.PLOTBREAK_NO_IMAGE_GEN ? 'blocked' : 'premium-only',
      modelProvider: ctx.modelProvider ?? 'rule-based',
      contractVersion: CONTRACT_VERSION,
      persistence: ctx.repo.constructor.name === 'PostgresRepository' ? 'postgres' : 'in-process',
      auth: ctx.auth.name,
      /**
       * Which commit is actually answering.
       *
       * Everything else here was green while production served two worlds
       * with no art and without a fix that had been on main for hours: the
       * host's watch path did not match the commits, so seven pushes deployed
       * nothing and no endpoint could say so. A health check that cannot tell
       * you what it is running can only tell you that something is running.
       *
       * Railway injects these; they are absent locally, which is itself the
       * honest answer to "what is deployed" on a laptop.
       */
      build: {
        commit: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 12) ?? 'local',
        branch: process.env.RAILWAY_GIT_BRANCH ?? null,
        deploymentId: process.env.RAILWAY_DEPLOYMENT_ID ?? null,
      },
      /**
       * Whether the art this build claims to ship is actually on the disk it
       * will serve it from.
       *
       * The failure we hit was silent: every world's text present, every
       * world's pictures missing, and a health check that said ok. One stat
       * of one file that should always exist turns that into a symptom.
       */
      assets: await assetHealth(),
      // "The writing has gone flat" should have an answer here rather than
      // requiring somebody to guess at a provider dashboard.
      modelDegradations: { count: degraded.length, recent: degraded.slice(-5) },
    };
  });

  // --- Bootstrap (§33.1) ---

  app.get('/v1/bootstrap', async (request) => {
    const user = await optionalUser(ctx, request);
    const wallet = user ? await ctx.wallet.getSummary(user.userId) : null;

    return {
      // Flags describe what this build can actually do. `voicePlayback` and
      // `creatorPublishing` were true for features that do not exist, which is
      // the same lie as a button that does nothing — just further upstream.
      featureFlags: {
        coopBeta: false,
        animationBeta: false,
        voicePlayback: false,
        heroImages: true,
        offScreenEvents: false,
        creatorPublishing: false,
        pushNotifications: false,
      },
      qualityTiers: Object.values(QUALITY_TIERS).map((tier) => ({
        id: tier.id,
        label: tier.label,
        costCredits: tier.costCredits,
        promise: tier.promise,
        heroImageEligible: tier.heroImageEligible,
      })),
      defaultQualityTier: DEFAULT_QUALITY_TIER,
      contentDescriptors: CONTENT_DESCRIPTORS,
      genres: await genresFrom(ctx.repo),
      minSupportedAppVersion: '1.0.0',
      maintenance: { active: false, message: null },
      profile: user
        ? {
            userId: user.userId,
            displayName: user.displayName,
            handle: user.handle,
            isGuest: user.isGuest,
            avatarUrl: user.avatarUrl,
            ageVerified: user.ageVerified,
          }
        : null,
      wallet,
    };
  });

  /**
   * The language to answer a catalogue request in.
   *
   * The account setting wins, because it is the player's own decision and it
   * follows them between devices. Failing that, the `accept-language` the app
   * sent — which it now always does, and which is its *resolved* locale rather
   * than a raw device tag.
   *
   * That header used to go through `resolveDeviceLocale`, which returns the
   * default whenever `DEVICE_LOCALE_AUTODETECT` is off. The effect was that a
   * guest could not be French: no account meant no setting, the header was
   * discarded, and a French player browsing before they sign in got English
   * hooks and an English premise under French chrome. The flag is about what
   * the *client* should assume when nobody has chosen. Once a client states a
   * language, discarding it is not caution, it is a bug.
   */
  const interfaceLocale = (
    user: { settings: { locale: Locale | null } } | null,
    request: { headers: Record<string, string | string[] | undefined> },
  ): Locale =>
    resolveLocale(
      user?.settings.locale,
      Array.isArray(request.headers['accept-language'])
        ? request.headers['accept-language'][0]
        : request.headers['accept-language'],
    );

  // --- Discover (§33.2) ---

  app.get<{ Querystring: { tastes?: string; category?: string } }>('/v1/discover', async (request) => {
    // Read once, so every shelf on this page agrees on what day it is.
    const now = clock();
    const user = await optionalUser(ctx, request);
    const tastes = (request.query.tastes ?? '')
      .split(',')
      .map((tag) => tag.trim().toLowerCase())
      .filter(Boolean);
    const category = request.query.category?.trim() || null;

    // The **interface** locale, not any run's. A rail title is chrome and
    // belongs to whoever is looking at the shelf; a run's locale is frozen and
    // belongs to that run. The rails also carry `titleKey`, so a client that
    // knows the catalogue can re-render on a language switch without waiting
    // for this endpoint to be asked again.
    const locale = interfaceLocale(user, request);
    const t = translatorFor(locale);

    // The catalogue in the language the shelf is being read in. A hook and a
    // fantasy label are the two lines that sell a world, and they were English
    // on a French Discover — the first thing a French player sees, and the
    // thing they judge the whole app by.
    const allStories = (await ctx.repo.listStories())
      .filter((story) => readableIn(story, locale))
      .map((story) => localizeStory(story, locale));
    const saved = user ? await ctx.repo.getSaves(user.userId) : [];

    // The browse rail is built from the whole catalog, not from the filtered
    // view — otherwise selecting "Sports" would leave you with only "Sports"
    // to select, and no way back.
    const categories = availableCategories(allStories);

    const stories = category
      ? allStories.filter((story) => categoriesFor(story).includes(category))
      : allStories;

    // One query for every world's signals rather than one per world. This was
    // `for … await getSignals(...)`, so the round trips ran end to end and the
    // response grew a full database round trip for every world added.
    //
    // Fetched before the filter rather than after, because the report count is
    // now part of whether a card appears at all and not just what number is
    // printed on it.
    const visibility = await visibilityContext(
      ctx.repo,
      user?.userId ?? null,
      stories.map((story) => story.storyId),
    );
    const visible = visibleStories(stories, visibility);
    const signalsById = visibility.signals;

    // The social numbers, gathered in three queries for the whole shelf rather
    // than per card. Recent activity (first publish, players and likes in the
    // last 72 hours and 7 days) is one more, in the same round of queries.
    const visibleIds = visible.map((story) => story.storyId);
    const [likeCounts, commentCounts, myLikes, editorial, activity] = await Promise.all([
      ctx.repo.countLikes(visibleIds),
      ctx.repo.countComments(visibleIds),
      user ? ctx.repo.getLikes(user.userId) : Promise.resolve([] as string[]),
      ctx.repo.getEditorial(),
      ctx.repo.getStoryActivity(visibleIds, activityWindows(now)),
    ]);
    const likedByMe = new Set(myLikes);
    const staffPicks = new Set(editorial.filter((e) => e.staffPick).map((e) => e.storyId));

    const entries: RankedEntry[] = visible.map((story) => {
      const signals = signalsById.get(story.storyId) ?? EMPTY_SIGNALS;
      const summary = toStorySummary(story, signals, saved.includes(story.storyId), {
        likes: likeCounts.get(story.storyId) ?? signals.likes,
        comments: commentCounts.get(story.storyId) ?? 0,
        likedByMe: likedByMe.has(story.storyId),
      });
      if (staffPicks.has(story.storyId) && !summary.badges.includes('STAFF_PICK')) {
        summary.badges.push('STAFF_PICK');
      }
      return { summary, signals };
    });

    const ranked = rankStories(entries);
    const rails: DiscoverRail[] = [];

    // What the moving shelves rank on: facts about each world and nothing
    // about who is asking, so they come out the same for everybody reading
    // this language today. The player's own history is applied afterwards.
    const categoriesById = new Map(visible.map((story) => [story.storyId, categoriesFor(story)]));
    const summaryById = new Map(ranked.map((summary) => [summary.storyId, summary]));
    const worlds: ShelfWorld[] = ranked.map((summary) => ({
      storyId: summary.storyId,
      official: summary.official,
      hasCover: summary.coverImage !== null,
      hasBannerArt: (summary.keyArt ?? summary.coverImage) !== null,
      categories: categoriesById.get(summary.storyId) ?? [],
      activity: activity.get(summary.storyId) ?? EMPTY_ACTIVITY,
    }));
    const summariesOf = (ids: readonly string[]): StorySummary[] =>
      ids.flatMap((id) => {
        const summary = summaryById.get(id);
        return summary ? [summary] : [];
      });

    // A page is not a template to be filled. With nine worlds, four rails of
    // the same nine worlds is not abundance, it is the same shelf repeated —
    // so each rail below only appears when it has something the others do not,
    // and a filtered view collapses to a single honest grid.
    const enough = (n: number): boolean => ranked.length >= n;

    if (category) {
      const label = categories.find((c) => c.id === category)?.label ?? category;
      if (ranked.length > 0) {
        // No key: the title is a category label from the catalog, which is
        // authored data rather than interface copy. It is translated with the
        // world it belongs to, not with the app.
        rails.push({
          id: 'category',
          title: label,
          titleKey: null,
          kind: 'GENRE',
          subtitle: null,
          subtitleKey: null,
          subtitleParams: null,
          stories: ranked,
        });
      }
      return { rails, continueCards: await continueCardsFor(ctx, user), categories, activeCategory: category };
    }

    // Six featured worlds, in the order an editor chose.
    //
    // `story_editorial.featured_rank` decides this, not the ranking — a shop
    // window is curated for range (a tragedy, an arena, a romance, a horror) and
    // "the six most liked" would put six of the same thing in it. Anything
    // without a rank falls in behind by rank order, so the rotation is full even
    // before anybody has curated it.
    const featuredRank = new Map(
      editorial.filter((e) => e.featuredRank !== null).map((e) => [e.storyId, e.featuredRank!]),
    );
    //
    // Every other slot goes to a fresh world (published in the last three
    // weeks, with art wide enough for the banner), rotated daily, so a release
    // is on the first screen and not only in the New row.
    const freshIds = new Set(freshWorlds(worlds, now));
    const editorialOrder = [...ranked]
      .sort((a, b) => (featuredRank.get(a.storyId) ?? 999) - (featuredRank.get(b.storyId) ?? 999))
      .map((summary) => summary.storyId)
      .filter((id) => !freshIds.has(id));
    const freshBanners = freshWorlds(
      worlds.filter((world) => world.hasBannerArt),
      now,
      ':hero',
    );
    const featured = summariesOf(interleave(editorialOrder, freshBanners, 1).slice(0, 6));
    if (featured.length > 0) {
      rails.push({
        id: 'hero',
        title: t('rail.featured'),
        titleKey: 'rail.featured',
        kind: 'HERO',
        subtitle: null,
        subtitleKey: null,
        subtitleParams: null,
        stories: featured,
      });
    }

    // Tastes the onboarding actually collected, spent on the one rail that
    // claims to use them. Without a match this rail is absent rather than
    // silently becoming a second copy of Trending under a personal-sounding name.
    //
    // Matched against categories, not raw tags, so the words the onboarding
    // asked in are the words the browse rail uses and the words search
    // understands. One vocabulary the player can learn once.
    const matched = (summary: (typeof ranked)[number]): string[] => {
      const story = allStories.find((s) => s.storyId === summary.storyId);
      if (!story) return [];
      return categoriesFor(story)
        .filter((id) => tastes.includes(id) || tastes.includes(labelFor(categories, id).toLowerCase()))
        .map((id) => labelFor(categories, id));
    };

    const forYou =
      tastes.length > 0
        ? [...ranked].filter((s) => matched(s).length > 0).sort((a, b) => matched(b).length - matched(a).length)
        : [];

    if (forYou.length > 1) {
      const because = [...new Set(forYou.flatMap(matched))].slice(0, 3);
      // `Intl.ListFormat`, not `join(', ')`: French is `un, deux et trois`
      // with no Oxford comma, and the joiner is part of the sentence.
      const tags = formatList(because, locale);
      rails.push({
        id: 'for_you',
        title: t('rail.for_you'),
        titleKey: 'rail.for_you',
        kind: 'FOR_YOU',
        subtitle: t('rail.for_you_because', { tags }),
        subtitleKey: 'rail.for_you_because',
        subtitleParams: { tags },
        // Fresh matches alternate with proven ones instead of trailing them.
        stories: summariesOf(
          interleave(
            forYou.map((s) => s.storyId).filter((id) => !freshIds.has(id)),
            freshWorlds(worlds, now, ':for_you').filter((id) => forYou.some((s) => s.storyId === id)),
            1,
          ),
        ),
      });
    }

    // Trending is only a claim worth making when there is real play behind it.
    const played = ranked.filter((s) => s.runs > 0);
    if (played.length >= 3) {
      const momentum = new Map(
        played.map((story) => [
          story.storyId,
          trendingScore({
            recentPlays: signalsById.get(story.storyId)?.runs ?? 0,
            recentLikes: 0,
          }),
        ]),
      );
      rails.push({
        id: 'trending',
        title: t('rail.trending'),
        titleKey: 'rail.trending',
        kind: 'TRENDING',
        subtitle: null,
        subtitleKey: null,
        subtitleParams: null,
        stories: rankTrending(played, momentum),
      });
    }

    // Top Ranked is the like count, and the rail carries its own order so the
    // number on the card and the rank beside it can never disagree.
    if (enough(4)) {
      rails.push({
        id: 'top_ranked',
        title: t('rail.top_ranked'),
        titleKey: 'rail.top_ranked',
        kind: 'TOP_RANKED',
        subtitle: null,
        subtitleKey: null,
        subtitleParams: null,
        stories: rankTopRanked(ranked, new Map(ranked.map((s) => [s.storyId, s.likes]))).slice(0, 10),
      });
    }

    // Newest first, by when each world was first published. See `newestFirst`.
    const newest = summariesOf(newestFirst(worlds, utcDay(now)).slice(0, NEW_LIMIT));
    if (enough(6) && newest.length >= 2) {
      rails.push({
        id: 'new',
        title: t('rail.new'),
        titleKey: 'rail.new',
        kind: 'NEW',
        subtitle: null,
        subtitleKey: null,
        subtitleParams: null,
        stories: newest,
      });
    }

    // Genre rows, each alternating proven and fresh worlds in that genre.
    // Old clients draw any rail that is not HERO as a horizontal row, so these
    // need nothing new from the app. The title is a catalog label (authored
    // data), so no key, as for the filtered `category` rail.
    if (enough(30)) {
      for (const row of genreRails(worlds, ranked.map((s) => s.storyId), now)) {
        rails.push({
          id: `genre_${row.category}`,
          title: labelFor(categories, row.category),
          titleKey: null,
          kind: 'GENRE',
          subtitle: null,
          subtitleKey: null,
          subtitleParams: null,
          stories: summariesOf(row.storyIds),
        });
      }
    }

    // Everything, always, as the floor of the page — a grid rather than
    // another horizontal rail, so the catalog is browsable rather than
    // sampled. This is the rail that makes the page feel like a catalog.
    // Fresh worlds alternate with ranked ones; ranked alone sank every new
    // world (no plays, no likes yet) to the bottom of the grid.
    rails.push({
      id: 'all',
      title: t('rail.all'),
      titleKey: 'rail.all',
      kind: 'GENRE',
      subtitle: null,
      subtitleKey: null,
      subtitleParams: null,
      stories: summariesOf(
        interleave(
          ranked.map((s) => s.storyId).filter((id) => !freshIds.has(id)),
          freshWorlds(worlds, now, ':all'),
          1,
        ),
      ),
    });

    return { rails, continueCards: await continueCardsFor(ctx, user), categories, activeCategory: null };
  });

  app.get<{ Querystring: { q?: string; category?: string } }>('/v1/search', async (request) => {
    const user = await optionalUser(ctx, request);
    const saved = user ? await ctx.repo.getSaves(user.userId) : [];
    const query = (request.query.q ?? '').trim();
    const category = request.query.category?.trim() || null;

    // Deliberately not filtered by the hide list: hiding is about what gets
    // recommended, and a player typing a story's name is asking for that
    // story, not being offered it.
    // The catalogue in the language being searched, and searched in it too.
    //
    // Discover localized and this did not, so a French player got French hooks
    // on the shelf and English ones the moment they opened search — the same
    // twenty-three worlds, described twice, in two languages. Localizing before
    // `searchCatalog` rather than after also means a French premise is matched
    // in French; titles and author tags stay English because they are Tier C,
    // so searching either language still finds a world.
    const locale = interfaceLocale(user, request);
    let stories = (await ctx.repo.listStories())
      .filter((story) => readableIn(story, locale))
      .map((story) => localizeStory(story, locale));
    if (category) stories = stories.filter((story) => categoriesFor(story).includes(category));

    // Blocking and reporting *are* applied here, unlike hiding. Hiding is a
    // statement about recommendations; blocking somebody is a statement about
    // them, and content a room full of people has reported should not be
    // reachable by typing its name either.
    const searchVisibility = await visibilityContext(
      {
        // Bound explicitly rather than spread: the repository is a class, so
        // `{...repo}` copies its fields and none of its methods, and every
        // call through it came back undefined.
        listBlocks: (id) => ctx.repo.listBlocks(id),
        getSignalsFor: (ids) => ctx.repo.getSignalsFor(ids),
        getHidden: async () => [],
      },
      user?.userId ?? null,
      stories.map((story) => story.storyId),
    );
    stories = visibleStories(stories, searchVisibility);

    // Spec §7.5 — title, creator, tags, premise, character names, mechanics.
    // Scored and token-based rather than one substring test over a joined
    // blob, so "magic school" reaches a world tagged "Magic academy" and
    // "basketball" reaches one tagged Sports whose premise never says the word.
    const hits = searchCatalog(stories, query);
    const order = new Map(hits.map((hit, index) => [hit.storyId, index]));

    const matched = stories.filter((story) => order.has(story.storyId));
    const searchSignals = await ctx.repo.getSignalsFor(matched.map((story) => story.storyId));

    const results: RankedEntry[] = matched.map((story) => {
      const signals = searchSignals.get(story.storyId) ?? EMPTY_SIGNALS;
      return { summary: toStorySummary(story, signals, saved.includes(story.storyId)), signals };
    });

    // An empty query is a browse, so it ranks by the catalog's own signals. A
    // real query ranks by how well it matched, which the signals must not
    // override — the most popular world is not the answer to "pirates".
    const ranked =
      query.length === 0
        ? rankStories(results)
        : results
            .map((entry) => entry.summary)
            .sort((a, b) => (order.get(a.storyId) ?? 0) - (order.get(b.storyId) ?? 0));

    // The Characters tab, over the same localized, readable, visible list, so a
    // blocked creator's cast is as unreachable as their stories. Ties break in
    // the order the stories are shown: ranked for a browse, matched otherwise.
    const byId = new Map(stories.map((story) => [story.storyId, story]));
    const shown = ranked.map((summary) => byId.get(summary.storyId)).filter((s): s is StoryVersion => !!s);
    const rest = stories.filter((story) => !order.has(story.storyId));
    const characters = searchCharacters(query.length === 0 ? shown : [...shown, ...rest], query);

    return { results: ranked, characters };
  });

  app.get<{ Params: { storyId: string } }>('/v1/stories/:storyId', async (request, reply) => {
    const rawStory = await ctx.repo.getStoryByStoryId(request.params.storyId);
    if (!rawStory) return sendError(reply, 404, 'NOT_FOUND', 'That world does not exist.');

    const user = await optionalUser(ctx, request);
    // Read in the language of whoever is looking, not of any run they have.
    const story = localizeStory(rawStory, interfaceLocale(user, request));
    const saved = user ? await ctx.repo.getSaves(user.userId) : [];
    const signals = await ctx.repo.getSignals(story.storyId);

    // "Hide this from my recommendations" has to mean everywhere a
    // recommendation appears, not only the Discover rails. A story the player
    // just reported and hid was still being offered two taps later. The same
    // now goes for a creator they blocked.
    //
    // Opening one world walked the whole catalogue a query at a time to build
    // the related strip underneath it, which is why tapping a card felt slow
    // in a way that had nothing to do with the card.
    const candidates = (await ctx.repo.listStories()).filter(
      (other) => other.storyId !== story.storyId,
    );
    const relatedVisibility = await visibilityContext(
      ctx.repo,
      user?.userId ?? null,
      candidates.map((other) => other.storyId),
    );
    const others = visibleStories(candidates, relatedVisibility);
    const relatedSignals = relatedVisibility.signals;

    const related: StorySummary[] = others.map((other) =>
      toStorySummary(other, relatedSignals.get(other.storyId) ?? EMPTY_SIGNALS, saved.includes(other.storyId)),
    );

    // Every run of this world, newest first. Replayability is the product, so
    // a world played once is not a world finished with — the screen offers
    // Continue *and* New session, and this is the list underneath them.
    const mine = user
      ? (await ctx.repo.listSessions(user.userId))
          .filter((s) => s.storyId === story.storyId)
          .sort((a, b) => b.lastPlayedAt.localeCompare(a.lastPlayedAt))
      : [];
    const activeSession = mine.find((s) => s.status === 'ACTIVE');

    const sessions = [];
    for (const session of mine.slice(0, 10)) {
      const turns = await ctx.repo.listTurns(session.sessionId);
      // The state as of the last committed turn, for "where they left off".
      const snapshot = await ctx.repo
        .getStateSnapshot(session.sessionId, Math.max(0, turns.length - 1))
        .catch(() => null);
      const locationId = snapshot?.player.locationId;
      sessions.push({
        sessionId: session.sessionId,
        turnCount: turns.length,
        status: session.status,
        lastPlayedAt: session.lastPlayedAt,
        locationName: story.locations.find((l) => l.id === locationId)?.name ?? null,
      });
    }

    await ctx.repo.bumpSignal(story.storyId, 'impressions', 1);

    const [detailLikes, detailComments, myLikeIds] = await Promise.all([
      ctx.repo.countLikes([story.storyId]),
      ctx.repo.countComments([story.storyId]),
      user ? ctx.repo.getLikes(user.userId) : Promise.resolve([] as string[]),
    ]);

    return toStoryDetail(
      story,
      signals,
      saved.includes(story.storyId),
      related.slice(0, 6),
      activeSession?.sessionId ?? null,
      sessions,
      {
        likes: detailLikes.get(story.storyId) ?? signals.likes,
        comments: detailComments.get(story.storyId) ?? 0,
        likedByMe: myLikeIds.includes(story.storyId),
      },
    );
  });

  app.post<{ Params: { storyId: string } }>('/v1/stories/:storyId/save', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    await ctx.repo.setSaved(user.userId, request.params.storyId, true);
    await ctx.repo.bumpSignal(request.params.storyId, 'saves', 1);
    tracker(ctx, request, user).track('story_saved', { storyId: request.params.storyId, saved: true });
    return { saved: true };
  });

  app.delete<{ Params: { storyId: string } }>('/v1/stories/:storyId/save', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    await ctx.repo.setSaved(user.userId, request.params.storyId, false);
    await ctx.repo.bumpSignal(request.params.storyId, 'saves', -1);
    // The unsave is the same event with the flag flipped, not a second name.
    // Two names would make "how many saves are there" a subtraction nobody
    // remembers to do.
    tracker(ctx, request, user).track('story_saved', { storyId: request.params.storyId, saved: false });
    return { saved: false };
  });

  /**
   * Like, and mean it.
   *
   * This used to bump `story_signals.likes` and return `{liked:true}` without
   * writing anything down, so the number counted taps rather than people,
   * tapping twice counted twice, and unliking was not expressible. The row is
   * the like; the counter is derived.
   */
  app.post<{ Params: { storyId: string } }>('/v1/stories/:storyId/like', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    await ctx.repo.setLiked(user.userId, request.params.storyId, true);
    const counts = await ctx.repo.countLikes([request.params.storyId]);
    return { liked: true, likes: counts.get(request.params.storyId) ?? 0 };
  });

  app.delete<{ Params: { storyId: string } }>('/v1/stories/:storyId/like', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    await ctx.repo.setLiked(user.userId, request.params.storyId, false);
    const counts = await ctx.repo.countLikes([request.params.storyId]);
    return { liked: false, likes: counts.get(request.params.storyId) ?? 0 };
  });

  // --- Comments ------------------------------------------------------------

  /** Anyone may read. Only signed-in people may post. */
  app.get<{ Params: { storyId: string }; Querystring: { sort?: string } }>(
    '/v1/stories/:storyId/comments',
    async (request) => {
      const sort = request.query.sort === 'NEW' ? 'NEW' : 'TOP';
      const user = await optionalUser(ctx, request);
      const all = await ctx.repo.listComments(request.params.storyId, sort, 100);
      const liked = user ? new Set(await ctx.repo.likedCommentIds(user.userId, request.params.storyId)) : new Set<string>();

      /**
       * Blocking somebody now hides them.
       *
       * `listBlocks` existed, and its only caller was the route that returns
       * the list — so blocking a person changed nothing you could see, which
       * is the opposite of what the word means and what Guideline 1.2 asks a
       * UGC app to provide.
       */
      const blocked = user ? new Set(await ctx.repo.listBlocks(user.userId)) : new Set<string>();
      const comments = blocked.size === 0 ? all : all.filter((c) => !c.userId || !blocked.has(c.userId));

      return {
        sort,
        comments: comments.map((c) => ({
          commentId: c.commentId,
          authorName: c.authorName,
          body: c.body,
          spoiler: c.spoiler,
          likes: c.likes,
          createdAt: c.createdAt,
          likedByMe: liked.has(c.commentId),
          // Only your own comment offers a delete control.
          mine: !!user && c.userId === user.userId,
        })),
      };
    },
  );

  /** How many a person may post in an hour before we ask them to slow down. */
  const COMMENTS_PER_HOUR = 10;

  app.post<{ Params: { storyId: string }; Body: { body?: string; spoiler?: boolean } }>(
    '/v1/stories/:storyId/comments',
    async (request, reply) => {
      const user = await requireUser(ctx, request, reply);
      if (!user) return reply;

      const body = (request.body?.body ?? '').trim();
      if (body.length === 0 || body.length > 1000) {
        return sendError(reply, 400, 'INVALID_REQUEST', 'A comment is between 1 and 1000 characters.');
      }

      const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
      if ((await ctx.repo.countRecentComments(user.userId, hourAgo)) >= COMMENTS_PER_HOUR) {
        return sendError(reply, 429, 'RATE_LIMITED', 'That is a lot of comments in an hour. Try again shortly.');
      }

      /**
       * The same moderator every turn already passes through.
       *
       * Comments were the one player-authored text in the app that reached
       * other people unfiltered — the turn pipeline has been checking input
       * since it was written, and this route simply never called it. Guideline
       * 1.2 asks a UGC app for a method of filtering objectionable content;
       * this is that method, and it was already here.
       */
      const verdict = await ctx.moderator.check(body);
      if (verdict.flagged) {
        request.log.warn(
          { userId: user.userId, categories: verdict.categories },
          'comment blocked by moderation',
        );
        return sendError(
          reply,
          422,
          'CONTENT_BLOCKED',
          verdict.playerFacingMessage ?? 'That comment cannot be posted.',
        );
      }

      const comment = {
        commentId: `cmt_${randomUUID()}`,
        storyId: request.params.storyId,
        userId: user.userId,
        authorName: user.displayName,
        body,
        kind: 'USER' as const,
        spoiler: Boolean(request.body?.spoiler),
        likes: 0,
        createdAt: new Date().toISOString(),
      };
      await ctx.repo.addComment(comment);
      return reply.code(201).send({ commentId: comment.commentId });
    },
  );

  // --- Badges --------------------------------------------------------------

  /**
   * Gathers what the badges need to count, from what already exists.
   *
   * Derived rather than incremented: counters bumped from a dozen places in the
   * turn pipeline drift the first time one is missed, and then somebody who
   * played fifty turns is told they played forty-eight.
   */
  const playerRecord = async (userId: string): Promise<PlayerRecord> => {
    const sessions = await ctx.repo.listSessions(userId);
    const runs: { storyId: string; turns: number }[] = [];
    const days = new Set<string>();
    let endings = 0;
    let freeformed = false;
    let returned = false;
    let apexTurns = 0;

    for (const session of sessions) {
      const turns = await ctx.repo.listTurns(session.sessionId);
      runs.push({ storyId: session.storyId, turns: turns.length });
      days.add(session.lastPlayedAt.slice(0, 10));
      days.add(session.createdAt.slice(0, 10));
      if (session.createdAt.slice(0, 10) !== session.lastPlayedAt.slice(0, 10)) returned = true;
      if (session.status === 'COMPLETED') endings += 1;
      // Read off the turn rather than the session: a run is played at whatever
      // tier each turn was sent at, and somebody who spent on ten of them in a
      // Quick run has still spent on ten of them.
      apexTurns += turns.filter((turn) => turn.qualityTier === 'APEX').length;
      // A turn the player typed rather than tapped.
      //
      // Derived, because nothing records which it was: a turn is freeform when
      // its action text is not one of the cards the *previous* turn offered.
      // Imperfect at the edges — somebody could retype a card word for word —
      // and right for every real case, which beats adding a column to a table
      // that is append-only.
      const ordered = [...turns].sort((a, b) => a.turnIndex - b.turnIndex);
      for (const [index, turn] of ordered.entries()) {
        const offered = (ordered[index - 1]?.suggestions ?? []).map((sug) => sug.text);
        if (turn.actionText && !offered.includes(turn.actionText)) freeformed = true;
      }
    }

    const genres = new Set<string>();
    for (const storyId of new Set(runs.map((r) => r.storyId))) {
      const story = await ctx.repo.getStoryByStoryId(storyId);
      for (const tag of story?.tags ?? []) genres.add(tag.toLowerCase());
    }

    return {
      runs,
      genresPlayed: genres.size,
      daysPlayed: days.size,
      endingsReached: endings,
      // Needs a catalogue-wide ending histogram we do not collect yet, so it
      // stays honestly at zero rather than being faked from something adjacent.
      rareEndings: 0,
      hasFreeformed: freeformed,
      hasReturned: returned,
      apexTurns,
      relics: relicsEnabledFor(userId)
        ? [...new Set((await ctx.repo.getRelicRolls(userId)).map((r) => r.relicId).filter((id): id is string => !!id))]
            .map((id) => RELICS.find((r) => r.id === id))
            .filter((r): r is (typeof RELICS)[number] => !!r)
            .map((r) => ({ relicId: r.id, storyId: r.storyId, rarity: r.rarity }))
        : [],
    };
  };

  /**
   * The relic vault: every relic, owned or locked, rarest first. 404 while the
   * feature is off for this player, which is how the client knows to hide it.
   */
  app.get('/v1/relics', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    if (!relicsEnabledFor(user.userId)) return sendError(reply, 404, 'NOT_FOUND', 'Relics are not available yet.');
    if (ctx.config.environment === 'dev') console.info(JSON.stringify({ event: 'relics.viewed', userId: user.userId }));
    const storyIds = [...new Set(RELICS.map((r) => r.storyId))];
    const titles = new Map<string, string>();
    for (const storyId of storyIds) {
      const story = await ctx.repo.getStoryByStoryId(storyId);
      if (story) titles.set(storyId, story.title);
    }
    return buildCollection(await ctx.repo.getRelicRolls(user.userId), titles);
  });

  // Development only: put relics straight into the caller's vault, so the
  // unlocked art can be looked at without playing to every moment.
  if (ctx.config.environment === 'dev') {
    app.post<{ Body: { relicIds?: string[]; userId?: string } }>('/v1/dev/relics/grant', async (request, reply) => {
      const caller = await requireUser(ctx, request, reply);
      if (!caller) return reply;
      // A user id may be named, so a test device can be filled from a terminal.
      const user = { userId: request.body?.userId ?? caller.userId };
      const ids = request.body?.relicIds ?? [];
      for (const relicId of ids) {
        const relic = RELICS.find((r) => r.id === relicId);
        if (!relic) continue;
        await ctx.repo.recordRelicRoll({
          userId: user.userId,
          sessionId: `dev_${randomUUID()}`,
          storyId: relic.storyId,
          momentId: relic.momentId,
          relicId: relic.id,
          turnIndex: 0,
          rolledAt: new Date().toISOString(),
        });
      }
      return { granted: ids.length };
    });
  }

  // --- The Tower (docs/tower.md) ------------------------------------------
  // A daily mini game that pays credits. 404 while it is off for this player,
  // which is how the app knows to hide the card.
  const tower = new TowerService(ctx.repo, ctx.wallet);
  const towerFail = (reply: Parameters<typeof sendError>[0], error: unknown) => {
    if (error instanceof InsufficientCreditsError) {
      return sendError(reply, 402, 'INSUFFICIENT_CREDITS', `You need ${error.required} credits to climb today.`, {
        required: error.required, balance: error.balance, shortfall: error.shortfall,
      });
    }
    if (error instanceof TowerError) {
      const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'NOT_TODAY' || error.code === 'NO_REVIVE' ? 409 : error.code === 'NOT_OWNED' ? 403 : 400;
      return sendError(reply, status, error.code, error.message);
    }
    throw error;
  };

  app.get('/v1/tower', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    if (!towerEnabledFor(user.userId)) return sendError(reply, 404, 'NOT_FOUND', 'The Tower is not open yet.');
    return tower.status(user.userId, request.headers['x-timezone']);
  });

  app.post('/v1/tower/revive', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    if (!towerEnabledFor(user.userId)) return sendError(reply, 404, 'NOT_FOUND', 'The Tower is not open yet.');
    try {
      return await tower.revive(user.userId, request.headers['x-timezone']);
    } catch (error) {
      return towerFail(reply, error);
    }
  });

  app.post('/v1/tower/start', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    if (!towerEnabledFor(user.userId)) return sendError(reply, 404, 'NOT_FOUND', 'The Tower is not open yet.');
    try {
      const raw = request.headers['x-app-version'];
      const started = await tower.start(user.userId, (Array.isArray(raw) ? raw[0] : raw) ?? null, request.headers['x-timezone']);
      tracker(ctx, request, user).track('tower_started', { runId: started.runId, fee: started.fee, resumed: started.resumed });
      return started;
    } catch (error) {
      return towerFail(reply, error);
    }
  });

  app.post<{ Body: { floor?: number } }>('/v1/tower/practice', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    if (!towerEnabledFor(user.userId)) return sendError(reply, 404, 'NOT_FOUND', 'The Tower is not open yet.');
    try {
      const raw = request.headers['x-app-version'];
      const started = await tower.startPractice(user.userId, (Array.isArray(raw) ? raw[0] : raw) ?? null, Number(request.body?.floor ?? 1), request.headers['x-timezone']);
      tracker(ctx, request, user).track('tower_started', { runId: started.runId, fee: 0, resumed: false });
      return started;
    } catch (error) {
      return towerFail(reply, error);
    }
  });

  app.post<{ Params: { characterId: string } }>('/v1/tower/characters/:characterId/buy', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    if (!towerEnabledFor(user.userId)) return sendError(reply, 404, 'NOT_FOUND', 'The Tower is not open yet.');
    try {
      const bought = await tower.buyCharacter(user.userId, request.params.characterId);
      tracker(ctx, request, user).track('tower_character_bought', { characterId: request.params.characterId, price: CHARACTERS_BY_ID[request.params.characterId]?.price ?? 0 });
      return bought;
    } catch (error) {
      return towerFail(reply, error);
    }
  });

  app.post<{ Params: { characterId: string } }>('/v1/tower/characters/:characterId/select', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    try {
      return await tower.selectCharacter(user.userId, request.params.characterId);
    } catch (error) {
      return towerFail(reply, error);
    }
  });

  app.post<{ Body: { runId?: string; inputs?: unknown; floor?: number } }>('/v1/tower/checkpoint', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    try {
      await tower.checkpoint(user.userId, String(request.body?.runId ?? ''), request.body?.inputs ?? [], Number(request.body?.floor ?? 1));
      return { ok: true };
    } catch (error) {
      return towerFail(reply, error);
    }
  });

  app.post<{ Body: { runId?: string; inputs?: unknown; realMs?: number } }>('/v1/tower/finish', { bodyLimit: 2 * 1024 * 1024 }, async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    try {
      const runId = String(request.body?.runId ?? '');
      const done = await tower.finish(user.userId, runId, request.body?.inputs ?? [], Number(request.body?.realMs ?? 0));
      tracker(ctx, request, user).track('tower_settled', { runId, fellOn: done.fellOn, cleared: done.cleared, reward: done.reward, abandoned: false, practice: done.practice, streak: done.streak });
      return done;
    } catch (error) {
      return towerFail(reply, error);
    }
  });

  app.get('/v1/badges', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    const { progress, newlyUnlocked } = await syncBadges(ctx.repo, user.userId, await playerRecord(user.userId));
    return {
      badges: BADGES.filter(
        (badge) =>
          !badge.feature ||
          (relicsEnabledFor(user.userId) && clientShowsRelics(request.headers['x-app-version'])),
      ).map((badge) => {
        const row = progress.find((p) => p.badgeId === badge.id);
        const unlocked = !!row?.unlockedAt;
        return {
          ...badge,
          // A secret badge shows as a locked mystery until it is earned.
          title: badge.secret && !unlocked ? '???' : badge.title,
          description: badge.secret && !unlocked ? 'Some endings are harder to find than others.' : badge.description,
          progress: row?.progress ?? 0,
          unlockedAt: row?.unlockedAt ?? null,
          claimedAt: row?.claimedAt ?? null,
        };
      }),
      newlyUnlocked: newlyUnlocked.map((b) => b.id),
    };
  });

  app.post<{ Params: { badgeId: string } }>('/v1/badges/:badgeId/claim', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    const badge = BADGES_BY_ID.get(request.params.badgeId);
    if (!badge) return sendError(reply, 404, 'NOT_FOUND', 'No such badge.');

    // Recompute first, so a badge earned seconds ago can be claimed without the
    // player having to open the screen twice.
    await syncBadges(ctx.repo, user.userId, await playerRecord(user.userId));

    const claimed = await ctx.repo.claimBadge(user.userId, badge.id, new Date().toISOString());
    if (!claimed) {
      return sendError(reply, 409, 'ALREADY_CLAIMED', 'That reward has already been collected.');
    }
    // The ledger is the only place credits move, and the idempotency key is the
    // badge itself — so even if this route is somehow called twice, the grant
    // cannot land twice.
    await ctx.wallet.grant(user.userId, 'PROMO_GRANT', badge.creditReward, `badge:${user.userId}:${badge.id}`);
    tracker(ctx, request, user).track('badge_claimed', { badgeId: badge.id, creditReward: badge.creditReward });
    const balance = await ctx.wallet.getBalance(user.userId);
    return { claimed: true, credited: badge.creditReward, balance };
  });

  // The Discord quest's code (docs/discord-quest.md). Made on first ask and
  // stable after, so the code a player copied last week still works.
  app.get('/v1/community/discord', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    let row;
    try {
      row = await ctx.repo.getOrCreateDiscordCode(user.userId, newDiscordCode());
    } catch {
      // A fresh code collided with somebody else's. One retry makes that a
      // one-in-a-billion-squared event.
      row = await ctx.repo.getOrCreateDiscordCode(user.userId, newDiscordCode());
    }
    return { code: row.code, linked: row.discordUserId !== null };
  });

  app.delete<{ Params: { commentId: string } }>('/v1/comments/:commentId', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    const deleted = await ctx.repo.deleteComment(request.params.commentId, user.userId);
    if (!deleted) return sendError(reply, 404, 'NOT_FOUND', 'That comment is not yours to delete.');
    return { deleted: true };
  });

  app.post<{ Params: { commentId: string } }>('/v1/comments/:commentId/like', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    await ctx.repo.setCommentLiked(user.userId, request.params.commentId, true);
    return { liked: true };
  });

  app.delete<{ Params: { commentId: string } }>('/v1/comments/:commentId/like', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    await ctx.repo.setCommentLiked(user.userId, request.params.commentId, false);
    return { liked: false };
  });

  app.post<{ Params: { commentId: string }; Body: { reason?: string } }>(
    '/v1/comments/:commentId/report',
    async (request, reply) => {
      const user = await requireUser(ctx, request, reply);
      if (!user) return reply;
      const hidden = await ctx.repo.reportComment(
        `crp_${randomUUID()}`,
        request.params.commentId,
        user.userId,
        (request.body?.reason ?? 'UNSPECIFIED').slice(0, 200),
      );
      // `hidden` when this report was the one that crossed the threshold. The
      // client says "thanks, we've taken it down" instead of "thanks, we'll
      // look into it" — which is both truer and the difference between a
      // report button people keep using and one they decide is decorative.
      return { reported: true, hidden };
    },
  );

  app.post<{ Params: { storyId: string } }>('/v1/stories/:storyId/hide', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    await ctx.repo.setHidden(user.userId, request.params.storyId, true);
    await ctx.repo.bumpSignal(request.params.storyId, 'hides', 1);
    // §37.4 — the tags, not just the id. "Which story gets hidden" is a
    // curation question; "which kind of story gets hidden" is the one that
    // changes what we commission. Worth one extra read on a rare action.
    const hiddenStory = await ctx.repo.getStoryByStoryId(request.params.storyId);
    tracker(ctx, request, user).track('story_hidden', {
      storyId: request.params.storyId,
      tags: hiddenStory?.tags ?? [],
    });
    return { hidden: true };
  });

  // --- Sessions (§33.3) ---

  app.post<{ Params: { storyId: string } }>('/v1/stories/:storyId/sessions', async (request, reply) => {
    const user = await resolveUser(ctx, request);
    if (!user) return sendError(reply, 401, 'UNAUTHENTICATED', 'We could not confirm who you are. Check your connection and try again.');

    let story = await ctx.repo.getStoryByStoryId(request.params.storyId);
    if (!story) return sendError(reply, 404, 'NOT_FOUND', 'That world does not exist.');

    const parsed = CreateSessionRequest.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'INVALID_REQUEST', 'Character setup is incomplete.', {
        issues: parsed.error.issues,
      });
    }

    // An archetype the world does not have used to be accepted silently, and
    // `createInitialState` then built a character with no proficiencies at all
    // — every skill zero, no starting ability, no standing. The run looked
    // normal and was quietly crippled, which is the worst kind of wrong: a
    // typo in a client produces a bad game rather than an error.
    const chosen = parsed.data.identity.archetypeId;
    if (chosen !== null && !story.archetypes.some((a) => a.id === chosen)) {
      return sendError(reply, 400, 'INVALID_REQUEST', 'That is not one of this world’s backgrounds.', {
        archetypeId: chosen,
        available: story.archetypes.map((a) => a.id),
      });
    }

    // The world in the language this run will be played in.
    //
    // `composeStory` localizes every *turn*, but the opening beat and its cards
    // are authored and written here, before a turn exists — so a French run
    // would have opened on five paragraphs of English and three English cards,
    // which is the first thing a French player would ever see.
    story = localizeStory(story, parsed.data.locale ?? 'en');

    const sessionId = `sess_${crypto.randomUUID()}`;

    // Spec §9.4 — a background the player wrote gets read properly.
    //
    // The engine's deterministic derivation is good where a world's
    // affordances use plain language and poor against evocative prose, so the
    // model reads it here — once, at character creation, which is the cheapest
    // place a model call can happen. It chooses which skills; the budget comes
    // from the world's own archetypes and is enforced, so freeform is exactly
    // as strong as a preset and never stronger. Falls back to the engine's
    // version when there is no gateway or the call fails.
    let identity = parsed.data.identity;
    const written = identity.advanced.customArchetype?.trim();
    if (identity.archetypeId === null && written && ctx.modelGateway) {
      const derived = await deriveCustomBuildWithModel(ctx.modelGateway, story, written).catch(() => null);
      if (derived) {
        story = { ...story, archetypes: [...story.archetypes, derived] };
        identity = { ...identity, archetypeId: derived.id };
      }
    }

    // The resolution chain, applied once and then frozen into the state
    // (`LOCALIZATION_ARCHITECTURE.md` §1). Explicit request first, then the
    // player's saved setting, then what the browser or device asked for in
    // `Accept-Language`, then English.
    //
    // Deliberately **not** resolved per request. A run whose language could
    // move would end up with a transcript that switches halfway down, and that
    // is unrecoverable: the memory facts, the authored canon corrections and
    // the prose are all already in the other language by then.
    const locale = resolveLocale(
      // What the client asked for — already the player's explicit choice where
      // they have made one.
      parsed.data.locale,
      // The saved choice, which is null until they make one.
      user.settings.locale,
      // The device, but only once French is real enough to hand someone
      // unasked. `resolveDeviceLocale` returns `en` while that flag is off.
      resolveDeviceLocale(request.headers['accept-language']),
    );

    const state = createInitialState({ sessionId, story, identity, locale });

    const record: SessionRecord = {
      sessionId,
      userId: user.userId,
      storyId: story.storyId,
      // Spec §35.3 — the session pins the version it started on and stays there.
      storyVersionId: story.id,
      displayName: parsed.data.identity.displayName,
      status: 'ACTIVE',
      createdAt: new Date().toISOString(),
      lastPlayedAt: new Date().toISOString(),
      // Server-generated, never sent to the client. Turn seeds derive from it.
      sessionSeed: sha256Hex(`${sessionId}:${crypto.randomUUID()}`),
      forkedFromSessionId: null,
      forkedAtTurnIndex: null,
      branchKey: 'main',
    };

    await ctx.repo.createSession(record, state);
    // The world as it was before anything happened, so a fork from the opening
    // is a real fork rather than a copy of wherever the player has got to.
    await ctx.repo.putStateSnapshot(record.sessionId, state.turnIndex, state);
    await ctx.repo.bumpSignal(story.storyId, 'runs', 1);

    // The opening beat is authored, not generated, so it is free and instant
    // (spec §43.2 — the player reaches a decision inside one turn).
    const openingTurn = {
      turnId: `turn_${crypto.randomUUID()}`,
      sessionId,
      turnIndex: 0,
      actionText: null,
      qualityTier: DEFAULT_QUALITY_TIER,
      creditsCharged: 0,
      sceneSummary: `${story.locations.find((l) => l.id === state.player.locationId)?.name ?? ''}, morning.`,
      blocks: story.opening
        .split('\n\n')
        .filter((p) => p.trim().length > 0)
        .map((paragraph) => ({
          type: 'NARRATION' as const,
          speakerId: null,
          text: paragraph.trim(),
          visibility: 'GROUP' as const,
          voiceEligible: false,
        })),
      checks: [],
      stateDeltas: [],
      mutations: [],
      suggestions: story.openingSuggestions.map((text) => ({
        text,
        intentHint: 'opening',
        risk: 'SAFE' as const,
        resourceCostLabel: null,
      })),
      endStatePrompt: 'What do you do?',
      mediaPlan: null,
      heroImageUrl: null,
      revisionAfter: state.revision,
      createdAt: new Date().toISOString(),
      // The authored opening resolved nothing, so there is nothing to rephrase
      // it against; the turn menu is not offered on it.
      resolution: null,
      beatPlan: null,
      repairViolations: [],
    };
    await ctx.repo.appendTurn(openingTurn);

    // The opening panel, for a story that has one. Its own write, and allowed
    // to fail: a picture is never worth a run that will not start.
    const openingPanel = story.openingPanel
      ? { assetKey: story.openingPanel.assetKey, characterId: null, emotion: null, alt: story.openingPanel.alt }
      : null;
    if (openingPanel) {
      try {
        await ctx.repo.attachPanel(openingTurn.turnId, openingPanel);
      } catch (error) {
        request.log.warn({ err: error, turnId: openingTurn.turnId }, 'opening panel not recorded');
      }
    }
    const openingPlayerPanel = toPlayerPanel(story, openingPanel);

    void reply.code(201);
    return {
      session: toSessionSummary(record, story, state, 1),
      scene: toSceneState(story, state),
      recentTurns: [openingPlayerPanel ? { ...openingTurn, panel: openingPlayerPanel } : openingTurn],
      suggestions: openingTurn.suggestions,
      recap: null,
      revision: state.revision,
    };
  });

  app.get('/v1/sessions', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;

    const sessions = [];
    for (const record of await ctx.repo.listSessions(user.userId)) {
      const story = await ctx.repo.getStoryVersion(record.storyVersionId);
      const state = await ctx.repo.getState(record.sessionId);
      if (!story || !state) continue;
      const turns = await ctx.repo.listTurns(record.sessionId);
      // The turns are already read for the count, so the Library row's last
      // line and recap cost nothing extra.
      sessions.push(toSessionSummary(record, story, state, turns.length, turns));
    }
    return { sessions };
  });

  app.get<{ Params: { sessionId: string } }>('/v1/sessions/:sessionId', async (request, reply) => {
    const loaded = await loadSession(request.params.sessionId, request, reply);
    if (!loaded) return reply;
    const { session, story, state, user } = loaded;

    const turns = await ctx.repo.listTurns(session.sessionId);
    const last = turns.at(-1);

    // Spec §16.6 — a recap on return after more than eight hours away.
    const hoursAway = last
      ? (Date.now() - new Date(last.createdAt).getTime()) / 3_600_000
      : 0;
    const recap = hoursAway > 8 ? buildRecap(story, state, turns) : null;

    // The opening cinematic, and only at the opening.
    //
    // `turns` holds the authored opening beat and nothing else on a run nobody
    // has played yet, so `<= 1` is "they have not typed anything". A player
    // forty turns deep reopening the app gets their story back, not a title
    // sequence. Sent resolved to urls so the client has no asset keys to
    // understand, and empty for the twenty-five worlds that have no prologue.
    const prologue =
      turns.length <= 1
        ? story.prologue.map((panel) => ({
            imageUrl: resolveAssetUrl(panel.assetKey, story.version),
            headline: panel.headline,
            subline: panel.subline,
            alt: panel.alt,
          }))
        : [];

    // Closed arcs. Title and prose only: `carried` is continuity for the
    // storyteller and is never shown to anybody. Few enough to send whole —
    // one per few hundred turns — and the client places each card after the
    // turn it closed on.
    const arcs = (await ctx.repo.listArcs(session.sessionId)).map((arc) => ({
      arcIndex: arc.arcIndex,
      title: arc.title,
      recap: arc.recap,
      closedAtTurn: arc.toTurn,
    }));

    return {
      session: toSessionSummary(session, story, state, turns.length),
      scene: toSceneState(story, state, last),
      prologue,
      arcs,
      // Spec §10.2 C — recent beats only; history is paged separately.
      // Projected, so the exact DC and the raw mutations stay server-side.
      recentTurns: turns.slice(-8).map((turn) => toPlayerTurn(story, turn, state.locale)),
      suggestions: last?.suggestions ?? [],
      recap,
      revision: state.revision,
    };
  });

  /**
   * Who the player is, decided or revised from inside the story.
   *
   * `Play` starts a run with a default identity rather than making everybody
   * fill in a form first, so this is where that decision actually gets made —
   * by somebody who has read a scene and has an opinion, rather than by
   * somebody looking at a world they have never seen.
   *
   * Free, and not a turn. It changes what the storyteller is told about the
   * player from the next beat onwards; it never rewrites the beats already
   * written, because those are what happened and the transcript is replayed
   * verbatim on every later request.
   */
  app.patch<{ Params: { sessionId: string } }>('/v1/sessions/:sessionId/identity', async (request, reply) => {
    const loaded = await loadSession(request.params.sessionId, request, reply);
    if (!loaded) return reply;
    const { session, story, state } = loaded;

    const parsed = UpdateIdentityRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return sendError(reply, 400, 'INVALID_REQUEST', 'That character change is malformed.');
    }
    const patch = parsed.data;

    // A world that names its own protagonist is not up for renaming. Itachi's
    // premise says who you are; letting a player call themselves something else
    // contradicts prose the story has already printed.
    if (story.protagonist.kind === 'NAMED' && (patch.displayName !== undefined || patch.pronouns !== undefined)) {
      return sendError(reply, 409, 'PROTAGONIST_IS_NAMED', 'This world already knows who you are.');
    }

    if (patch.archetypeId !== undefined && patch.archetypeId !== null) {
      if (!story.archetypes.some((a) => a.id === patch.archetypeId)) {
        return sendError(reply, 400, 'INVALID_REQUEST', 'That is not one of this world’s backgrounds.', {
          archetypeId: patch.archetypeId,
          available: story.archetypes.map((a) => a.id),
        });
      }
    }

    const identity = {
      ...state.player.identity,
      ...(patch.displayName !== undefined ? { displayName: patch.displayName.trim() } : {}),
      ...(patch.pronouns !== undefined ? { pronouns: patch.pronouns.trim() || 'they/them' } : {}),
      ...(patch.grammar !== undefined ? { grammar: patch.grammar } : {}),
      ...(patch.archetypeId !== undefined ? { archetypeId: patch.archetypeId } : {}),
      ...(patch.worldKnowsAboutYou !== undefined ? { worldKnowsAboutYou: patch.worldKnowsAboutYou } : {}),
    };

    const next = { ...state, player: { ...state.player, identity } };
    const saved = await ctx.repo.saveState(session.sessionId, state.revision, next);
    if (!saved) {
      return sendError(reply, 409, 'REVISION_CONFLICT', 'The story moved while you were editing. Try again.');
    }
    // The session row carries the name the library lists a run under, so it
    // moves too — otherwise the story calls them one thing and the shelf calls
    // them another.
    if (patch.displayName !== undefined) {
      await ctx.repo.updateSession(session.sessionId, { displayName: identity.displayName });
    }

    return { identity, revision: next.revision };
  });

  app.delete<{ Params: { sessionId: string } }>('/v1/sessions/:sessionId', async (request, reply) => {
    const loaded = await loadSession(request.params.sessionId, request, reply);
    if (!loaded) return reply;
    await ctx.repo.deleteSession(request.params.sessionId);
    return { deleted: true };
  });

  app.get<{ Params: { sessionId: string } }>('/v1/sessions/:sessionId/world-sheet', async (request, reply) => {
    const loaded = await loadSession(request.params.sessionId, request, reply);
    if (!loaded) return reply;
    const { session, story, state, user } = loaded;

    return toWorldSheet(
      story,
      state,
      await ctx.repo.listMemories(session.sessionId),
      await ctx.repo.listEvents(session.sessionId),
      user.settings.showAdvancedRelationshipStats,
    );
  });

  app.get<{ Params: { sessionId: string } }>('/v1/sessions/:sessionId/timeline', async (request, reply) => {
    const loaded = await loadSession(request.params.sessionId, request, reply);
    if (!loaded) return reply;
    const { session, story, state } = loaded;

    return {
      entries: toTimeline(
        story,
        await ctx.repo.listEvents(session.sessionId),
        await ctx.repo.listMemories(session.sessionId),
        await ctx.repo.listTurns(session.sessionId),
        state.locale,
        // The present needs no snapshot: a fork from it copies the live state.
        new Set([...(await ctx.repo.listSnapshotTurns(session.sessionId)), state.turnIndex]),
      ),
    };
  });

  /** Spec §11.8 — free, and refused when it contradicts authoritative state. */
  /**
   * WS-07 — pin a moment as canon you want kept.
   *
   * Not decoration: retrieval weights a pinned fact higher, so this is how a
   * player says "whatever else the story forgets, it does not forget this".
   * Free, because it changes nothing about the world — only what the world is
   * most likely to remember about it.
   */
  app.post<{ Params: { sessionId: string; factId: string }; Body: { pinned?: boolean } }>(
    '/v1/sessions/:sessionId/timeline/:factId/pin',
    async (request, reply) => {
      const loaded = await loadSession(request.params.sessionId, request, reply);
      if (!loaded) return reply;

      const pinned = request.body?.pinned ?? true;
      const fact = await ctx.repo.setMemoryPinned(loaded.session.sessionId, request.params.factId, pinned);
      if (!fact) return sendError(reply, 404, 'NOT_FOUND', 'That moment is not in this timeline.');
      return { factId: fact.factId, pinned: fact.pinned };
    },
  );

  app.post<{ Params: { sessionId: string } }>('/v1/sessions/:sessionId/canon-corrections', async (request, reply) => {
    const loaded = await loadSession(request.params.sessionId, request, reply);
    if (!loaded) return reply;
    const { session, story, state, user } = loaded;
    const track = tracker(ctx, request, user, session.sessionId);

    const parsed = CanonCorrectionRequest.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'INVALID_REQUEST', 'Correction is malformed.');

    const conflict = checkCorrectionConflict(parsed.data.correctedText, state, story);
    if (conflict) {
      // §37.4 — a refusal is the interesting half. A correction the engine
      // turns down is a player telling us the world contradicted itself and
      // being told no, which is the worst version of that exchange.
      track.track('canon_correction_refused', { storyId: story.storyId, reason: 'CONFLICT' });
      return { accepted: false, conflictExplanation: conflict, offerFork: true, fact: null };
    }

    const facts = await ctx.repo.listMemories(session.sessionId);
    const result = applyCorrection(
      facts,
      parsed.data.factId,
      parsed.data.correctedText,
      state,
      `corr_${crypto.randomUUID()}`,
    );
    if (!result) return sendError(reply, 404, 'NOT_FOUND', 'That memory is not in this timeline.');

    await ctx.repo.replaceMemories(session.sessionId, result.updated);
    track.track('canon_correction_submitted', { storyId: story.storyId });
    return { accepted: true, conflictExplanation: null, offerFork: false, fact: result.fact };
  });

  /** Spec §11.7/§20.10 — forking never destroys the original branch. */
  app.post<{ Params: { sessionId: string }; Body: { atTurnIndex?: number; displayName?: string } }>(
    '/v1/sessions/:sessionId/forks',
    async (request, reply) => {
      const loaded = await loadSession(request.params.sessionId, request, reply);
      if (!loaded) return reply;
      const { session, story, state, user } = loaded;

      const cost = story.rules.forkCostCredits || FORK_COST_CREDITS;
      // The client's key when it sends one, and a deterministic fallback when
      // it does not. Either way a retry of the same fork is recognised as the
      // same fork, which a random UUID could never be.
      const forkAt = request.body?.atTurnIndex ?? state.turnIndex;
      // Before the charge. Snapshots are capped, and falling back to the live
      // state put a player who chose turn 20 in turn 150's place and day.
      const snapshot = await ctx.repo.getStateSnapshot(session.sessionId, forkAt);
      if (!snapshot && forkAt < state.turnIndex) {
        return sendError(
          reply,
          409,
          'FORK_POINT_EXPIRED',
          'That moment is too far back to fork from. You have not been charged.',
        );
      }
      const headerKey = request.headers['idempotency-key'];
      const forkKey =
        typeof headerKey === 'string' && headerKey.length > 0
          ? `fork:${session.sessionId}:${headerKey}`
          : `fork:${session.sessionId}:${forkAt}`;
      try {
        await ctx.wallet.chargeFork(user.userId, session.sessionId, cost, forkKey);
      } catch (error) {
        if (error instanceof InsufficientCreditsError) {
          return sendError(reply, 402, 'INSUFFICIENT_CREDITS', 'You need more credits to fork.', {
            required: error.required,
            balance: error.balance,
            shortfall: error.shortfall,
          });
        }
        throw error;
      }

      const newSessionId = `sess_${crypto.randomUUID()}`;

      // Everything below spends the fee. A throw between here and the last
      // inherited turn used to leave the player charged for a branch that was
      // never written, because a single-phase charge has no reservation to
      // release. The compensating entry is the only way back.
      try {

      // Spec §11.7 / §20.10 — a fork copies authoritative state at the selected
      // event. Cloning the present would charge 120 credits for a branch that
      // is not branched, so the snapshot the chosen turn started from is what
      // gets copied; only a fork from the latest moment uses the live state.
      const atTurnIndex = forkAt;
      const forked = forkState(snapshot ?? state, newSessionId);

      const record: SessionRecord = {
        sessionId: newSessionId,
        userId: user.userId,
        storyId: session.storyId,
        storyVersionId: session.storyVersionId,
        displayName: request.body?.displayName ?? `${session.displayName} (fork)`,
        status: 'ACTIVE',
        createdAt: new Date().toISOString(),
        lastPlayedAt: new Date().toISOString(),
        // Same root seed, different branch key: the fork gets its own roll
        // lineage rather than replaying the parent's dice.
        sessionSeed: session.sessionSeed,
        forkedFromSessionId: session.sessionId,
        forkedAtTurnIndex: atTurnIndex,
        branchKey: `fork_${newSessionId.slice(-8)}`,
      };

      await ctx.repo.createSession(record, forked);
      await ctx.repo.appendMemories(newSessionId, await ctx.repo.listMemories(session.sessionId));

      // Spec §11.7 — a fork is the same run taking a different turn from here,
      // so it inherits everything up to the fork point. Without the transcript
      // the branch opens with an empty screen in the middle of a story and
      // reads as starting over, which is not what was paid for.
      const inherited = (await ctx.repo.listTurns(session.sessionId))
        // Inclusive: the state at `atTurnIndex` is the world after that turn,
        // so leaving the turn out hid a beat that had already happened.
        .filter((turn) => turn.turnIndex <= atTurnIndex)
        .map((turn, index) => ({
          ...turn,
          // New ids: a turn is addressed globally, and two sessions cannot
          // share one record.
          turnId: `turn_${newSessionId.slice(-8)}_${index}`,
          sessionId: newSessionId,
        }));
      for (const turn of inherited) await ctx.repo.appendTurn(turn);
      // `turns` is what the player reads; this is what the storyteller reads.
      await ctx.repo.copyConversation(session.sessionId, newSessionId, atTurnIndex);

      // §37.3 — after the charge and after the branch exists, so this counts
      // forks that happened rather than forks that were attempted. The refund
      // path below is a failure, and a failure is not a fork.
      tracker(ctx, request, user, session.sessionId).track('timeline_forked', {
        storyId: story.storyId,
        atTurnIndex,
        cost,
      });

      void reply.code(201);
      return {
        session: toSessionSummary(record, story, forked, inherited.length),
        creditsCharged: cost,
      };
      } catch (error) {
        await ctx.wallet
          .refundFork(user.userId, session.sessionId, cost, forkKey)
          .catch(() => undefined);
        console.error(`[fork] ${session.sessionId} failed after charging; refunded ${cost}:`, error);
        return sendError(
          reply,
          500,
          'FORK_FAILED',
          'That fork could not be created. You have not been charged.',
        );
      }
    },
  );

  // --- Turns (§33.4) ---

  app.post<{ Params: { sessionId: string } }>('/v1/sessions/:sessionId/turns', async (request, reply) => {
    const loaded = await loadSession(request.params.sessionId, request, reply);
    if (!loaded) return reply;
    const { session, story, user } = loaded;

    // Spec §17.3 — every turn POST carries a UUID idempotency key.
    const idempotencyKey = request.headers['idempotency-key'];
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
      return sendError(reply, 400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required.');
    }

    const parsed = SubmitTurnRequest.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'INVALID_REQUEST', 'That action could not be read.', {
        issues: parsed.error.issues,
      });
    }

    const requestHash = sha256Hex(JSON.stringify(parsed.data));
    const existing = await ctx.repo.getIdempotency(idempotencyKey);
    if (existing) {
      // Same key, same body: return the original result rather than charging
      // twice. Same key, different body: a client bug, and a 409 (§17.3).
      if (existing.requestHash !== requestHash) {
        return sendError(reply, 409, 'IDEMPOTENCY_KEY_REUSED', 'That key was used for a different action.');
      }
      return existing.responseBody;
    }

    try {
      const accepted = await submitTurn({
        ctx,
        hub,
        user,
        session,
        story,
        actionText: parsed.data.actionText,
        qualityTier: parsed.data.qualityTier,
        clientRevision: parsed.data.sessionRevision,
        // The tapped card's own intent hint. Typed input sends null and is
        // parsed from the words, unchanged.
        selectedIntentHint: parsed.data.selectedSuggestionId,
        // Spec §37 — bound to the caller now, because the turn outlives this
        // request and the headers do not.
        track: detachedTracker(ctx, detach(request, user), session.sessionId),
      });

      const body = {
        turnId: accepted.turnId,
        reservedCredits: accepted.reservedCredits,
        balanceAfterReserve: accepted.balanceAfterReserve,
        acceptedRevision: accepted.acceptedRevision,
        streamUrl: accepted.streamUrl,
        streamToken: accepted.streamToken,
      };

      await ctx.repo.putIdempotency({
        key: idempotencyKey,
        userId: user.userId,
        sessionId: session.sessionId,
        requestHash,
        turnId: accepted.turnId,
        status: 'IN_PROGRESS',
        responseBody: body,
        createdAt: new Date().toISOString(),
      });

      void accepted.completion.then(() =>
        ctx.repo.updateIdempotency(idempotencyKey, { status: 'COMPLETED' }),
      );

      void reply.code(202);
      return body;
    } catch (error) {
      if (error instanceof InsufficientCreditsError) {
        // Running out mid-story is the moment the flash window is about, so it
        // is the only place one opens. Idempotent and cooldown-gated inside the
        // wallet: hitting the wall twice in an evening re-shows the same
        // countdown instead of restarting it, and it cannot reopen for a week.
        const flashExpiresAt = await ctx.wallet.openFlashOffer(user.userId).catch(() => null);
        // Spec §26.7 / WL-03 — the exact shortfall, so the wallet sheet can show it.
        return sendError(reply, 402, 'INSUFFICIENT_CREDITS', 'You need more credits for this turn.', {
          required: error.required,
          balance: error.balance,
          shortfall: error.shortfall,
          flashOfferExpiresAt: flashExpiresAt?.toISOString() ?? null,
        });
      }
      if (error instanceof ContentBlockedError) {
        // Spec §29.2 — redirect rather than lecture, and never charge. Nothing
        // was reserved, so there is nothing to release.
        request.log.warn(
          { userId: user.userId, categories: error.categories },
          'turn blocked by input moderation',
        );
        return sendError(reply, 422, 'CONTENT_BLOCKED', error.message);
      }
      if (error instanceof StaleRevisionError) {
        return sendError(reply, 409, 'STALE_REVISION', 'This story moved on while you were away.', {
          currentRevision: error.currentRevision,
          latestTurnId: error.latestTurnId,
        });
      }
      throw error;
    }
  });

  app.get<{ Params: { turnId: string }; Querystring: { token?: string } }>(
    '/v1/turns/:turnId/stream',
    async (request, reply) => {
      const auth = await readAuth(ctx, request);
      if (auth.kind !== 'OK') {
        return sendError(
          reply,
          401,
          auth.kind === 'EXPIRED' ? 'TOKEN_EXPIRED' : 'UNAUTHENTICATED',
          'Sign in to continue.',
        );
      }

      const token = request.query.token ?? '';
      const { turnId } = request.params;

      void reply.raw.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });

      const write = (chunk: string): void => {
        if (!reply.raw.writableEnded) reply.raw.write(chunk);
      };

      const result = hub.subscribe(turnId, token, auth.user.userId, (event) => {
        write(formatSse(event));
        // The hub decides when a stream is finished, and says so on the event.
        //
        // This used to close on `turn.completed`, which is the end of the turn
        // and not the end of the stream: a frame is enqueued during the turn
        // and lands seconds later, so closing here threw away every
        // `media.completed` the API ever sent.
        if (event.final) reply.raw.end();
      });

      if (!result.ok) {
        write(`event: turn.failed\ndata: ${JSON.stringify({ code: result.reason })}\n\n`);
        reply.raw.end();
        return reply;
      }

      if (result.done) {
        reply.raw.end();
        return reply;
      }

      // Comment frames keep intermediaries from closing an idle connection.
      const heartbeat = setInterval(() => write(': keep-alive\n\n'), 15_000);
      request.raw.on('close', () => {
        clearInterval(heartbeat);
        result.unsubscribe();
      });
      reply.raw.on('finish', () => clearInterval(heartbeat));

      return reply;
    },
  );

  app.get<{ Params: { turnId: string } }>('/v1/turns/:turnId', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;

    const turn = await ctx.repo.getTurn(request.params.turnId);
    if (!turn) return sendError(reply, 404, 'NOT_FOUND', 'That turn does not exist.');

    const session = await ctx.repo.getSession(turn.sessionId);
    if (!session || session.userId !== user.userId) {
      return sendError(reply, 404, 'NOT_FOUND', 'That turn does not exist.');
    }

    const story = await ctx.repo.getStoryVersion(session.storyVersionId);
    if (!story) return sendError(reply, 500, 'SESSION_CORRUPT', 'That turn could not be loaded.');
    // The run's locale, so a scrolled-back turn reads in the language it was
    // played in rather than in whatever the app is set to now.
    const turnState = await ctx.repo.getState(session.sessionId);
    return toPlayerTurn(story, turn, turnState?.locale ?? 'en');
  });

  /**
   * GP-04 / §20.9 — `Rephrase narration`.
   *
   * Reruns the writer over a turn that already happened, from the resolution
   * and beat plan that turn stored. The engine is not called: the dice, the
   * outcomes, the mutations and the events are exactly what they were, and only
   * the words change. "Never silently re-roll deterministic dice when only
   * narration is regenerated" is the rule, and the only way to keep it is to
   * have nothing here that could roll one.
   *
   * Charged as a generation, except when it is repairing a defect the system
   * produced — a turn that needed a repair pass is not something to bill for.
   */
  app.post<{ Params: { turnId: string } }>('/v1/turns/:turnId/rephrase', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;

    const turn = await ctx.repo.getTurn(request.params.turnId);
    if (!turn) return sendError(reply, 404, 'NOT_FOUND', 'That turn does not exist.');

    const session = await ctx.repo.getSession(turn.sessionId);
    if (!session || session.userId !== user.userId) {
      return sendError(reply, 404, 'NOT_FOUND', 'That turn does not exist.');
    }

    if (!turn.resolution || !turn.beatPlan) {
      return sendError(
        reply,
        409,
        'NOT_REPHRASABLE',
        'This moment was written before the story began, so there is nothing to say differently.',
      );
    }

    const story = await ctx.repo.getStoryVersion(session.storyVersionId);
    // The state the turn started from, which is what the writer saw the first
    // time. Rephrasing against the state it produced would describe the
    // aftermath rather than the moment.
    const before = await ctx.repo.getStateSnapshot(session.sessionId, turn.turnIndex - 1);
    if (!story || !before) {
      return sendError(
        reply,
        409,
        'NOT_REPHRASABLE',
        'That moment is too far back to rewrite. Older turns are kept as they were told.',
      );
    }

    // Free when the original needed repairing: that defect is ours.
    const free = turn.repairViolations.length > 0;
    const cost = free ? 0 : QUALITY_TIERS[turn.qualityTier].costCredits;
    const reservation = cost > 0 ? await ctx.wallet.reserve(user.userId, cost, `${turn.turnId}:rephrase`) : null;

    try {
      const result = await rephraseNarration({
        story,
        state: before,
        resolution: turn.resolution,
        plan: turn.beatPlan,
        memories: await ctx.repo.listMemories(session.sessionId),
        recentTurns: (await ctx.repo.listTurns(session.sessionId)).filter(
          (t) => t.turnIndex < turn.turnIndex,
        ),
        actionText: turn.actionText ?? '',
        tier: turn.qualityTier,
        // Recovered from the committed turn rather than re-parsed: re-running
        // the parse is a model call that could decide the player said something
        // other than what the story already records them saying.
        playerDialogue: turn.blocks
          .filter((block) => block.speakerId === 'player')
          .map((block) => ({ speaker: { entityType: 'player', entityId: 'player' }, text: block.text, visibility: 'GROUP' })),
        deps: ctx.pipeline,
      });

      await ctx.repo.replaceNarration(turn.turnId, {
        blocks: result.narrative.blocks,
        sceneSummary: result.narrative.sceneSummary,
        endStatePrompt: result.narrative.endStatePrompt,
        stateDeltas: result.narrative.stateDeltaPresentation,
      });

      if (reservation) await ctx.wallet.finalize(reservation);

      const updated = await ctx.repo.getTurn(turn.turnId);
      return {
        turn: toPlayerTurn(story, updated ?? turn, before.locale),
        creditsCharged: cost,
        balance: await ctx.wallet.getBalance(user.userId),
      };
    } catch (error) {
      // Nothing was written, so nothing is charged. A failed rewrite must not
      // cost a player anything.
      if (reservation) await ctx.wallet.release(reservation, 'REPHRASE_FAILED');
      request.log.error({ err: error, turnId: turn.turnId }, 'rephrase failed');
      return sendError(reply, 502, 'GENERATION_FAILED', 'That could not be rewritten just now. Nothing was charged.');
    }
  });

  // --- Wallet / store (§33.5) ---

  app.get('/v1/wallet', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;

    await refreshPass(ctx, user.userId);

    const wallet = await ctx.wallet.getSummary(user.userId);
    return {
      wallet,
      offers: ladderFor({
        firstPurchaseBonusAvailable: wallet.firstPurchaseBonusAvailable,
        flashExpiresAt: wallet.flashOfferExpiresAt,
      }),
    };
  });

  /**
   * The player just ran out mid-story.
   *
   * A POST rather than a flag on `GET /v1/wallet`, because it has a side
   * effect: it is what opens the flash window. Most walls never reach the
   * server at all — the client knows the balance and stops the send before any
   * request — so without somewhere to report it, the one offer that exists for
   * this exact moment would only ever fire on the rare race.
   *
   * Idempotent. The wallet decides whether a window is earned, and hitting the
   * wall three times in an evening re-shows one countdown.
   */
  app.post('/v1/wallet/credit-wall', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;

    await ctx.wallet.openFlashOffer(user.userId).catch(() => null);
    const wallet = await ctx.wallet.getSummary(user.userId);
    return {
      wallet,
      offers: ladderFor({
        firstPurchaseBonusAvailable: wallet.firstPurchaseBonusAvailable,
        flashExpiresAt: wallet.flashOfferExpiresAt,
      }),
    };
  });

  app.get<{ Querystring: { cursor?: string; limit?: string } }>('/v1/wallet/ledger', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    return ctx.wallet.listLedger(user.userId, Number(request.query.limit ?? 50), request.query.cursor);
  });

  // Unauthenticated, so it cannot know whose first purchase this is. It shows
  // the plain ladder; `/v1/wallet` is what carries the doubled starter.
  app.get('/v1/store/offers', async () => ({
    offers: ladderFor({ firstPurchaseBonusAvailable: false, flashExpiresAt: null }),
  }));

  app.post('/v1/wallet/daily-claim', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    if (user.isGuest) {
      // Spec §20.5 — the daily grant requires an authenticated account.
      return sendError(reply, 403, 'SIGN_IN_REQUIRED', 'Sign in to claim your daily credits.');
    }
    await refreshPass(ctx, user.userId);
    const result = await ctx.wallet.claimDaily(user.userId);
    if (result.granted) {
      tracker(ctx, request, user).track('daily_grant_claimed', {
        amount: result.entry?.amount ?? 0,
        // Always zero, and deliberately so: §20.5 grants per server day and
        // never runs a streak that punishes a missed one, so there is no streak
        // to report. The property stays in the contract because the question
        // "should we add one" is a live one, and a column of zeros is the
        // honest answer until we do.
        streakDays: 0,
      });
    }
    return {
      granted: result.granted,
      amount: result.entry?.amount ?? 0,
      // Plotbreak Pass credits landed on this same claim, or 0.
      passAmount: result.passEntry?.amount ?? 0,
      balance: await ctx.wallet.getBalance(user.userId),
      nextClaimAt: result.nextAt,
    };
  });

  app.post('/v1/store/purchases/sync', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;

    const parsed = PurchaseSyncRequest.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'INVALID_REQUEST', 'Purchase payload is malformed.');

    // Spec §33.5 — the store decides whether money moved, not the caller. This
    // endpoint grants credits, so an unverified body is worth nothing here.
    let verdict;
    try {
      verdict = await ctx.storeVerifier.verify({
        productId: parsed.data.productId,
        storeTransactionId: parsed.data.storeTransactionId,
        platform: parsed.data.platform,
        receipt: parsed.data.receipt,
        userId: user.userId,
      });
    } catch (error) {
      if (error instanceof NoVerifierError) {
        // Nothing can check this platform right now. Refusing is the only safe
        // answer, and 503 tells the client the purchase is still theirs to
        // retry rather than lost.
        request.log.error({ platform: parsed.data.platform }, 'no store verifier configured');
        return sendError(
          reply,
          503,
          'STORE_VERIFICATION_UNAVAILABLE',
          'We cannot confirm purchases right now. Your purchase is safe — reopen the wallet shortly and it will be applied.',
        );
      }
      throw error;
    }

    if (!verdict.valid) {
      request.log.warn(
        { userId: user.userId, platform: parsed.data.platform, reason: verdict.reason },
        'purchase verification failed',
      );
      tracker(ctx, request, user).track('purchase_failed', {
        // What the client claimed, because the store never vouched for it.
        productId: parsed.data.productId ?? 'unknown',
        code: verdict.retryable ? 'STORE_UNAVAILABLE' : 'NOT_VERIFIED',
      });
      return verdict.retryable
        ? sendError(
            reply,
            503,
            'STORE_VERIFICATION_UNAVAILABLE',
            'We could not reach the store to confirm that purchase. Your purchase is safe — try again shortly.',
          )
        : sendError(
            reply,
            402,
            'PURCHASE_NOT_VERIFIED',
            'The store could not confirm that purchase. If you were charged, contact support and nothing will be lost.',
          );
    }

    // The Pass is a subscription, not a pack: no PURCHASE row, no bonus rules.
    // Record what Apple says about it and pay today's credits on the spot, so
    // buying it is felt immediately rather than at tomorrow's claim.
    if (PASS_PRODUCT_IDS.includes(verdict.productId)) {
      if (!verdict.expiresAt) {
        return sendError(reply, 402, 'PURCHASE_NOT_VERIFIED', 'The store did not confirm that subscription.');
      }
      const before = await ctx.wallet.passStatus(user.userId);
      await ctx.wallet.recordSubscription({
        originalTransactionId: verdict.originalTransactionId,
        userId: user.userId,
        productId: verdict.productId,
        platform: parsed.data.platform,
        environment: verdict.environment,
        expiresAt: verdict.expiresAt,
        revokedAt: verdict.revokedAt ?? null,
      });
      const passEntry = await ctx.wallet.grantPassDaily(user.userId);
      if (!before.active) {
        tracker(ctx, request, user).track('purchase_completed', {
          productId: verdict.productId,
          creditsGranted: passEntry?.amount ?? 0,
          firstPurchase: false,
          priceUsd: PASS_REFERENCE_PRICE_USD,
        });
      }
      return {
        credited: before.bonusClaimedToday ? 0 : (passEntry?.amount ?? 0),
        duplicate: before.active,
        balance: await ctx.wallet.getBalance(user.userId),
      };
    }

    // Read before the credit lands, because afterwards it is too late to know
    // whether this was their first. The live first-purchase offer is the proxy:
    // it is what §20.4 shows a player who has never bought, so its presence and
    // a first purchase are the same fact everywhere except the rare account
    // whose offer expired unused.
    const walletBefore = await ctx.wallet.getSummary(user.userId);

    const result = await ctx.wallet.reconcilePurchase(
      user.userId,
      // What the store says was bought, not what the client claimed.
      verdict.productId,
      verdict.originalTransactionId,
      parsed.data.platform,
      // What the store charged, for `purchase_transactions`. The client's copy
      // is never used here for the same reason the product id is not.
      { priceLocal: verdict.priceLocal, currency: verdict.currency },
    );

    // A verified purchase of something we do not sell. The store took the
    // money and `reconcilePurchase` has nothing to credit, and returning 200
    // with `credited: 0` told the client it had all gone fine — so the player
    // is charged, receives nothing, and sees no error. It happens when a pack
    // is added in App Store Connect before it exists in `STORE_OFFERS`.
    if (!result.duplicate && result.credited === 0 && result.entry === null) {
      request.log.error(
        { userId: user.userId, productId: verdict.productId, platform: parsed.data.platform },
        'verified purchase of an unknown product — money taken, nothing to credit',
      );
      // The worst outcome in the economy: the store charged and we have
      // nothing to give. It needs to be on a chart, not only in a log line.
      tracker(ctx, request, user).track('purchase_failed', {
        productId: verdict.productId,
        code: 'PRODUCT_NOT_SOLD',
      });
      return sendError(
        reply,
        422,
        'PRODUCT_NOT_SOLD',
        'That purchase went through but we could not match it to a credit pack. Contact support and nothing will be lost.',
      );
    }

    // Never on a duplicate. A restore or a retried sync replays a transaction
    // that already credited, and counting it again would inflate revenue by
    // however many times a flaky network made the client try.
    if (!result.duplicate) {
      const offer = offerForProduct(verdict.productId);
      tracker(ctx, request, user).track('purchase_completed', {
        productId: verdict.productId,
        creditsGranted: result.credited,
        firstPurchase: walletBefore.firstPurchaseBonusAvailable,
        // The reference price, not what the player was charged: StoreKit bills
        // in their own currency at Apple's price point, and that number never
        // reaches this process. Good enough to rank packs, wrong for revenue —
        // the store's own reporting is the source for that.
        priceUsd: offer?.referencePriceUsd ?? 0,
      });
    }

    return {
      credited: result.credited,
      duplicate: result.duplicate,
      balance: await ctx.wallet.getBalance(user.userId),
    };
  });

  /**
   * Spec §20.6 — `Restore purchases`.
   *
   * Credits are consumable, so this is not the App Store's "restore
   * non-consumables" flow. It is the recovery path for the case that actually
   * hurts: the store charged, and reconciliation did not finish. Every
   * transaction the client's platform still holds gets re-verified and
   * re-reconciled; anything already credited comes back as a duplicate and
   * changes nothing.
   */
  app.post('/v1/store/purchases/restore', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;

    const parsed = PurchaseRestoreRequest.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'INVALID_REQUEST', 'Restore payload is malformed.');

    let verified = 0;
    let restored = 0;
    let creditsRestored = 0;

    for (const transaction of parsed.data.transactions) {
      let verdict;
      try {
        verdict = await ctx.storeVerifier.verify({
          productId: transaction.productId,
          storeTransactionId: transaction.storeTransactionId,
          platform: transaction.platform,
          receipt: transaction.receipt,
          userId: user.userId,
        });
      } catch (error) {
        if (error instanceof NoVerifierError) continue;
        throw error;
      }

      // One bad or unverifiable entry must not abandon the rest: a restore that
      // gives up halfway is worse than one that reports what it managed.
      if (!verdict.valid) continue;
      verified += 1;

      if (PASS_PRODUCT_IDS.includes(verdict.productId)) {
        if (verdict.expiresAt) {
          await ctx.wallet.recordSubscription({
            originalTransactionId: verdict.originalTransactionId,
            userId: user.userId,
            productId: verdict.productId,
            platform: transaction.platform,
            environment: verdict.environment,
            expiresAt: verdict.expiresAt,
            revokedAt: verdict.revokedAt ?? null,
          });
        }
        continue;
      }

      const result = await ctx.wallet.reconcilePurchase(
        user.userId,
        verdict.productId,
        verdict.originalTransactionId,
        transaction.platform,
        { priceLocal: verdict.priceLocal, currency: verdict.currency },
      );
      if (!result.duplicate && result.credited > 0) {
        restored += 1;
        creditsRestored += result.credited;
      }
    }

    return {
      verified,
      restored,
      creditsRestored,
      balance: await ctx.wallet.getBalance(user.userId),
    };
  });

  // --- Story requests (Plotbreak Pass) ---

  /**
   * Everybody can read the board; only Pass holders can add to it or vote. The
   * top request each month is the one we make, so the list is ranked by votes.
   */
  app.get('/v1/story-requests', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    const [rows, pass, last] = await Promise.all([
      ctx.repo.listStoryRequests(user.userId, 100),
      ctx.wallet.passStatus(user.userId),
      ctx.repo.lastStoryRequestAt(user.userId),
    ]);
    return {
      requests: rows.map((row) => ({
        id: row.requestId,
        body: row.body,
        author: row.author,
        status: row.status,
        votes: row.votes,
        votedByMe: row.votedByViewer,
        mine: row.userId === user.userId,
        createdAt: row.createdAt,
      })),
      canParticipate: pass.active,
      nextRequestAt: nextStoryRequestAt(last),
    };
  });

  app.post('/v1/story-requests', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    const parsed = CreateStoryRequestBody.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'INVALID_REQUEST', `Tell us the story in ${STORY_REQUEST_MAX_CHARS} characters or fewer.`);
    }
    if (!(await ctx.wallet.passStatus(user.userId)).active) {
      return sendError(reply, 403, 'PASS_REQUIRED', 'Story requests are part of Plotbreak Pass.');
    }
    const next = nextStoryRequestAt(await ctx.repo.lastStoryRequestAt(user.userId));
    if (next) {
      return sendError(reply, 429, 'REQUEST_COOLDOWN', 'You can ask for another story soon.', { nextRequestAt: next });
    }
    await ctx.repo.createStoryRequest({
      requestId: `sreq_${crypto.randomUUID()}`,
      userId: user.userId,
      body: parsed.data.body,
      createdAt: new Date().toISOString(),
    });
    return reply.code(201).send({ ok: true });
  });

  app.post<{ Params: { requestId: string } }>('/v1/story-requests/:requestId/vote', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    const parsed = StoryRequestVoteBody.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'INVALID_REQUEST', 'Vote payload is malformed.');
    if (!(await ctx.wallet.passStatus(user.userId)).active) {
      return sendError(reply, 403, 'PASS_REQUIRED', 'Voting is part of Plotbreak Pass.');
    }
    const found = await ctx.repo.setStoryRequestVote(request.params.requestId, user.userId, parsed.data.voted);
    if (!found) return sendError(reply, 404, 'NOT_FOUND', 'That request is gone.');
    return { ok: true };
  });

  // --- Safety (§33.8) ---

  /**
   * A crash on somebody's phone.
   *
   * Unauthenticated on purpose. The crash that matters most is the one during
   * onboarding, before there is an account to attach it to, and requiring a
   * token would have hidden exactly the failures worth knowing about. Rate
   * limited on its own budget so a relaunch loop cannot flood the table or eat
   * a player's write allowance.
   *
   * This catches JavaScript only. A Hermes segfault — which is how the
   * `Intl.RelativeTimeFormat` bug killed the story screen — takes the process
   * down before any of this runs. Native crashes come from App Store Connect;
   * see docs/crash-reporting.md.
   */
  app.post('/v1/client-errors', async (request, reply) => {
    const user = await optionalUser(ctx, request);
    const parsed = ClientErrorRequest.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'INVALID_REQUEST', 'Error report is malformed.');
    }

    const body = parsed.data;
    // Group on the message and the first frames. Later frames differ between
    // two occurrences of one bug — different props, different render path — so
    // fingerprinting the whole stack would make every crash unique and the
    // grouping useless.
    const fingerprint = createHash('sha256')
      .update(`${body.message}\n${body.stack.split('\n').slice(0, 3).join('\n')}`)
      .digest('hex')
      .slice(0, 16);

    await ctx.repo.recordClientError({
      errorId: `cer_${randomUUID()}`,
      userId: user?.userId ?? null,
      installId: body.installId,
      platform: body.platform,
      appVersion: body.appVersion,
      osVersion: body.osVersion,
      locale: body.locale,
      screen: body.screen,
      message: body.message,
      stack: body.stack,
      fingerprint,
      createdAt: new Date().toISOString(),
    });

    // The phone is already showing a crash screen. It does not need a body,
    // and must never be made to wait on one.
    return reply.code(204).send();
  });

  app.post('/v1/reports', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;

    const parsed = CreateReportRequest.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'INVALID_REQUEST', 'Report is malformed.');

    const report = {
      reportId: `rep_${crypto.randomUUID()}`,
      reporterUserId: user.userId,
      targetType: parsed.data.targetType,
      targetId: parsed.data.targetId,
      reason: parsed.data.reason,
      details: parsed.data.details,
      status: 'OPEN' as const,
      createdAt: new Date().toISOString(),
    };
    await ctx.repo.createReport(report);

    if (parsed.data.alsoHide && parsed.data.targetType === 'STORY') {
      await ctx.repo.setHidden(user.userId, parsed.data.targetId, true);
    }
    if (parsed.data.targetType === 'STORY') {
      await ctx.repo.bumpSignal(parsed.data.targetId, 'reports', 1);
    }

    // §37.4 — the type and the reason, never the target id or the free-text
    // details. Who was reported is a moderation record, not an analytics one.
    tracker(ctx, request, user).track('report_submitted', {
      targetType: parsed.data.targetType,
      reason: parsed.data.reason,
    });

    void reply.code(201);
    return { reportId: report.reportId, caseReference: report.reportId.slice(-8).toUpperCase() };
  });

  app.get('/v1/report-history', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    return { reports: await ctx.repo.listReports(user.userId) };
  });

  app.post<{ Body: { targetId?: string } }>('/v1/blocks', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    const targetId = request.body?.targetId;
    if (!targetId) return sendError(reply, 400, 'INVALID_REQUEST', 'targetId is required.');
    await ctx.repo.setBlocked(user.userId, targetId, true);
    return { blocked: true };
  });

  app.delete<{ Params: { targetId: string } }>('/v1/blocks/:targetId', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    await ctx.repo.setBlocked(user.userId, request.params.targetId, false);
    return { blocked: false };
  });

  /**
   * Who this person has blocked, with names.
   *
   * Ids alone were enough while the only reader was the comment filter. A
   * screen where somebody undoes a mis-tap needs to say who they blocked, and
   * a list of uuids does not.
   */
  app.get('/v1/blocks', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    const ids = await ctx.repo.listBlocks(user.userId);
    const people = await Promise.all(
      ids.map(async (id) => ({
        userId: id,
        displayName: (await ctx.repo.getUser(id))?.displayName ?? '',
      })),
    );
    return { blocked: ids, people };
  });

  // --- Account (§33.9) ---

  app.get('/v1/me', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;

    const sessions = await ctx.repo.listSessions(user.userId);
    let turnsPlayed = 0;
    for (const session of sessions) turnsPlayed += (await ctx.repo.listTurns(session.sessionId)).length;

    return {
      userId: user.userId,
      displayName: user.displayName,
      handle: user.handle,
      email: user.email,
      isGuest: user.isGuest,
      avatarUrl: user.avatarUrl,
      ageVerified: user.ageVerified,
      createdAt: user.createdAt,
      settings: user.settings,
      stats: {
        storiesPlayed: new Set(sessions.map((s) => s.storyId)).size,
        turnsPlayed,
        worldsCreated: 0,
      },
    };
  });

  app.patch('/v1/me', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    const body = (request.body ?? {}) as Record<string, unknown>;

    const patch: Record<string, unknown> = {};
    if (typeof body.displayName === 'string') patch.displayName = body.displayName.slice(0, 40);
    if (typeof body.ageVerified === 'boolean') patch.ageVerified = body.ageVerified;
    if (body.settings && typeof body.settings === 'object') patch.settings = body.settings;

    // §37.3 — only on an actual change. A settings PATCH resends the whole
    // object, so emitting on every write would report a tier change every time
    // the player toggled haptics.
    const nextTier = (body.settings as { defaultQualityTier?: unknown } | undefined)?.defaultQualityTier;
    if (typeof nextTier === 'string' && nextTier !== user.settings.defaultQualityTier) {
      tracker(ctx, request, user).track('quality_tier_changed', {
        from: user.settings.defaultQualityTier,
        to: nextTier,
      });
    }

    const updated = await ctx.repo.updateUser(user.userId, patch);
    return updated;
  });

  /** Spec §6.5 — a guest's sessions and migratable grants follow them in. */
  app.post<{ Body: { guestUserId?: string; email?: string; displayName?: string } }>(
    '/v1/auth/guest-migrate',
    async (request, reply) => {
      const auth = await readAuth(ctx, request);
      if (auth.kind === 'EXPIRED') {
        return sendError(reply, 401, 'TOKEN_EXPIRED', 'Your session expired. Sign in again.');
      }
      if (auth.kind !== 'OK') {
        return sendError(reply, 401, 'UNAUTHENTICATED', 'Provide the new account token.');
      }
      if (auth.user.isGuest) {
        return sendError(reply, 400, 'INVALID_REQUEST', 'Authenticate first, then migrate.');
      }

      const guestUserId = request.body?.guestUserId;
      let user = await ctx.repo.getUser(auth.user.userId);
      if (!user) {
        user = newUserRecord(auth.user.userId, false, auth.user.email ?? request.body?.email ?? null);
        if (request.body?.displayName) user.displayName = request.body.displayName;
        await ctx.repo.createUser(user);
        await ctx.wallet.grantNewUser(auth.user.userId);
      }

      if (!guestUserId) return { migrated: false, sessionsMoved: 0 };

      const guest = await ctx.repo.getUser(guestUserId);
      // Only an actual guest may be absorbed, and only once (§6.5 dedupe).
      if (!guest?.isGuest || user.migratedFromGuestId) {
        return { migrated: false, sessionsMoved: 0 };
      }

      const sessions = await ctx.repo.listSessions(guestUserId);
      for (const session of sessions) {
        await ctx.repo.updateSession(session.sessionId, { userId: auth.user.userId } as Partial<SessionRecord>);
      }

      // Spec §6.5 — grants migrate; purchases are never duplicated. A guest
      // cannot have purchased, so only the new-user grant is in play, and the
      // new account already received its own.
      await ctx.repo.updateUser(auth.user.userId, { migratedFromGuestId: guestUserId });
      // Before the delete, which would cascade them away.
      await ctx.repo.moveRelicRolls(guestUserId, auth.user.userId);
      await ctx.repo.deleteUser(guestUserId);

      // §6.5 — tell the vendor these two ids are one person, before the event
      // that says so. Without the merge every chart breaks exactly here: the
      // trial belongs to `guest_…` and the account to the real id, and no
      // retention or conversion query can see across the moment that matters.
      ctx.analytics.aliasGuest?.(guestUserId, auth.user.userId);
      tracker(ctx, request, user).track('guest_account_migrated', {
        sessionsMoved: sessions.length,
      });

      return { migrated: true, sessionsMoved: sessions.length };
    },
  );

  app.post('/v1/account/deletion-request', async (request, reply) => {
    const user = await requireUser(ctx, request, reply);
    if (!user) return reply;
    await ctx.repo.updateUser(user.userId, { deletionRequestedAt: new Date().toISOString() });
    // Spec §23.3 — the account is removed from the product immediately; the
    // ledger is retained for financial audit and purged by a separate workflow.
    await ctx.repo.deleteUser(user.userId);
    return { deleted: true, purgeCompletesWithinDays: 30 };
  });

  // --- Helpers ---

  async function loadSession(
    sessionId: string,
    request: Parameters<typeof requireUser>[1],
    reply: Parameters<typeof requireUser>[2],
  ) {
    const user = await requireUser(ctx, request, reply);
    if (!user) return null;

    const session = await ctx.repo.getSession(sessionId);
    // A session belonging to someone else is reported as missing, not forbidden,
    // so ids cannot be probed.
    if (!session || session.userId !== user.userId) {
      sendError(reply, 404, 'NOT_FOUND', 'That session does not exist.');
      return null;
    }

    const story = await ctx.repo.getStoryVersion(session.storyVersionId);
    const state = await ctx.repo.getState(sessionId);
    if (!story || !state) {
      sendError(reply, 500, 'SESSION_CORRUPT', 'That session could not be loaded.');
      return null;
    }

    return { user, session, story, state };
  }

  return Object.assign(app, { ctx, hub });
}

/**
 * Spec §7.4 — launch ranking.
 *
 * Deliberately not "sort by runs": that makes incumbents permanent winners. This
 * scores engagement rates rather than volume, penalises hides and reports, and
 * applies Bayesian shrinkage toward a prior so a world with three great runs
 * does not outrank one with three thousand good ones.
 *
 * The full multi-window formula runs as an offline rollup job; this is the fast
 * read-path approximation over the same signals.
 */
const RANKING_PRIOR_WEIGHT = 500;
const RANKING_PRIOR_RATE = 0.25;

export function scoreStory(signals: StorySignals): number {
  const runs = Math.max(1, signals.runs);

  const likeRate = signals.likes / runs;
  const saveRate = signals.saves / runs;
  const hideRate = signals.hides / Math.max(1, signals.impressions);
  const reportRate = signals.reports / runs;

  const raw = 0.5 * likeRate + 0.5 * saveRate - 8 * hideRate - 15 * reportRate;

  // Shrink toward the prior in proportion to how little evidence there is.
  return (raw * signals.runs + RANKING_PRIOR_RATE * RANKING_PRIOR_WEIGHT) / (signals.runs + RANKING_PRIOR_WEIGHT);
}

function rankStories(entries: readonly RankedEntry[]): StorySummary[] {
  return [...entries]
    .sort(
      (a, b) =>
        scoreStory(b.signals) + (b.summary.official ? 0.05 : 0) -
          (scoreStory(a.signals) + (a.summary.official ? 0.05 : 0)) ||
        a.summary.title.localeCompare(b.summary.title),
    )
    .map((e) => e.summary);
}

interface RankedEntry {
  readonly summary: StorySummary;
  readonly signals: StorySignals;
}
