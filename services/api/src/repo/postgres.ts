import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { isLocale, type Locale } from '@plotbreak/i18n';
import {
  GameEvent,
  GameState,
  StoryDraft,
  LedgerEntry,
  MemoryFact,
  StoryVersion,
  TurnRecord,
  ArcCarry,
  type StoryArc,
  registerWorldText,
} from '@plotbreak/contracts';
import type {
  ActivityWindows,
  IdempotencyRecord,
  ReportRecord,
  ModerationQueueItem,
  ClientErrorRecord,
  ClientErrorGroup,
  Repository,
  SessionRecord,
  StoryActivity,
  StoryComment,
  StoryEditorial,
  StorySignals,
  StoryTextRow,
  UserBadgeRow,
  RelicRollRow,
  TowerRunRow,
  TowerRunFinish,
  DiscordLinkRow,
  DiscordLinkResult,
  StoryRequestRow,
  SubscriptionRow,
  UserRecord,
  PureMessage,
  PurchaseTransaction,
} from './types.js';
import { EMPTY_ACTIVITY, EMPTY_SIGNALS, AUTO_HIDE_REPORTS } from './types.js';

/** A `story_version_text` row, in the shape the rest of the service uses. */
function storyTextRow(row: {
  story_version_id: string;
  locale: string;
  status: string;
  text: unknown;
  missing: string[] | null;
  attempts: number;
  error: string | null;
}): StoryTextRow {
  return {
    storyVersionId: row.story_version_id,
    locale: row.locale as 'en' | 'fr',
    status: row.status as StoryTextRow['status'],
    text: (row.text ?? {}) as Record<string, string | readonly string[]>,
    missing: row.missing ?? [],
    attempts: row.attempts,
    error: row.error,
  };
}

/**
 * The production persistence adapter (spec §34, §35).
 *
 * Everything a run consists of lives in Postgres: the profile, the session, the
 * authoritative game state and every snapshot behind it, the turn log, the
 * append-only event log, memory, the wallet ledger, idempotency keys and the
 * social and safety tables. Restarting the API, redeploying it, or signing in
 * on a different phone changes nothing a player can see.
 *
 * Two rules the schema enforces rather than trusting the code to remember:
 *
 * 1. `saveState` is a compare-and-set on `story_sessions.revision`. Two turns
 *    racing on the same session cannot both commit; the loser gets `false` and
 *    the route turns that into a 409 with the current revision (§17.4).
 * 2. `wallet_ledger` is append-only with a unique index on
 *    (account_id, idempotency_key), so a retried purchase or grant can be
 *    written twice and credited once (§20.7).
 *
 * State is stored as one jsonb document per revision rather than shredded
 * across the normalised runtime tables. The document is the authority and it is
 * read whole every turn; the normalised tables exist for analytics, and a
 * mapper that had to keep eight tables in step with one contract would drift
 * the first time somebody added a field.
 */

/** How far back a player can fork. Matches MemoryRepository. */
const MAX_SNAPSHOTS = 60;

export interface PostgresRepositoryOptions {
  readonly connectionString: string;
  /** Supabase requires TLS; a local cluster does not offer it. */
  readonly ssl?: boolean;
  readonly maxConnections?: number;
}

interface CommentRow {
  comment_id: string; story_id: string; user_id: string | null; author_name: string;
  body: string; kind: string; spoiler: boolean; likes: number; created_at: Date;
}

function toComment(r: CommentRow): StoryComment {
  return {
    commentId: r.comment_id,
    storyId: r.story_id,
    userId: r.user_id,
    authorName: r.author_name,
    body: r.body,
    kind: r.kind === 'SEEDED' ? 'SEEDED' : 'USER',
    spoiler: r.spoiler,
    likes: r.likes,
    createdAt: r.created_at.toISOString(),
  };
}

export class PostgresRepository implements Repository {
  readonly #pool: Pool;

  constructor(options: PostgresRepositoryOptions) {
    this.#pool = new Pool({
      connectionString: options.connectionString,
      ssl: options.ssl ? { rejectUnauthorized: false } : undefined,
      max: options.maxConnections ?? 10,
      // A turn holds a connection for as long as the model takes to answer.
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }

  /**
   * Fails at boot rather than on the first player's first request.
   *
   * Checks the schema is actually there, not merely that the database answers:
   * pointing at an empty Postgres is a much easier mistake than pointing at a
   * wrong one, and it produces a 500 on the first turn instead of a message
   * saying what to run.
   */
  async ping(): Promise<void> {
    await this.#pool.query('SELECT 1');

    const { rows } = await this.#pool.query<{ present: boolean }>(
      `SELECT to_regclass('public.story_sessions') IS NOT NULL AS present`,
    );
    if (!rows[0]?.present) {
      throw new Error(
        'DATABASE_URL points at a database with no schema. Run `npm run migrate` against it first.',
      );
    }

    const { rows: catalog } = await this.#pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM story_versions`,
    );
    if (catalog[0]?.count === '0') {
      throw new Error(
        'The database has the schema but no worlds. Run `npm run migrate` to seed the official catalog.',
      );
    }
  }

  async #tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  // --- Catalog -------------------------------------------------------------

  /**
   * The catalogue, cached in memory.
   *
   * A world definition is a large JSON document, and the whole catalogue is
   * about 1.1 MB. `/v1/discover`, `/v1/bootstrap` and every story page called
   * this on every request, so each of those screens spent roughly 1.3 seconds
   * pulling the same megabyte across the continent from Supabase and parsing
   * twenty-three Zod schemas — before rendering anything. That is the lag the
   * app has had since it moved off local fixtures.
   *
   * Published versions are immutable, so the only thing that changes this is a
   * migration adding a new one. A short TTL picks that up without a restart and
   * without anybody having to remember to invalidate anything.
   */
  #catalogue: { at: number; stories: StoryVersion[] } | null = null;

  static readonly CATALOGUE_TTL_MS = 60_000;


  /**
   * Version ids whose overlay rows have already been looked up.
   *
   * Without it, a world with no translation yet is a database round trip on
   * every single load — and the common case at launch is exactly that.
   */
  readonly #textLoaded = new Set<string>();

  /**
   * Put a player-made world's translations where `localizeStory` will find them.
   *
   * Registered under the **version id**, which is the key `localizeStory` tries
   * first. `WorldText.storyId` therefore carries a version id here; the field
   * is the registry's key rather than a claim about which story this is, and
   * the fixtures keep using it the other way for official worlds.
   */
  async #registerText(stories: readonly StoryVersion[]): Promise<void> {
    // Official worlds' French is compiled into the bundle by the fixture
    // modules. Going to the database for it would be a query that can only
    // ever return nothing.
    const wanted = stories.filter((story) => !story.official && !this.#textLoaded.has(story.id));
    if (wanted.length === 0) return;

    const ids = wanted.map((story) => story.id);
    try {
      const { rows } = await this.#pool.query<{ story_version_id: string; locale: Locale; text: unknown }>(
        `SELECT story_version_id, locale, text FROM story_version_text
          WHERE story_version_id = ANY($1::text[]) AND status = 'ready'`,
        [ids],
      );
      for (const row of rows) {
        registerWorldText(row.locale, {
          storyId: row.story_version_id,
          text: (row.text ?? {}) as Record<string, string | readonly string[]>,
        });
      }
      for (const id of ids) this.#textLoaded.add(id);
    } catch (error) {
      // A world reads in its source language rather than not at all. Worth a
      // line in the log, never worth failing the catalogue for.
      console.warn(`story_version_text: could not load overlays. ${(error as Error).message}`);
    }
  }

  async getStoryText(storyVersionId: string): Promise<StoryTextRow[]> {
    const { rows } = await this.#pool.query(
      `SELECT story_version_id, locale, status, text, missing, attempts, error
         FROM story_version_text WHERE story_version_id = $1`,
      [storyVersionId],
    );
    return rows.map(storyTextRow);
  }

  async putStoryText(entry: StoryTextRow): Promise<void> {
    await this.#pool.query(
      `INSERT INTO story_version_text
         (story_version_id, locale, text, status, missing, attempts, error, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now())
       ON CONFLICT (story_version_id, locale) DO UPDATE
         SET text = EXCLUDED.text, status = EXCLUDED.status, missing = EXCLUDED.missing,
             attempts = EXCLUDED.attempts, error = EXCLUDED.error, updated_at = now()`,
      [
        entry.storyVersionId,
        entry.locale,
        JSON.stringify(entry.text),
        entry.status,
        entry.missing,
        entry.attempts,
        entry.error,
      ],
    );
    // The next load has to see it rather than the empty answer cached earlier.
    this.#textLoaded.delete(entry.storyVersionId);
    if (entry.status === 'ready') {
      registerWorldText(entry.locale, { storyId: entry.storyVersionId, text: entry.text });
    }
  }

  async listPendingStoryText(limit: number): Promise<StoryTextRow[]> {
    const { rows } = await this.#pool.query(
      `SELECT story_version_id, locale, status, text, missing, attempts, error
         FROM story_version_text
        WHERE status <> 'ready'
        ORDER BY updated_at
        LIMIT $1`,
      [limit],
    );
    return rows.map(storyTextRow);
  }

  async listStories(): Promise<StoryVersion[]> {
    const fresh =
      this.#catalogue && Date.now() - this.#catalogue.at < PostgresRepository.CATALOGUE_TTL_MS;
    if (fresh && this.#catalogue) return this.#catalogue.stories;

    // One row per world: the newest version of each. Without DISTINCT ON this
    // returned every version ever published, so the moment a world had a
    // second version it appeared twice in Discover — the same cover, the same
    // title, two cards.
    const { rows } = await this.#pool.query<{
      story_id: string;
      version: number;
      definition: unknown;
    }>(
      // PUBLISHED only. A creator's own world is reachable by id the moment
      // they publish it, but it does not enter Discover until they make it
      // public — and a world they have taken down must leave.
      `SELECT DISTINCT ON (v.story_id) v.story_id, v.version, v.definition
         FROM story_versions v
         JOIN stories s ON s.story_id = v.story_id
        WHERE s.status = 'PUBLISHED' AND s.deleted_at IS NULL
        ORDER BY v.story_id, v.version DESC`,
    );
    const stories: StoryVersion[] = [];
    for (const row of rows) {
      const story = await this.#parseOrFallBack(row);
      if (story) stories.push(story);
    }
    await this.#registerText(stories);
    this.#catalogue = { at: Date.now(), stories };
    return stories;
  }

  /**
   * A published version this build's contract cannot parse must not take the
   * whole catalogue down with it.
   *
   * It happened: a migrate run from a machine with an unpushed contract change
   * published versions carrying a field this server had never heard of, and
   * `/v1/discover` and `/v1/bootstrap` answered 500 for every world — the app
   * said "offline" while `/health` said fine. One `.strict()` rejection in one
   * row was the whole screen.
   *
   * So a bad newest version is logged and skipped, and the world is served from
   * its newest version that does parse. Sessions pinned to the bad version stay
   * broken (`getStoryVersion` is still strict); they were started by whoever
   * published it.
   */
  async #parseOrFallBack(row: {
    story_id: string;
    version: number;
    definition: unknown;
  }): Promise<StoryVersion | null> {
    const parsed = StoryVersion.safeParse(row.definition);
    if (parsed.success) return parsed.data;
    console.warn(
      `story_versions: ${row.story_id} v${row.version} does not match this build's contract; ` +
        `serving an older version. ${summarizeIssues(parsed.error)}`,
    );
    const { rows } = await this.#pool.query<{ version: number; definition: unknown }>(
      `SELECT version, definition FROM story_versions
       WHERE story_id = $1 AND version < $2 ORDER BY version DESC`,
      [row.story_id, row.version],
    );
    for (const older of rows) {
      const attempt = StoryVersion.safeParse(older.definition);
      if (attempt.success) return attempt.data;
      console.warn(
        `story_versions: ${row.story_id} v${older.version} does not parse either. ${summarizeIssues(attempt.error)}`,
      );
    }
    console.warn(`story_versions: no version of ${row.story_id} parses; hidden from the catalogue.`);
    return null;
  }

  async getStoryVersion(storyVersionId: string): Promise<StoryVersion | null> {
    const { rows } = await this.#pool.query<{ definition: unknown }>(
      `SELECT definition FROM story_versions WHERE story_version_id = $1`,
      [storyVersionId],
    );
    if (!rows[0]) return null;
    const story = StoryVersion.parse(rows[0].definition);
    await this.#registerText([story]);
    return story;
  }

  async getStoryByStoryId(storyId: string): Promise<StoryVersion | null> {
    // Served from the catalogue cache when it is warm: this is one of the
    // twenty-three rows that call already fetched, and a story page asking for
    // it separately was a second trip for data already in memory.
    const cached = this.#catalogue?.stories.find((story) => story.storyId === storyId);
    if (cached && Date.now() - (this.#catalogue?.at ?? 0) < PostgresRepository.CATALOGUE_TTL_MS) {
      return cached;
    }
    // Published versions are immutable, so "the story" is its highest version.
    const { rows } = await this.#pool.query<{
      story_id: string;
      version: number;
      definition: unknown;
    }>(
      `SELECT story_id, version, definition FROM story_versions
       WHERE story_id = $1 ORDER BY version DESC LIMIT 1`,
      [storyId],
    );
    if (!rows[0]) return null;
    const story = await this.#parseOrFallBack(rows[0]);
    if (story) await this.#registerText([story]);
    return story;
  }

  async getSignals(storyId: string): Promise<StorySignals> {
    const { rows } = await this.#pool.query<StorySignals>(
      `SELECT runs, likes, saves, hides, reports, impressions, views
         FROM story_signals WHERE story_id = $1`,
      [storyId],
    );
    return rows[0] ?? { ...EMPTY_SIGNALS };
  }

  async getSignalsFor(storyIds: readonly string[]): Promise<Map<string, StorySignals>> {
    const found = new Map<string, StorySignals>();
    if (storyIds.length === 0) return found;
    const { rows } = await this.#pool.query<StorySignals & { story_id: string }>(
      `SELECT story_id, runs, likes, saves, hides, reports, impressions, views
         FROM story_signals WHERE story_id = ANY($1)`,
      [[...storyIds]],
    );
    for (const row of rows) {
      const { story_id, ...signals } = row;
      found.set(story_id, signals);
    }
    // A world nobody has touched yet has no row, and must still answer.
    for (const id of storyIds) if (!found.has(id)) found.set(id, { ...EMPTY_SIGNALS });
    return found;
  }

  /**
   * One query for the whole shelf: first-publish date, and distinct players and
   * likes inside the two windows.
   *
   * The first-publish date is `MIN(story_versions.published_at)`, falling back
   * to `stories.created_at`. `migrate` writes `COALESCE(fixture.publishedAt,
   * now())` into every version it inserts, so a fixture with no `publishedAt`
   * (Hush House, Uncounted, Window Seven) gets a fresh date on each revision;
   * the earliest version still carries the day it really went live. A
   * player-made world's latest version is the day it was last republished, which
   * is why this never reads the newest one.
   *
   * `story_sessions.created_at` is when a run started (`last_played_at` moves
   * every turn), so a player counts once per world however long they play.
   */
  async getStoryActivity(
    storyIds: readonly string[],
    windows: ActivityWindows,
  ): Promise<Map<string, StoryActivity>> {
    const found = new Map<string, StoryActivity>();
    if (storyIds.length === 0) return found;
    const { rows } = await this.#pool.query<{
      story_id: string;
      first_published_at: Date | null;
      recent_players: string;
      recent_likes: string;
      week_players: string;
      week_likes: string;
    }>(
      `WITH ids AS (SELECT DISTINCT unnest($1::text[]) AS story_id),
            firsts AS (
              SELECT s.story_id, COALESCE(MIN(v.published_at), s.created_at) AS first_published_at
                FROM stories s
                LEFT JOIN story_versions v ON v.story_id = s.story_id
               WHERE s.story_id = ANY($1::text[])
               GROUP BY s.story_id, s.created_at
            ),
            plays AS (
              SELECT story_id,
                     COUNT(DISTINCT user_id) FILTER (WHERE created_at >= $2::timestamptz) AS recent_players,
                     COUNT(DISTINCT user_id) AS week_players
                FROM story_sessions
               WHERE story_id = ANY($1::text[]) AND created_at >= $3::timestamptz
               GROUP BY story_id
            ),
            likes AS (
              SELECT story_id,
                     COUNT(*) FILTER (WHERE created_at >= $2::timestamptz) AS recent_likes,
                     COUNT(*) AS week_likes
                FROM story_likes
               WHERE story_id = ANY($1::text[]) AND created_at >= $3::timestamptz
               GROUP BY story_id
            )
       SELECT ids.story_id,
              f.first_published_at,
              COALESCE(p.recent_players, 0)::text AS recent_players,
              COALESCE(l.recent_likes, 0)::text   AS recent_likes,
              COALESCE(p.week_players, 0)::text   AS week_players,
              COALESCE(l.week_likes, 0)::text     AS week_likes
         FROM ids
         LEFT JOIN firsts f ON f.story_id = ids.story_id
         LEFT JOIN plays  p ON p.story_id = ids.story_id
         LEFT JOIN likes  l ON l.story_id = ids.story_id`,
      [[...storyIds], windows.recentSince.toISOString(), windows.weekSince.toISOString()],
    );
    for (const row of rows) {
      found.set(row.story_id, {
        firstPublishedAt: row.first_published_at ? row.first_published_at.toISOString() : null,
        recentPlayers: Number(row.recent_players),
        recentLikes: Number(row.recent_likes),
        weekPlayers: Number(row.week_players),
        weekLikes: Number(row.week_likes),
      });
    }
    for (const id of storyIds) if (!found.has(id)) found.set(id, { ...EMPTY_ACTIVITY });
    return found;
  }

  async bumpSignal(storyId: string, key: keyof StorySignals, delta: number): Promise<void> {
    // The column set is closed and checked here rather than interpolated from a
    // caller's string, so this cannot become an injection point.
    if (!Object.hasOwn(EMPTY_SIGNALS, key)) throw new Error(`Unknown signal ${key}`);
    await this.#pool.query(
      `INSERT INTO story_signals (story_id, ${key}) VALUES ($1, GREATEST(0, $2))
       ON CONFLICT (story_id) DO UPDATE SET ${key} = GREATEST(0, story_signals.${key} + $2),
                                            updated_at = now()`,
      [storyId, delta],
    );
  }

  // --- Likes ---------------------------------------------------------------

  async setLiked(userId: string, storyId: string, liked: boolean): Promise<boolean> {
    if (liked) {
      // `ON CONFLICT DO NOTHING` is what makes this idempotent: the second tap
      // affects nothing and reports that it affected nothing, so the caller
      // knows not to move the counter.
      const { rowCount } = await this.#pool.query(
        `INSERT INTO story_likes (user_id, story_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [userId, storyId],
      );
      return (rowCount ?? 0) > 0;
    }
    const { rowCount } = await this.#pool.query(
      `DELETE FROM story_likes WHERE user_id = $1 AND story_id = $2`,
      [userId, storyId],
    );
    return (rowCount ?? 0) > 0;
  }

  async getLikes(userId: string): Promise<string[]> {
    const { rows } = await this.#pool.query<{ story_id: string }>(
      `SELECT story_id FROM story_likes WHERE user_id = $1`,
      [userId],
    );
    return rows.map((r) => r.story_id);
  }

  async countLikes(storyIds: readonly string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (storyIds.length === 0) return counts;
    // The real rows plus the curated floor. `story_signals.likes` carries the
    // seeded number a world launches with; `story_likes` carries the people.
    // Added rather than max-ed, so a real like always moves the number the
    // player is looking at.
    const { rows } = await this.#pool.query<{ story_id: string; n: string }>(
      `SELECT s.story_id,
              (COALESCE(sig.likes, 0) + COUNT(l.user_id))::text AS n
         FROM unnest($1::text[]) AS s(story_id)
         LEFT JOIN story_signals sig ON sig.story_id = s.story_id
         LEFT JOIN story_likes  l    ON l.story_id   = s.story_id
        GROUP BY s.story_id, sig.likes`,
      [[...storyIds]],
    );
    for (const row of rows) counts.set(row.story_id, Number(row.n));
    return counts;
  }

  // --- Comments ------------------------------------------------------------

  async listComments(storyId: string, sort: 'TOP' | 'NEW', limit: number): Promise<StoryComment[]> {
    const { rows } = await this.#pool.query<CommentRow>(
      `SELECT comment_id, story_id, user_id, author_name, body, kind, spoiler, likes, created_at
         FROM story_comments
        WHERE story_id = $1 AND deleted_at IS NULL
        ORDER BY ${sort === 'TOP' ? 'likes DESC, created_at DESC' : 'created_at DESC'}
        LIMIT $2`,
      [storyId, limit],
    );
    return rows.map(toComment);
  }

  async countComments(storyIds: readonly string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (storyIds.length === 0) return counts;
    const { rows } = await this.#pool.query<{ story_id: string; n: string }>(
      `SELECT story_id, COUNT(*)::text AS n FROM story_comments
        WHERE story_id = ANY($1) AND deleted_at IS NULL GROUP BY story_id`,
      [[...storyIds]],
    );
    for (const id of storyIds) counts.set(id, 0);
    for (const row of rows) counts.set(row.story_id, Number(row.n));
    return counts;
  }

  async addComment(c: StoryComment): Promise<void> {
    await this.#pool.query(
      `INSERT INTO story_comments
         (comment_id, story_id, user_id, author_name, body, kind, spoiler, likes, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [c.commentId, c.storyId, c.userId, c.authorName, c.body, c.kind, c.spoiler, c.likes, c.createdAt],
    );
  }

  async deleteComment(commentId: string, userId: string): Promise<boolean> {
    // Soft, and only your own. Scoped by `user_id` in the statement rather than
    // checked first, so there is no window between the check and the delete.
    const { rowCount } = await this.#pool.query(
      `UPDATE story_comments SET deleted_at = now()
        WHERE comment_id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [commentId, userId],
    );
    return (rowCount ?? 0) > 0;
  }

  async setCommentLiked(userId: string, commentId: string, liked: boolean): Promise<boolean> {
    const { rowCount } = liked
      ? await this.#pool.query(
          `INSERT INTO comment_likes (user_id, comment_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
          [userId, commentId],
        )
      : await this.#pool.query(`DELETE FROM comment_likes WHERE user_id = $1 AND comment_id = $2`, [
          userId,
          commentId,
        ]);
    const changed = (rowCount ?? 0) > 0;
    if (changed) {
      await this.#pool.query(
        `UPDATE story_comments SET likes = GREATEST(0, likes + $2) WHERE comment_id = $1`,
        [commentId, liked ? 1 : -1],
      );
    }
    return changed;
  }

  async likedCommentIds(userId: string, storyId: string): Promise<string[]> {
    const { rows } = await this.#pool.query<{ comment_id: string }>(
      `SELECT cl.comment_id FROM comment_likes cl
         JOIN story_comments c ON c.comment_id = cl.comment_id
        WHERE cl.user_id = $1 AND c.story_id = $2`,
      [userId, storyId],
    );
    return rows.map((r) => r.comment_id);
  }

  /**
   * File a report against a comment, and take it down if enough people agree.
   *
   * Returns whether this report was the one that hid it.
   *
   * A queue a human reads is not a moderation system when the team is two
   * people in two timezones. Apple asks for "timely responses"; the honest
   * reading of timely is *not eight hours from now, if somebody happens to
   * check.* So the threshold acts on its own, and the queue exists for the
   * review that follows rather than the takedown that precedes it.
   *
   * Hiding is `deleted_at` — the same soft delete an author gets — so nothing
   * is destroyed and `restoreComment` puts it back. That is deliberate: the
   * failure mode of a low threshold is a good comment hidden for a few hours,
   * and the failure mode of a high one is something vile in front of a
   * fourteen-year-old. Those are not the same size.
   */
  async reportComment(reportId: string, commentId: string, reporterId: string, reason: string): Promise<boolean> {
    await this.#pool.query(
      `INSERT INTO comment_reports (report_id, comment_id, reporter_id, reason)
       VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [reportId, commentId, reporterId, reason],
    );

    // UNIQUE (comment_id, reporter_id) means this is already distinct people,
    // not one person tapping report four times.
    const { rows } = await this.#pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM comment_reports WHERE comment_id = $1`,
      [commentId],
    );
    if (Number(rows[0]?.n ?? 0) < AUTO_HIDE_REPORTS) return false;

    const hidden = await this.#pool.query(
      `UPDATE story_comments SET deleted_at = now()
        WHERE comment_id = $1 AND deleted_at IS NULL
        RETURNING comment_id`,
      [commentId],
    );
    // Already down — an author delete, or a second reporter racing the first.
    // Either way this report did not do it and must not open a second case.
    if (hidden.rowCount === 0) return false;

    await this.#pool.query(
      `INSERT INTO moderation_cases (subject_type, subject_id, severity, status)
       VALUES ('COMMENT', $1, 'HIGH', 'OPEN')`,
      [commentId],
    );
    return true;
  }

  /**
   * Put back a comment the threshold took down, and close its case.
   *
   * Both halves, because restoring *is* the decision. Clearing `deleted_at`
   * alone leaves an OPEN case pointing at a comment that is visible again, so
   * the queue keeps handing back something already settled and the next person
   * through it cannot tell what still needs doing.
   */
  async restoreComment(commentId: string): Promise<void> {
    await this.#pool.query(
      `UPDATE story_comments SET deleted_at = NULL WHERE comment_id = $1`,
      [commentId],
    );
    await this.#pool.query(
      `UPDATE moderation_cases SET status = 'RESOLVED', resolved_at = now()
        WHERE subject_id = $1 AND status = 'OPEN'`,
      [commentId],
    );
  }

  /**
   * Everything waiting on a person, newest first.
   *
   * Two tables feed this. `moderation_cases` is what the threshold opens when
   * it hides something; `reports` is what a player files against a story, a
   * turn, an image or an account. They are different shapes and both are the
   * queue, so they arrive here as one list.
   */
  async listModerationQueue(limit = 100): Promise<ModerationQueueItem[]> {
    const { rows } = await this.#pool.query<{
      kind: string;
      id: string;
      subject_type: string;
      subject_id: string;
      detail: string;
      reports: string;
      created_at: Date;
    }>(
      `SELECT 'CASE' AS kind, c.case_id AS id, c.subject_type, c.subject_id,
              COALESCE(s.body, '') AS detail,
              (SELECT COUNT(*)::text FROM comment_reports r WHERE r.comment_id = c.subject_id) AS reports,
              c.created_at
         FROM moderation_cases c
         LEFT JOIN story_comments s ON s.comment_id = c.subject_id
        WHERE c.status = 'OPEN'
        UNION ALL
       SELECT 'REPORT', report_id, target_type, target_id,
              reason || CASE WHEN details = '' THEN '' ELSE ' — ' || details END,
              '1', created_at
         FROM reports
        WHERE status = 'OPEN'
        ORDER BY created_at DESC
        LIMIT $1`,
      [limit],
    );
    return rows.map((r) => ({
      kind: r.kind as 'CASE' | 'REPORT',
      id: r.id,
      subjectType: r.subject_type,
      subjectId: r.subject_id,
      detail: r.detail,
      reports: Number(r.reports),
      createdAt: r.created_at.toISOString(),
    }));
  }

  /** Close a queue item. `UPHELD` leaves a hidden comment hidden. */
  async resolveModeration(kind: 'CASE' | 'REPORT', id: string, upheld: boolean): Promise<void> {
    if (kind === 'CASE') {
      await this.#pool.query(
        `UPDATE moderation_cases SET status = 'RESOLVED', resolved_at = now() WHERE case_id = $1`,
        [id],
      );
      return;
    }
    await this.#pool.query(
      `UPDATE reports SET status = $2 WHERE report_id = $1`,
      [id, upheld ? 'ACTIONED' : 'DISMISSED'],
    );
  }

  async countRecentComments(userId: string, since: Date): Promise<number> {
    const { rows } = await this.#pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM story_comments WHERE user_id = $1 AND created_at >= $2`,
      [userId, since.toISOString()],
    );
    return Number(rows[0]?.n ?? 0);
  }

  // --- Editorial placement -------------------------------------------------

  async getEditorial(): Promise<StoryEditorial[]> {
    const { rows } = await this.#pool.query<{
      story_id: string;
      featured_rank: number | null;
      staff_pick: boolean;
    }>(`SELECT story_id, featured_rank, staff_pick FROM story_editorial`);
    return rows.map((r) => ({
      storyId: r.story_id,
      featuredRank: r.featured_rank,
      staffPick: r.staff_pick,
    }));
  }

  // --- Relics --------------------------------------------------------------

  async getRelicRolls(userId: string): Promise<RelicRollRow[]> {
    const { rows } = await this.#pool.query<{
      session_id: string; story_id: string; moment_id: string; relic_id: string | null; turn_index: number; rolled_at: Date;
    }>(
      `SELECT session_id, story_id, moment_id, relic_id, turn_index, rolled_at
         FROM relic_rolls WHERE user_id = $1 ORDER BY rolled_at DESC`,
      [userId],
    );
    return rows.map((r) => ({
      userId,
      sessionId: r.session_id,
      storyId: r.story_id,
      momentId: r.moment_id,
      relicId: r.relic_id,
      turnIndex: r.turn_index,
      rolledAt: r.rolled_at.toISOString(),
    }));
  }

  async recordRelicRoll(row: RelicRollRow): Promise<boolean> {
    // The unique (session_id, moment_id) key is the whole once-per-run rule.
    const { rowCount } = await this.#pool.query(
      `INSERT INTO relic_rolls (user_id, session_id, story_id, moment_id, relic_id, turn_index, rolled_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (session_id, moment_id) DO NOTHING`,
      [row.userId, row.sessionId, row.storyId, row.momentId, row.relicId, row.turnIndex, row.rolledAt],
    );
    return (rowCount ?? 0) > 0;
  }

  // --- The Tower ------------------------------------------------------------

  async getTowerRun(userId: string, day: string): Promise<TowerRunRow | null> {
    const { rows } = await this.#pool.query(`SELECT * FROM tower_runs WHERE user_id = $1 AND day = $2 AND NOT practice`, [userId, day]);
    return rows[0] ? towerRow(rows[0]) : null;
  }

  async getTowerRunById(runId: string): Promise<TowerRunRow | null> {
    const { rows } = await this.#pool.query(`SELECT * FROM tower_runs WHERE run_id = $1`, [runId]);
    return rows[0] ? towerRow(rows[0]) : null;
  }

  async insertTowerRun(r: TowerRunRow): Promise<boolean> {
    // The unique (user_id, day) key is the whole one-a-day rule.
    const { rowCount } = await this.#pool.query(
      `INSERT INTO tower_runs (run_id, user_id, day, seed, fee, free, started_at, last_seen_at, last_floor, app_version,
         practice, streak, modifier, character_id, start_floor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7,1,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (user_id, day) WHERE NOT practice DO NOTHING`,
      [r.runId, r.userId, r.day, r.seed, r.fee, r.free, r.startedAt, r.appVersion, r.practice, r.streak, r.modifier, r.characterId, r.startFloor],
    );
    return (rowCount ?? 0) > 0;
  }

  async checkpointTowerRun(runId: string, inputs: unknown, lastFloor: number, at: string): Promise<void> {
    await this.#pool.query(
      `UPDATE tower_runs SET inputs = $2, last_floor = GREATEST(last_floor, $3), last_seen_at = $4
       WHERE run_id = $1 AND finished_at IS NULL`,
      [runId, JSON.stringify(inputs), lastFloor, at],
    );
  }

  async finishTowerRun(runId: string, f: TowerRunFinish): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      `UPDATE tower_runs SET finished_at = $2, fell_on = $3, cleared = $4, reward = $5, abandoned = $6, suspicious = $7,
         ticks = $8, real_ms = $9, boons = $10, floors = $11, inputs = $12, last_floor = $13, last_seen_at = $2
       WHERE run_id = $1 AND finished_at IS NULL`,
      [runId, f.finishedAt, f.fellOn, f.cleared, f.reward, f.abandoned, f.suspicious, f.ticks, f.realMs, f.boons,
        JSON.stringify(f.floors ?? null), JSON.stringify(f.inputs ?? null), f.lastFloor],
    );
    return (rowCount ?? 0) > 0;
  }

  async listUnfinishedTowerRuns(userId: string, beforeDay: string): Promise<TowerRunRow[]> {
    const { rows } = await this.#pool.query(
      `SELECT * FROM tower_runs WHERE user_id = $1 AND NOT practice AND finished_at IS NULL AND day < $2`,
      [userId, beforeDay],
    );
    return rows.map(towerRow);
  }

  async bestTowerFloor(userId: string): Promise<number> {
    const { rows } = await this.#pool.query<{ best: number | null }>(
      `SELECT max(CASE WHEN cleared THEN 31 ELSE fell_on END)::int AS best FROM tower_runs WHERE user_id = $1 AND NOT practice`,
      [userId],
    );
    return rows[0]?.best ?? 0;
  }

  async listTowerDays(userId: string, limit: number): Promise<string[]> {
    const { rows } = await this.#pool.query<{ d: string }>(
      `SELECT to_char(day, 'YYYY-MM-DD') d FROM tower_runs WHERE user_id = $1 AND NOT practice ORDER BY day DESC LIMIT $2`,
      [userId, limit],
    );
    return rows.map((r) => r.d);
  }

  async practiceCreditsOn(userId: string, day: string): Promise<number> {
    const { rows } = await this.#pool.query<{ n: number }>(
      `SELECT coalesce(sum(reward), 0)::int n FROM tower_runs WHERE user_id = $1 AND practice AND day = $2`,
      [userId, day],
    );
    return rows[0]?.n ?? 0;
  }

  async getTowerCharacters(userId: string): Promise<string[]> {
    const { rows } = await this.#pool.query<{ character_id: string }>(
      `SELECT character_id FROM tower_characters WHERE user_id = $1 ORDER BY bought_at`, [userId]);
    return rows.map((r) => r.character_id);
  }

  async addTowerCharacter(userId: string, characterId: string, at: string): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      `INSERT INTO tower_characters (user_id, character_id, bought_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [userId, characterId, at]);
    return (rowCount ?? 0) > 0;
  }

  async getSelectedTowerCharacter(userId: string): Promise<string | null> {
    const { rows } = await this.#pool.query<{ character_id: string }>(
      `SELECT character_id FROM tower_profiles WHERE user_id = $1`, [userId]);
    return rows[0]?.character_id ?? null;
  }

  async setSelectedTowerCharacter(userId: string, characterId: string, at: string): Promise<void> {
    await this.#pool.query(
      `INSERT INTO tower_profiles (user_id, character_id, updated_at) VALUES ($1,$2,$3)
       ON CONFLICT (user_id) DO UPDATE SET character_id = $2, updated_at = $3`,
      [userId, characterId, at]);
  }

  async getTowerTimezone(userId: string): Promise<{ tz: string; changedAt: string } | null> {
    const { rows } = await this.#pool.query<{ tz: string | null; tz_changed_at: Date | null }>(
      `SELECT tz, tz_changed_at FROM tower_profiles WHERE user_id = $1`, [userId]);
    const r = rows[0];
    return r?.tz ? { tz: r.tz, changedAt: (r.tz_changed_at ?? new Date(0)).toISOString() } : null;
  }

  async setTowerTimezone(userId: string, tz: string, at: string): Promise<void> {
    await this.#pool.query(
      `INSERT INTO tower_profiles (user_id, tz, tz_changed_at, updated_at) VALUES ($1,$2,$3,$3)
       ON CONFLICT (user_id) DO UPDATE SET tz = $2, tz_changed_at = $3, updated_at = $3`,
      [userId, tz, at]);
  }

  async towerStandings(day: string, reached: number): Promise<{ total: number; below: number }> {
    const { rows } = await this.#pool.query<{ total: number; below: number }>(
      `SELECT count(*)::int total,
              count(*) FILTER (WHERE (CASE WHEN cleared THEN 31 ELSE fell_on END) < $2)::int below
       FROM tower_runs WHERE day = $1 AND NOT practice AND finished_at IS NOT NULL`,
      [day, reached]);
    return rows[0] ?? { total: 0, below: 0 };
  }

  async listTowerBridges(userId: string, limit: number): Promise<string[]> {
    const { rows } = await this.#pool.query<{ d: string }>(
      `SELECT to_char(day, 'YYYY-MM-DD') d FROM tower_streak_bridges WHERE user_id = $1 ORDER BY day DESC LIMIT $2`,
      [userId, limit]);
    return rows.map((r) => r.d);
  }

  async addTowerBridges(userId: string, days: readonly string[], cost: number, at: string): Promise<void> {
    for (const day of days) {
      await this.#pool.query(
        `INSERT INTO tower_streak_bridges (user_id, day, cost, created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [userId, day, cost, at]);
    }
  }

  async moveRelicRolls(fromUserId: string, toUserId: string): Promise<void> {
    await this.#pool.query(`UPDATE relic_rolls SET user_id = $2 WHERE user_id = $1`, [fromUserId, toUserId]);
  }

  // --- Badges --------------------------------------------------------------

  async getBadges(userId: string): Promise<UserBadgeRow[]> {
    const { rows } = await this.#pool.query<{
      badge_id: string; progress: number; unlocked_at: Date | null; claimed_at: Date | null;
    }>(
      `SELECT badge_id, progress, unlocked_at, claimed_at FROM user_badges WHERE user_id = $1`,
      [userId],
    );
    return rows.map((r) => ({
      userId,
      badgeId: r.badge_id,
      progress: r.progress,
      unlockedAt: r.unlocked_at?.toISOString() ?? null,
      claimedAt: r.claimed_at?.toISOString() ?? null,
    }));
  }

  async upsertBadge(row: UserBadgeRow): Promise<void> {
    await this.#pool.query(
      `INSERT INTO user_badges (user_id, badge_id, progress, unlocked_at, claimed_at, updated_at)
       VALUES ($1,$2,$3,$4,$5, now())
       ON CONFLICT (user_id, badge_id) DO UPDATE
         SET progress = GREATEST(user_badges.progress, EXCLUDED.progress),
             -- Never re-stamp an unlock. The first time is the time it happened.
             unlocked_at = COALESCE(user_badges.unlocked_at, EXCLUDED.unlocked_at),
             updated_at = now()`,
      [row.userId, row.badgeId, row.progress, row.unlockedAt, row.claimedAt],
    );
  }

  async claimBadge(userId: string, badgeId: string, at: string): Promise<boolean> {
    // The `claimed_at IS NULL` in the WHERE is the whole guarantee: two
    // simultaneous claims race, one updates a row, the other updates nothing,
    // and only the winner is paid.
    const { rowCount } = await this.#pool.query(
      `UPDATE user_badges SET claimed_at = $3, updated_at = now()
        WHERE user_id = $1 AND badge_id = $2 AND unlocked_at IS NOT NULL AND claimed_at IS NULL`,
      [userId, badgeId, at],
    );
    return (rowCount ?? 0) > 0;
  }

  // --- Discord quest -------------------------------------------------------

  // --- Plotbreak Pass -----------------------------------------------------

  async upsertSubscription(row: SubscriptionRow): Promise<void> {
    // The owner is whoever synced it first, and the expiry only moves forward:
    // StoreKit redelivers old transactions, and one arriving late must not
    // shorten a pass that has renewed since.
    await this.#pool.query(
      `INSERT INTO subscriptions (original_transaction_id, user_id, product_id, platform, environment, expires_at, revoked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (original_transaction_id) DO UPDATE SET
         expires_at = GREATEST(subscriptions.expires_at, EXCLUDED.expires_at),
         revoked_at = EXCLUDED.revoked_at,
         updated_at = now()`,
      [row.originalTransactionId, row.userId, row.productId, row.platform, row.environment, row.expiresAt, row.revokedAt],
    );
  }

  async listSubscriptions(userId: string): Promise<SubscriptionRow[]> {
    const { rows } = await this.#pool.query<{
      original_transaction_id: string; product_id: string; platform: SubscriptionRow['platform'];
      environment: SubscriptionRow['environment']; expires_at: Date; revoked_at: Date | null;
    }>(
      `SELECT original_transaction_id, product_id, platform, environment, expires_at, revoked_at
         FROM subscriptions WHERE user_id = $1 ORDER BY expires_at DESC`,
      [userId],
    );
    return rows.map((r) => ({
      originalTransactionId: r.original_transaction_id,
      userId,
      productId: r.product_id,
      platform: r.platform,
      environment: r.environment,
      expiresAt: r.expires_at.toISOString(),
      revokedAt: r.revoked_at?.toISOString() ?? null,
    }));
  }

  async createStoryRequest(input: { requestId: string; userId: string; body: string; createdAt: string }): Promise<void> {
    await this.#pool.query(
      `INSERT INTO story_requests (request_id, user_id, body, created_at) VALUES ($1, $2, $3, $4)`,
      [input.requestId, input.userId, input.body, input.createdAt],
    );
  }

  async listStoryRequests(viewerId: string | null, limit: number): Promise<StoryRequestRow[]> {
    const { rows } = await this.#pool.query<{
      request_id: string; user_id: string; display_name: string | null; body: string;
      status: StoryRequestRow['status']; votes: string; voted: boolean; created_at: Date;
    }>(
      `SELECT r.request_id, r.user_id, p.display_name, r.body, r.status, r.created_at,
              count(v.user_id) AS votes,
              coalesce(bool_or(v.user_id = $1::uuid), false) AS voted
         FROM story_requests r
         LEFT JOIN profiles p ON p.user_id = r.user_id
         LEFT JOIN story_request_votes v ON v.request_id = r.request_id
        WHERE r.status IN ('OPEN', 'PLANNED')
        GROUP BY r.request_id, p.display_name
        ORDER BY count(v.user_id) DESC, r.created_at DESC
        LIMIT $2`,
      [viewerId, limit],
    );
    return rows.map((r) => ({
      requestId: r.request_id,
      userId: r.user_id,
      author: r.display_name,
      body: r.body,
      status: r.status,
      votes: Number(r.votes),
      votedByViewer: r.voted,
      createdAt: r.created_at.toISOString(),
    }));
  }

  async lastStoryRequestAt(userId: string): Promise<string | null> {
    const { rows } = await this.#pool.query<{ at: Date | null }>(
      `SELECT max(created_at) AS at FROM story_requests WHERE user_id = $1`,
      [userId],
    );
    return rows[0]?.at?.toISOString() ?? null;
  }

  async setStoryRequestVote(requestId: string, userId: string, voted: boolean): Promise<boolean> {
    const { rows } = await this.#pool.query(`SELECT 1 FROM story_requests WHERE request_id = $1`, [requestId]);
    if (!rows[0]) return false;
    if (voted) {
      await this.#pool.query(
        `INSERT INTO story_request_votes (request_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [requestId, userId],
      );
    } else {
      await this.#pool.query(`DELETE FROM story_request_votes WHERE request_id = $1 AND user_id = $2`, [requestId, userId]);
    }
    return true;
  }

  async getOrCreateDiscordCode(userId: string, candidate: string): Promise<DiscordLinkRow> {
    // DO UPDATE with a no-op rather than DO NOTHING, so RETURNING hands back
    // the row that was already there instead of nothing.
    const { rows } = await this.#pool.query<{
      code: string; discord_user_id: string | null; linked_at: Date | null;
    }>(
      `INSERT INTO discord_links (user_id, code) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET user_id = discord_links.user_id
       RETURNING code, discord_user_id, linked_at`,
      [userId, candidate],
    );
    const r = rows[0]!;
    return { userId, code: r.code, discordUserId: r.discord_user_id, linkedAt: r.linked_at?.toISOString() ?? null };
  }

  async linkDiscord(code: string, discordUserId: string, at: string): Promise<DiscordLinkResult> {
    // The `discord_user_id IS NULL` guard makes two racing posts of one code
    // link once; the unique index makes one Discord account link once.
    try {
      const { rows } = await this.#pool.query<{ user_id: string }>(
        `UPDATE discord_links SET discord_user_id = $2, linked_at = $3
          WHERE code = $1 AND discord_user_id IS NULL
          RETURNING user_id`,
        [code, discordUserId, at],
      );
      if (rows[0]) return { status: 'LINKED', userId: rows[0].user_id };
    } catch (error) {
      if ((error as { code?: string }).code === '23505') return { status: 'DISCORD_TAKEN' };
      throw error;
    }
    const { rows } = await this.#pool.query<{ discord_user_id: string | null }>(
      `SELECT discord_user_id FROM discord_links WHERE code = $1`,
      [code],
    );
    if (!rows[0]) return { status: 'UNKNOWN_CODE' };
    return { status: 'CODE_USED', sameDiscordUser: rows[0].discord_user_id === discordUserId };
  }

  // --- Users ---------------------------------------------------------------

  /**
   * One column short.
   *
   * `s.locale` was missing from this SELECT and from nowhere else: it is
   * written on save, it is mapped in `toUserRecord`, and it was never read
   * back. So choosing French in Profile worked for exactly one request and then
   * silently reverted — the one setting whose entire purpose is to persist was
   * the only one that did not.
   */
  async getUser(userId: string): Promise<UserRecord | null> {
    const { rows } = await this.#pool.query<Record<string, unknown>>(
      `SELECT p.user_id, p.handle, p.display_name, p.avatar_url, p.is_guest, p.age_verified,
              p.migrated_from_guest_id, p.deletion_requested_at, p.created_at, u.email,
              s.show_advanced_relationship_stats, s.show_check_math, s.reduce_motion,
              s.voice_autoplay, s.haptics_enabled, s.default_quality_tier, s.content_filters,
              s.locale
         FROM profiles p
         LEFT JOIN user_settings s ON s.user_id = p.user_id
         LEFT JOIN auth.users u ON u.id = p.user_id
        WHERE p.user_id = $1`,
      [userId],
    );
    return rows[0] ? toUserRecord(rows[0]) : null;
  }

  async createUser(user: UserRecord): Promise<void> {
    await this.#tx(async (client) => {
      // The profile hangs off an auth identity. Supabase creates that row when
      // the player signs in — including anonymously — so this only backfills it
      // for the local and test clusters where nothing else would.
      await client.query(
        `INSERT INTO auth.users (id, email, is_anonymous) VALUES ($1, $2, $3)
         ON CONFLICT (id) DO NOTHING`,
        [user.userId, user.email, user.isGuest],
      );
      await client.query(
        `INSERT INTO profiles (user_id, handle, display_name, avatar_url, is_guest, age_verified,
                               migrated_from_guest_id, deletion_requested_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (user_id) DO NOTHING`,
        [
          user.userId,
          user.handle,
          user.displayName,
          user.avatarUrl,
          user.isGuest,
          user.ageVerified,
          user.migratedFromGuestId,
          user.deletionRequestedAt,
          user.createdAt,
        ],
      );
      await client.query(
        `INSERT INTO user_settings (user_id, show_advanced_relationship_stats, show_check_math,
                                    reduce_motion, voice_autoplay, haptics_enabled,
                                    default_quality_tier, content_filters, locale)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (user_id) DO NOTHING`,
        [
          user.userId,
          user.settings.showAdvancedRelationshipStats,
          user.settings.showCheckMath,
          user.settings.reduceMotion,
          user.settings.voiceAutoplay,
          user.settings.hapticsEnabled,
          user.settings.defaultQualityTier,
          user.settings.contentFilters,
          user.settings.locale,
        ],
      );
    });
  }

  async updateUser(userId: string, patch: Partial<UserRecord>): Promise<UserRecord | null> {
    const current = await this.getUser(userId);
    if (!current) return null;
    const next: UserRecord = {
      ...current,
      ...patch,
      settings: { ...current.settings, ...(patch.settings ?? {}) },
    };

    await this.#tx(async (client) => {
      await client.query(
        `UPDATE profiles SET handle = $2, display_name = $3, avatar_url = $4, is_guest = $5,
                             age_verified = $6, migrated_from_guest_id = $7,
                             deletion_requested_at = $8, updated_at = now()
          WHERE user_id = $1`,
        [
          userId,
          next.handle,
          next.displayName,
          next.avatarUrl,
          next.isGuest,
          next.ageVerified,
          next.migratedFromGuestId,
          next.deletionRequestedAt,
        ],
      );
      if (patch.email !== undefined) {
        await client.query(`UPDATE auth.users SET email = $2 WHERE id = $1`, [userId, patch.email]);
      }
      await client.query(
        `INSERT INTO user_settings (user_id, show_advanced_relationship_stats, show_check_math,
                                    reduce_motion, voice_autoplay, haptics_enabled,
                                    default_quality_tier, content_filters, locale, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
         ON CONFLICT (user_id) DO UPDATE SET
           show_advanced_relationship_stats = EXCLUDED.show_advanced_relationship_stats,
           show_check_math = EXCLUDED.show_check_math,
           reduce_motion = EXCLUDED.reduce_motion,
           voice_autoplay = EXCLUDED.voice_autoplay,
           haptics_enabled = EXCLUDED.haptics_enabled,
           default_quality_tier = EXCLUDED.default_quality_tier,
           content_filters = EXCLUDED.content_filters,
           locale = EXCLUDED.locale,
           updated_at = now()`,
        [
          userId,
          next.settings.showAdvancedRelationshipStats,
          next.settings.showCheckMath,
          next.settings.reduceMotion,
          next.settings.voiceAutoplay,
          next.settings.hapticsEnabled,
          next.settings.defaultQualityTier,
          next.settings.contentFilters,
          next.settings.locale,
        ],
      );
    });

    return next;
  }

  /**
   * Spec §30 — the privacy deletion path.
   *
   * Sessions, state, turns, events and memory go with the profile through
   * ON DELETE CASCADE. The wallet ledger is deliberately retained: it is
   * financial audit, it is append-only, and it is purged by a separate workflow
   * on its own schedule. The account row is detached from the user first so the
   * cascade cannot take the ledger with it.
   */
  async deleteUser(userId: string): Promise<void> {
    await this.#tx(async (client) => {
      // The account is detached before the cascade runs, so the ledger it
      // anchors survives the profile.
      await client.query(`UPDATE wallet_accounts SET user_id = NULL WHERE user_id = $1`, [userId]);
      await client.query(`DELETE FROM profiles WHERE user_id = $1`, [userId]);
      await client.query(`DELETE FROM auth.users WHERE id = $1`, [userId]);
    });
  }

  // --- Sessions ------------------------------------------------------------

  async createSession(record: SessionRecord, state: GameState): Promise<void> {
    await this.#tx(async (client) => {
      await client.query(
        `INSERT INTO story_sessions (session_id, user_id, story_id, story_version_id, display_name,
                                     status, session_seed, branch_key, forked_from_session_id,
                                     forked_at_turn_index, revision, turn_index, created_at,
                                     last_played_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          record.sessionId,
          record.userId,
          record.storyId,
          record.storyVersionId,
          record.displayName,
          record.status,
          record.sessionSeed,
          record.branchKey,
          record.forkedFromSessionId,
          record.forkedAtTurnIndex,
          state.revision,
          state.turnIndex,
          record.createdAt,
          record.lastPlayedAt,
        ],
      );
      await writeSnapshot(client, record.sessionId, state.revision, state);
    });
  }

  async getSession(sessionId: string): Promise<SessionRecord | null> {
    const { rows } = await this.#pool.query<Record<string, unknown>>(
      `SELECT * FROM story_sessions WHERE session_id = $1`,
      [sessionId],
    );
    return rows[0] ? toSessionRecord(rows[0]) : null;
  }

  async listSessions(userId: string): Promise<SessionRecord[]> {
    const { rows } = await this.#pool.query<Record<string, unknown>>(
      `SELECT * FROM story_sessions WHERE user_id = $1 ORDER BY last_played_at DESC`,
      [userId],
    );
    return rows.map(toSessionRecord);
  }

  async updateSession(sessionId: string, patch: Partial<SessionRecord>): Promise<void> {
    const current = await this.getSession(sessionId);
    if (!current) return;
    const next = { ...current, ...patch };
    // user_id is patchable because guest migration moves a run to the account
    // the player just created (§6.5).
    await this.#pool.query(
      `UPDATE story_sessions SET display_name = $2, status = $3, last_played_at = $4, user_id = $5
        WHERE session_id = $1`,
      [sessionId, next.displayName, next.status, next.lastPlayedAt, next.userId],
    );
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.#pool.query(`DELETE FROM story_sessions WHERE session_id = $1`, [sessionId]);
  }

  // --- Game state ----------------------------------------------------------

  async getState(sessionId: string): Promise<GameState | null> {
    const { rows } = await this.#pool.query<{ state: unknown }>(
      `SELECT s.state
         FROM session_snapshots s
         JOIN story_sessions ss ON ss.session_id = s.session_id AND ss.revision = s.revision
        WHERE s.session_id = $1`,
      [sessionId],
    );
    return rows[0] ? GameState.parse(rows[0].state) : null;
  }

  /**
   * Spec §17.4 — compare-and-set. The UPDATE only matches while the stored
   * revision is still the one the caller read, so the database, not the
   * process, decides which of two racing turns wins. Returns false rather than
   * throwing: the route turns a lost race into a 409.
   */
  async saveState(sessionId: string, expectedRevision: number, state: GameState): Promise<boolean> {
    return this.#tx(async (client) => {
      const { rowCount } = await client.query(
        `UPDATE story_sessions
            SET revision = $3, turn_index = $4, last_played_at = now()
          WHERE session_id = $1 AND revision = $2`,
        [sessionId, expectedRevision, state.revision, state.turnIndex],
      );
      if (rowCount === 0) return false;
      await writeSnapshot(client, sessionId, state.revision, state);
      return true;
    });
  }

  async putStateSnapshot(sessionId: string, turnIndex: number, state: GameState): Promise<void> {
    await this.#tx(async (client) => {
      await client.query(
        `INSERT INTO session_snapshots (session_id, revision, state) VALUES ($1,$2,$3)
         ON CONFLICT (session_id, revision) DO UPDATE SET state = EXCLUDED.state`,
        [sessionId, snapshotRevision(turnIndex), JSON.stringify(state)],
      );
      // Capped the same way the in-process store caps it: the snapshots a
      // player can fork to are the ones they can still see. Ascending, because
      // these revisions are negative: the lowest is the latest turn. Descending
      // kept the first sixty turns of a run and threw away every newer one.
      await client.query(
        `DELETE FROM session_snapshots
           WHERE session_id = $1 AND revision < 0
             AND revision NOT IN (
               SELECT revision FROM session_snapshots
                WHERE session_id = $1 AND revision < 0
                ORDER BY revision ASC LIMIT $2)`,
        [sessionId, MAX_SNAPSHOTS],
      );
    });
  }

  async getStateSnapshot(sessionId: string, turnIndex: number): Promise<GameState | null> {
    const { rows } = await this.#pool.query<{ state: unknown }>(
      `SELECT state FROM session_snapshots WHERE session_id = $1 AND revision = $2`,
      [sessionId, snapshotRevision(turnIndex)],
    );
    return rows[0] ? GameState.parse(rows[0].state) : null;
  }

  async listSnapshotTurns(sessionId: string): Promise<number[]> {
    // Fork points are the negative revisions; see `snapshotRevision`.
    const { rows } = await this.#pool.query<{ turn_index: number }>(
      `SELECT (-revision - 1)::int AS turn_index FROM session_snapshots
        WHERE session_id = $1 AND revision < 0 ORDER BY turn_index ASC`,
      [sessionId],
    );
    return rows.map((row) => row.turn_index);
  }

  // --- Turns and events ----------------------------------------------------

  async appendTurn(turn: TurnRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO turns (turn_id, session_id, turn_index, action_text, quality_tier,
                          credits_charged, scene_summary, blocks, checks, mutations, state_deltas,
                          suggestions, end_state_prompt, media_plan, hero_image_url, resolution,
                          beat_plan, rng_seed_hash, revision_after, repair_violations, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
       ON CONFLICT (turn_id) DO NOTHING`,
      [
        turn.turnId,
        turn.sessionId,
        turn.turnIndex,
        turn.actionText,
        turn.qualityTier,
        turn.creditsCharged,
        turn.sceneSummary,
        JSON.stringify(turn.blocks),
        JSON.stringify(turn.checks),
        JSON.stringify(turn.mutations),
        JSON.stringify(turn.stateDeltas),
        JSON.stringify(turn.suggestions),
        turn.endStatePrompt,
        turn.mediaPlan ? JSON.stringify(turn.mediaPlan) : null,
        turn.heroImageUrl,
        turn.resolution ? JSON.stringify(turn.resolution) : null,
        turn.beatPlan ? JSON.stringify(turn.beatPlan) : null,
        // The seed itself never leaves the server (§12.1); this is its handle.
        turn.turnId,
        turn.revisionAfter,
        JSON.stringify(turn.repairViolations),
        turn.createdAt,
      ],
    );
  }

  async replaceNarration(
    turnId: string,
    narration: { blocks: unknown; sceneSummary: string; endStatePrompt: string; stateDeltas: unknown },
  ): Promise<void> {
    await this.#pool.query(
      `UPDATE turns SET blocks = $2, scene_summary = $3, end_state_prompt = $4, state_deltas = $5
        WHERE turn_id = $1`,
      [
        turnId,
        JSON.stringify(narration.blocks),
        narration.sceneSummary,
        narration.endStatePrompt,
        JSON.stringify(narration.stateDeltas),
      ],
    );
  }

  async attachHeroImage(turnId: string, url: string): Promise<void> {
    await this.#pool.query(`UPDATE turns SET hero_image_url = $2 WHERE turn_id = $1`, [turnId, url]);
  }

  async attachPanel(turnId: string, panel: NonNullable<TurnRecord['panel']>): Promise<void> {
    await this.#pool.query(`UPDATE turns SET panel = $2 WHERE turn_id = $1`, [turnId, JSON.stringify(panel)]);
  }

  async getTurn(turnId: string): Promise<TurnRecord | null> {
    const { rows } = await this.#pool.query<Record<string, unknown>>(
      `SELECT * FROM turns WHERE turn_id = $1`,
      [turnId],
    );
    return rows[0] ? toTurnRecord(rows[0]) : null;
  }

  async listTurns(sessionId: string): Promise<TurnRecord[]> {
    const { rows } = await this.#pool.query<Record<string, unknown>>(
      `SELECT * FROM turns WHERE session_id = $1 ORDER BY turn_index ASC`,
      [sessionId],
    );
    return rows.map(toTurnRecord);
  }

  async appendPureMessage(sessionId: string, turnIndex: number, message: PureMessage): Promise<void> {
    // DO NOTHING rather than DO UPDATE. A retry must not rewrite a message the
    // model has already been shown, because that is exactly what breaks the
    // cached prefix for every remaining turn of the session.
    await this.#pool.query(
      `INSERT INTO pure_conversation (session_id, turn_index, user_text, assistant_text)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (session_id, turn_index) DO NOTHING`,
      [sessionId, turnIndex, message.user, message.assistant],
    );
  }

  async listPureMessages(sessionId: string): Promise<PureMessage[]> {
    const { rows } = await this.#pool.query<{ user_text: string; assistant_text: string }>(
      `SELECT user_text, assistant_text FROM pure_conversation
       WHERE session_id = $1 ORDER BY turn_index ASC`,
      [sessionId],
    );
    return rows.map((row) => ({ user: row.user_text, assistant: row.assistant_text }));
  }

  async listPureMessagesFrom(sessionId: string, fromTurn: number): Promise<PureMessage[]> {
    const { rows } = await this.#pool.query<{ user_text: string; assistant_text: string }>(
      `SELECT user_text, assistant_text FROM pure_conversation
       WHERE session_id = $1 AND turn_index >= $2 ORDER BY turn_index ASC`,
      [sessionId, fromTurn],
    );
    return rows.map((row) => ({ user: row.user_text, assistant: row.assistant_text }));
  }

  async copyConversation(fromSessionId: string, toSessionId: string, throughTurn: number): Promise<void> {
    await this.#tx(async (client) => {
      await client.query(
        `INSERT INTO pure_conversation (session_id, turn_index, user_text, assistant_text)
         SELECT $2, turn_index, user_text, assistant_text FROM pure_conversation
          WHERE session_id = $1 AND turn_index <= $3
         ON CONFLICT (session_id, turn_index) DO NOTHING`,
        [fromSessionId, toSessionId, throughTurn],
      );
      // Only arcs that had closed by the fork point. One that closed later
      // would tell the branch about things that have not happened in it.
      await client.query(
        `INSERT INTO story_arcs
           (session_id, arc_index, title, recap, carried, from_turn, to_turn, closed_at_tokens)
         SELECT $2, arc_index, title, recap, carried, from_turn, to_turn, closed_at_tokens
           FROM story_arcs WHERE session_id = $1 AND to_turn <= $3
         ON CONFLICT (session_id, arc_index) DO NOTHING`,
        [fromSessionId, toSessionId, throughTurn],
      );
    });
  }

  async listArcs(sessionId: string): Promise<StoryArc[]> {
    const { rows } = await this.#pool.query<{
      arc_index: number;
      title: string;
      recap: string;
      carried: unknown;
      from_turn: number;
      to_turn: number;
    }>(
      `SELECT arc_index, title, recap, carried, from_turn, to_turn FROM story_arcs
       WHERE session_id = $1 ORDER BY arc_index ASC`,
      [sessionId],
    );
    return rows.map((row) => ({
      arcIndex: row.arc_index,
      title: row.title,
      recap: row.recap,
      // Parsed rather than trusted: a recap written by an older shape must not
      // throw on read and strand a live session.
      carried: ArcCarry.parse(row.carried ?? {}),
      fromTurn: row.from_turn,
      toTurn: row.to_turn,
    }));
  }

  async appendArc(sessionId: string, arc: StoryArc, closedAtTokens: number): Promise<void> {
    // DO NOTHING on conflict for the same reason `appendPureMessage` does: a
    // retry must never rewrite an arc the model has already been shown.
    await this.#pool.query(
      `INSERT INTO story_arcs
         (session_id, arc_index, title, recap, carried, from_turn, to_turn, closed_at_tokens)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (session_id, arc_index) DO NOTHING`,
      [sessionId, arc.arcIndex, arc.title, arc.recap, JSON.stringify(arc.carried), arc.fromTurn, arc.toTurn, closedAtTokens],
    );
  }

  async appendEvents(events: readonly GameEvent[]): Promise<void> {
    if (events.length === 0) return;
    // One statement rather than one per event: the event log is written on
    // every turn and a round trip each was the difference between a fast turn
    // and a slow one.
    const values: unknown[] = [];
    const tuples = events.map((event, i) => {
      const base = i * 9;
      values.push(
        event.eventId,
        event.sessionId,
        event.turnId,
        event.sequence,
        event.type,
        event.subjectId,
        event.reasonCode,
        JSON.stringify(event.payload),
        event.worldMinute,
      );
      return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9})`;
    });
    await this.#pool.query(
      `INSERT INTO game_events (event_id, session_id, turn_id, sequence, type, subject_id,
                                reason_code, payload, world_minute)
       VALUES ${tuples.join(',')}
       ON CONFLICT (event_id) DO NOTHING`,
      values,
    );
  }

  async listEvents(sessionId: string): Promise<GameEvent[]> {
    const { rows } = await this.#pool.query<Record<string, unknown>>(
      `SELECT * FROM game_events WHERE session_id = $1 ORDER BY sequence ASC`,
      [sessionId],
    );
    return rows.map((row) =>
      GameEvent.parse({
        eventId: row.event_id,
        sessionId: row.session_id,
        turnId: row.turn_id,
        sequence: row.sequence,
        type: row.type,
        subjectId: row.subject_id,
        reasonCode: row.reason_code,
        payload: row.payload,
        worldMinute: row.world_minute,
        createdAt: iso(row.created_at),
      }),
    );
  }

  // --- Memory --------------------------------------------------------------

  async listMemories(sessionId: string): Promise<MemoryFact[]> {
    const { rows } = await this.#pool.query<Record<string, unknown>>(
      `SELECT * FROM memory_facts WHERE session_id = $1 ORDER BY created_at_turn ASC, fact_id ASC`,
      [sessionId],
    );
    return rows.map(toMemoryFact);
  }

  async appendMemories(sessionId: string, facts: readonly MemoryFact[]): Promise<void> {
    if (facts.length === 0) return;
    await this.#tx(async (client) => {
      for (const fact of facts) await insertMemory(client, sessionId, fact);
    });
  }

  async replaceMemories(sessionId: string, facts: readonly MemoryFact[]): Promise<void> {
    await this.#tx(async (client) => {
      // A superseding pass rewrites the whole set, and the self-reference in
      // superseded_by_fact_id means the old rows have to go first.
      await client.query(`UPDATE memory_facts SET superseded_by_fact_id = NULL WHERE session_id = $1`, [
        sessionId,
      ]);
      await client.query(`DELETE FROM memory_facts WHERE session_id = $1`, [sessionId]);
      for (const fact of facts) await insertMemory(client, sessionId, { ...fact, supersededByFactId: null });
      for (const fact of facts) {
        if (!fact.supersededByFactId) continue;
        await client.query(
          `UPDATE memory_facts SET superseded_by_fact_id = $2 WHERE fact_id = $1`,
          [fact.factId, fact.supersededByFactId],
        );
      }
    });
  }

  async setMemoryPinned(sessionId: string, factId: string, pinned: boolean): Promise<MemoryFact | null> {
    const { rows } = await this.#pool.query<Record<string, unknown>>(
      `UPDATE memory_facts SET pinned = $3 WHERE session_id = $1 AND fact_id = $2 RETURNING *`,
      [sessionId, factId, pinned],
    );
    return rows[0] ? toMemoryFact(rows[0]) : null;
  }

  // --- Wallet --------------------------------------------------------------

  async listLedger(accountId: string): Promise<LedgerEntry[]> {
    const { rows } = await this.#pool.query<Record<string, unknown>>(
      `SELECT * FROM wallet_ledger WHERE account_id = $1 ORDER BY created_at ASC, entry_id ASC`,
      [accountId],
    );
    return rows.map(toLedgerEntry);
  }

  /**
   * Append-only, and exactly-once on the idempotency key.
   *
   * The unique index does the enforcing. A retry that arrives while the first
   * write is still in flight hits the constraint and is swallowed here, which
   * is what stops a purchase being credited twice.
   */
  async appendLedgerEntry(entry: LedgerEntry): Promise<void> {
    await this.#tx(async (client) => {
      await client.query(
        `INSERT INTO wallet_accounts (account_id, user_id)
         SELECT $1, $2 WHERE NOT EXISTS (SELECT 1 FROM wallet_accounts WHERE account_id = $1)`,
        [entry.accountId, userIdForAccount(entry.accountId)],
      );
      await client.query(
        `INSERT INTO wallet_ledger (entry_id, account_id, type, amount, balance_after, reason_code,
                                    reference_id, idempotency_key, metadata, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT DO NOTHING`,
        [
          entry.id,
          entry.accountId,
          entry.type,
          entry.amount,
          entry.balanceAfter,
          entry.reasonCode,
          entry.referenceId,
          entry.idempotencyKey,
          JSON.stringify(entry.metadata),
          entry.createdAt,
        ],
      );
    });
  }

  async findLedgerEntryByIdempotencyKey(accountId: string, key: string): Promise<LedgerEntry | null> {
    const { rows } = await this.#pool.query<Record<string, unknown>>(
      `SELECT * FROM wallet_ledger WHERE account_id = $1 AND idempotency_key = $2`,
      [accountId, key],
    );
    return rows[0] ? toLedgerEntry(rows[0]) : null;
  }

  /**
   * The credit and the receipt it came from, in one transaction.
   *
   * Both inserts are `ON CONFLICT DO NOTHING` against their own unique key —
   * the ledger's idempotency key, and `(platform, store_transaction_id)` here —
   * so a retried sync commits nothing twice. The account row comes first
   * because `purchase_transactions.account_id` is a foreign key to it, and on a
   * player's very first purchase neither row exists yet.
   */
  async appendPurchase(entry: LedgerEntry, purchase: PurchaseTransaction): Promise<void> {
    await this.#tx(async (client) => {
      await client.query(
        `INSERT INTO wallet_accounts (account_id, user_id)
         SELECT $1, $2 WHERE NOT EXISTS (SELECT 1 FROM wallet_accounts WHERE account_id = $1)`,
        [entry.accountId, userIdForAccount(entry.accountId)],
      );
      await client.query(
        `INSERT INTO wallet_ledger (entry_id, account_id, type, amount, balance_after, reason_code,
                                    reference_id, idempotency_key, metadata, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT DO NOTHING`,
        [
          entry.id,
          entry.accountId,
          entry.type,
          entry.amount,
          entry.balanceAfter,
          entry.reasonCode,
          entry.referenceId,
          entry.idempotencyKey,
          JSON.stringify(entry.metadata),
          entry.createdAt,
        ],
      );
      await client.query(
        `INSERT INTO purchase_transactions (transaction_id, account_id, platform, store_transaction_id,
                                            product_id, credits_granted, bonus_granted, price_local,
                                            currency, status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (platform, store_transaction_id) DO NOTHING`,
        [
          purchase.transactionId,
          purchase.accountId,
          purchase.platform,
          purchase.storeTransactionId,
          purchase.productId,
          purchase.creditsGranted,
          purchase.bonusGranted,
          purchase.priceLocal,
          purchase.currency,
          purchase.status,
          purchase.createdAt,
        ],
      );
    });
  }

  async listPurchaseTransactions(accountId: string): Promise<PurchaseTransaction[]> {
    const { rows } = await this.#pool.query<Record<string, unknown>>(
      `SELECT * FROM purchase_transactions WHERE account_id = $1 ORDER BY created_at ASC`,
      [accountId],
    );
    return rows.map(toPurchaseTransaction);
  }

  // --- Idempotency ---------------------------------------------------------

  async getIdempotency(key: string): Promise<IdempotencyRecord | null> {
    const { rows } = await this.#pool.query<Record<string, unknown>>(
      `SELECT * FROM idempotency_keys WHERE key = $1`,
      [key],
    );
    return rows[0] ? toIdempotency(rows[0]) : null;
  }

  async putIdempotency(record: IdempotencyRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO idempotency_keys (key, user_id, session_id, request_hash, turn_id, status,
                                     response_body, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (key) DO NOTHING`,
      [
        record.key,
        record.userId,
        record.sessionId,
        record.requestHash,
        record.turnId,
        record.status,
        record.responseBody === undefined ? null : JSON.stringify(record.responseBody),
        record.createdAt,
      ],
    );
  }

  async updateIdempotency(key: string, patch: Partial<IdempotencyRecord>): Promise<void> {
    const current = await this.getIdempotency(key);
    if (!current) return;
    const next = { ...current, ...patch };
    await this.#pool.query(
      `UPDATE idempotency_keys SET turn_id = $2, status = $3, response_body = $4 WHERE key = $1`,
      [
        key,
        next.turnId,
        next.status,
        next.responseBody === undefined ? null : JSON.stringify(next.responseBody),
      ],
    );
  }

  // --- Social --------------------------------------------------------------

  async getSaves(userId: string): Promise<string[]> {
    const { rows } = await this.#pool.query<{ story_id: string }>(
      `SELECT story_id FROM story_saves WHERE user_id = $1`,
      [userId],
    );
    return rows.map((row) => row.story_id);
  }

  async setSaved(userId: string, storyId: string, saved: boolean): Promise<void> {
    if (saved) {
      await this.#pool.query(
        `INSERT INTO story_saves (user_id, story_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
        [userId, storyId],
      );
    } else {
      await this.#pool.query(`DELETE FROM story_saves WHERE user_id = $1 AND story_id = $2`, [
        userId,
        storyId,
      ]);
    }
  }

  async getHidden(userId: string): Promise<string[]> {
    const { rows } = await this.#pool.query<{ story_id: string }>(
      `SELECT story_id FROM story_hides WHERE user_id = $1`,
      [userId],
    );
    return rows.map((row) => row.story_id);
  }

  async setHidden(userId: string, storyId: string, hidden: boolean): Promise<void> {
    if (hidden) {
      await this.#pool.query(
        `INSERT INTO story_hides (user_id, story_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
        [userId, storyId],
      );
    } else {
      await this.#pool.query(`DELETE FROM story_hides WHERE user_id = $1 AND story_id = $2`, [
        userId,
        storyId,
      ]);
    }
  }

  // --- Safety --------------------------------------------------------------

  async recordClientError(error: ClientErrorRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO client_errors
         (error_id, user_id, install_id, platform, app_version, os_version, locale,
          screen, message, stack, fingerprint, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (error_id) DO NOTHING`,
      [
        error.errorId,
        error.userId,
        error.installId,
        error.platform,
        error.appVersion,
        error.osVersion,
        error.locale,
        error.screen,
        error.message,
        error.stack,
        error.fingerprint,
        error.createdAt,
      ],
    );
  }

  /**
   * Crashes grouped by fingerprint, worst first.
   *
   * `devices` rather than raw count is what makes this readable: one phone
   * stuck in a relaunch loop can log two hundred rows of a bug nobody else
   * will ever hit, and it should not outrank something breaking for thirty
   * different people once each.
   */
  async listClientErrorGroups(sinceHours: number, limit: number): Promise<ClientErrorGroup[]> {
    const { rows } = await this.#pool.query<{
      fingerprint: string;
      message: string;
      screen: string;
      count: string;
      devices: string;
      last_seen: Date;
      app_versions: string;
    }>(
      `SELECT fingerprint,
              (array_agg(message ORDER BY created_at DESC))[1] AS message,
              (array_agg(screen  ORDER BY created_at DESC))[1] AS screen,
              COUNT(*)::text                      AS count,
              COUNT(DISTINCT install_id)::text    AS devices,
              MAX(created_at)                     AS last_seen,
              string_agg(DISTINCT app_version, ', ') AS app_versions
         FROM client_errors
        WHERE created_at >= now() - make_interval(hours => $1)
        GROUP BY fingerprint
        ORDER BY COUNT(DISTINCT install_id) DESC, COUNT(*) DESC
        LIMIT $2`,
      [sinceHours, limit],
    );
    return rows.map((r) => ({
      fingerprint: r.fingerprint,
      message: r.message,
      screen: r.screen,
      count: Number(r.count),
      devices: Number(r.devices),
      lastSeen: r.last_seen.toISOString(),
      appVersions: r.app_versions ?? '',
    }));
  }

  // --- Create mode ---------------------------------------------------------

  #draftRow(row: {
    document: unknown;
    story_id: string | null;
    published_version_id: string | null;
    published_at: Date | null;
    visibility: string;
    updated_at: Date;
  }): StoryDraft {
    // The document is the truth for everything the creator typed; the columns
    // are the truth for everything the server owns. Parsing them together means
    // a hand-edited row cannot claim to be published when the join says it is
    // not.
    return StoryDraft.parse({
      ...(row.document as object),
      storyId: row.story_id,
      publishedVersionId: row.published_version_id,
      publishedAt: row.published_at ? row.published_at.toISOString() : null,
      visibility: row.visibility,
      updatedAt: row.updated_at.toISOString(),
    });
  }

  async listDrafts(ownerId: string): Promise<StoryDraft[]> {
    const { rows } = await this.#pool.query(
      `SELECT document, story_id, published_version_id, published_at, visibility, updated_at
         FROM story_drafts WHERE owner_id = $1 ORDER BY updated_at DESC`,
      [ownerId],
    );
    return rows.map((row) => this.#draftRow(row));
  }

  async getDraft(draftId: string): Promise<StoryDraft | null> {
    const { rows } = await this.#pool.query(
      `SELECT document, story_id, published_version_id, published_at, visibility, updated_at
         FROM story_drafts WHERE draft_id = $1`,
      [draftId],
    );
    return rows[0] ? this.#draftRow(rows[0]) : null;
  }

  async putDraft(draft: StoryDraft): Promise<void> {
    await this.#pool.query(
      `INSERT INTO story_drafts
         (draft_id, owner_id, story_id, published_version_id, document, title, visibility, published_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (draft_id) DO UPDATE SET
         document = EXCLUDED.document,
         title = EXCLUDED.title,
         visibility = EXCLUDED.visibility,
         updated_at = EXCLUDED.updated_at`,
      [
        draft.draftId,
        draft.ownerId,
        draft.storyId,
        draft.publishedVersionId,
        JSON.stringify(draft),
        draft.title,
        draft.visibility,
        draft.publishedAt,
        draft.createdAt,
        draft.updatedAt,
      ],
    );
  }

  async deleteDraft(draftId: string, ownerId: string): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      `DELETE FROM story_drafts WHERE draft_id = $1 AND owner_id = $2`,
      [draftId, ownerId],
    );
    return (rowCount ?? 0) > 0;
  }

  async publishDraft(input: {
    readonly draft: StoryDraft;
    readonly story: StoryVersion;
    readonly slug: string;
    readonly visibility: 'PRIVATE' | 'UNLISTED' | 'PUBLIC';
    readonly at: string;
  }): Promise<StoryDraft> {
    const status =
      input.visibility === 'PUBLIC'
        ? 'PUBLISHED'
        : input.visibility === 'UNLISTED'
          ? 'UNLISTED'
          : 'DRAFT';

    return this.#tx(async (client) => {
      // A stories row with no version, or a version nothing points at, is a
      // world that exists and cannot be played. All of this lands or none of it.
      await client.query(
        `INSERT INTO stories (story_id, slug, creator_id, official, status)
         VALUES ($1,$2,$3,false,$4)
         ON CONFLICT (story_id) DO UPDATE SET status = EXCLUDED.status, updated_at = now()`,
        [input.story.storyId, input.slug, input.draft.ownerId, status],
      );
      await client.query(
        `INSERT INTO story_versions
           (story_version_id, story_id, version, definition, title, fantasy_label, hook,
            intensity, content_descriptors, clarity_passed, published_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$10)`,
        [
          input.story.id,
          input.story.storyId,
          input.story.version,
          JSON.stringify(input.story),
          input.story.title,
          input.story.fantasyLabel,
          input.story.hook,
          input.story.intensity,
          input.story.contentDescriptors,
          input.at,
        ],
      );
      await client.query(`UPDATE stories SET published_version_id = $2 WHERE story_id = $1`, [
        input.story.storyId,
        input.story.id,
      ]);
      await client.query(
        `INSERT INTO story_signals (story_id) VALUES ($1) ON CONFLICT DO NOTHING`,
        [input.story.storyId],
      );
      const next: StoryDraft = {
        ...input.draft,
        storyId: input.story.storyId,
        publishedVersionId: input.story.id,
        publishedAt: input.at,
        visibility: input.visibility,
        updatedAt: input.at,
      };
      await client.query(
        `UPDATE story_drafts
            SET story_id = $2, published_version_id = $3, published_at = $4,
                visibility = $5, document = $6, title = $7, updated_at = $4
          WHERE draft_id = $1`,
        [
          next.draftId,
          next.storyId,
          next.publishedVersionId,
          input.at,
          next.visibility,
          JSON.stringify(next),
          next.title,
        ],
      );
      this.#catalogue = null;
      return next;
    });
  }

  async removeStory(storyId: string, reason: string): Promise<boolean> {
    return this.#tx(async (client) => {
      const { rowCount } = await client.query(
        // Official worlds are not takedown-able through this path. If one of
        // ours is wrong, we fix the fixture and migrate.
        `UPDATE stories SET status = 'REMOVED', updated_at = now()
          WHERE story_id = $1 AND official = false`,
        [storyId],
      );
      if ((rowCount ?? 0) === 0) return false;
      await client.query(
        `INSERT INTO moderation_cases
           (case_id, subject_type, subject_id, severity, reason, status, created_at, resolved_at)
         VALUES ($1,'STORY',$2,'HIGH',$3,'RESOLVED',now(),now())`,
        [`case_${randomUUID()}`, storyId, reason],
      );
      this.#catalogue = null;
      return true;
    });
  }

  async restoreStory(storyId: string): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      `UPDATE stories SET status = 'PUBLISHED', updated_at = now()
        WHERE story_id = $1 AND status = 'REMOVED'`,
      [storyId],
    );
    if ((rowCount ?? 0) === 0) return false;
    this.#catalogue = null;
    return true;
  }

  async setStoryVisibility(
    storyId: string,
    ownerId: string,
    visibility: 'PRIVATE' | 'UNLISTED' | 'PUBLIC',
  ): Promise<boolean> {
    const status =
      visibility === 'PUBLIC' ? 'PUBLISHED' : visibility === 'UNLISTED' ? 'UNLISTED' : 'DRAFT';
    return this.#tx(async (client) => {
      const { rowCount } = await client.query(
        `UPDATE stories SET status = $3, updated_at = now()
          WHERE story_id = $1 AND creator_id = $2`,
        [storyId, ownerId, status],
      );
      if ((rowCount ?? 0) === 0) return false;
      await client.query(
        `UPDATE story_drafts
            SET visibility = $3,
                document = jsonb_set(document, '{visibility}', to_jsonb($3::text)),
                updated_at = now()
          WHERE story_id = $1 AND owner_id = $2`,
        [storyId, ownerId, visibility],
      );
      this.#catalogue = null;
      return true;
    });
  }

  async createReport(report: ReportRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO reports (report_id, reporter_user_id, target_type, target_id, reason, details,
                            status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        report.reportId,
        report.reporterUserId,
        report.targetType,
        report.targetId,
        report.reason,
        report.details,
        report.status,
        report.createdAt,
      ],
    );
  }

  async listReports(userId: string): Promise<ReportRecord[]> {
    const { rows } = await this.#pool.query<Record<string, unknown>>(
      `SELECT * FROM reports WHERE reporter_user_id = $1 ORDER BY created_at ASC`,
      [userId],
    );
    return rows.map((row) => ({
      reportId: String(row.report_id),
      reporterUserId: String(row.reporter_user_id),
      targetType: String(row.target_type),
      targetId: String(row.target_id),
      reason: String(row.reason),
      details: String(row.details),
      status: row.status as ReportRecord['status'],
      createdAt: iso(row.created_at),
    }));
  }

  async listBlocks(userId: string): Promise<string[]> {
    const { rows } = await this.#pool.query<{ target_user_id: string }>(
      `SELECT target_user_id FROM blocks WHERE user_id = $1`,
      [userId],
    );
    return rows.map((row) => row.target_user_id);
  }

  async setBlocked(userId: string, targetId: string, blocked: boolean): Promise<void> {
    if (blocked) {
      await this.#pool.query(
        `INSERT INTO blocks (user_id, target_user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
        [userId, targetId],
      );
    } else {
      await this.#pool.query(`DELETE FROM blocks WHERE user_id = $1 AND target_user_id = $2`, [
        userId,
        targetId,
      ]);
    }
  }
}

// --- Mapping ---------------------------------------------------------------

/**
 * Snapshots share a table with the authoritative state, so they are stored at
 * negative revisions keyed by turn index. That keeps `(session_id, revision)`
 * unique across both without a second table, and makes the two impossible to
 * confuse: a real revision is never negative.
 */
function snapshotRevision(turnIndex: number): number {
  return -(turnIndex + 1);
}

async function writeSnapshot(
  client: PoolClient,
  sessionId: string,
  revision: number,
  state: GameState,
): Promise<void> {
  await client.query(
    `INSERT INTO session_snapshots (session_id, revision, state) VALUES ($1,$2,$3)
     ON CONFLICT (session_id, revision) DO UPDATE SET state = EXCLUDED.state`,
    [sessionId, revision, JSON.stringify(state)],
  );
  // Only the current revision is read back as authoritative state; older ones
  // are history. Keep a window of them for debugging and drop the rest.
  await client.query(
    `DELETE FROM session_snapshots
       WHERE session_id = $1 AND revision >= 0 AND revision <= $2::integer - $3::integer`,
    [sessionId, revision, MAX_SNAPSHOTS],
  );
}

async function insertMemory(client: PoolClient, sessionId: string, fact: MemoryFact): Promise<void> {
  await client.query(
    `INSERT INTO memory_facts (fact_id, session_id, subject_id, predicate, value, text, visibility,
                               importance, confidence, pinned, corrected_by_player, created_at_turn,
                               created_at_world_minute, source_event_ids, superseded_by_fact_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (fact_id) DO UPDATE SET
       superseded_by_fact_id = EXCLUDED.superseded_by_fact_id,
       pinned = EXCLUDED.pinned,
       corrected_by_player = EXCLUDED.corrected_by_player`,
    [
      fact.factId,
      sessionId,
      fact.subjectId,
      fact.predicate,
      fact.value === undefined ? null : JSON.stringify(fact.value),
      fact.text,
      fact.visibility,
      fact.importance,
      fact.confidence,
      fact.pinned,
      fact.correctedByPlayer,
      fact.createdAtTurn,
      fact.createdAtWorldMinute,
      fact.sourceEventIds,
      fact.supersededByFactId,
    ],
  );
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function toUserRecord(row: Record<string, unknown>): UserRecord {
  return {
    userId: String(row.user_id),
    displayName: String(row.display_name),
    handle: String(row.handle),
    email: (row.email as string | null) ?? null,
    isGuest: Boolean(row.is_guest),
    avatarUrl: (row.avatar_url as string | null) ?? null,
    ageVerified: Boolean(row.age_verified),
    createdAt: iso(row.created_at),
    settings: {
      showAdvancedRelationshipStats: Boolean(row.show_advanced_relationship_stats),
      showCheckMath: Boolean(row.show_check_math),
      reduceMotion: Boolean(row.reduce_motion),
      voiceAutoplay: Boolean(row.voice_autoplay),
      hapticsEnabled: row.haptics_enabled === undefined ? true : Boolean(row.haptics_enabled),
      defaultQualityTier: (row.default_quality_tier as UserRecord['settings']['defaultQualityTier']) ?? 'VIVID',
      contentFilters: (row.content_filters as string[] | null) ?? [],
      // A row written before the column existed reads as null — no choice
      // made — which is exactly what it means.
      locale: isLocale(row.locale) ? row.locale : null,
    },
    migratedFromGuestId: (row.migrated_from_guest_id as string | null) ?? null,
    deletionRequestedAt: row.deletion_requested_at ? iso(row.deletion_requested_at) : null,
  };
}

function toSessionRecord(row: Record<string, unknown>): SessionRecord {
  return {
    sessionId: String(row.session_id),
    userId: String(row.user_id),
    storyId: String(row.story_id),
    storyVersionId: String(row.story_version_id),
    displayName: String(row.display_name),
    status: row.status as SessionRecord['status'],
    createdAt: iso(row.created_at),
    lastPlayedAt: iso(row.last_played_at),
    sessionSeed: String(row.session_seed),
    forkedFromSessionId: (row.forked_from_session_id as string | null) ?? null,
    forkedAtTurnIndex: (row.forked_at_turn_index as number | null) ?? null,
    branchKey: String(row.branch_key),
  };
}

function toTurnRecord(row: Record<string, unknown>): TurnRecord {
  return TurnRecord.parse({
    turnId: row.turn_id,
    sessionId: row.session_id,
    turnIndex: row.turn_index,
    actionText: row.action_text,
    qualityTier: row.quality_tier,
    creditsCharged: row.credits_charged,
    sceneSummary: row.scene_summary,
    blocks: row.blocks,
    checks: row.checks,
    stateDeltas: row.state_deltas,
    mutations: row.mutations,
    suggestions: row.suggestions,
    endStatePrompt: row.end_state_prompt,
    mediaPlan: row.media_plan ?? null,
    heroImageUrl: row.hero_image_url ?? null,
    // Absent before migration 0016, and null on every turn without a picture.
    ...(row.panel ? { panel: row.panel } : {}),
    revisionAfter: row.revision_after,
    createdAt: iso(row.created_at),
    repairViolations: row.repair_violations,
    resolution: row.resolution ?? null,
    beatPlan: row.beat_plan ?? null,
  });
}

function toMemoryFact(row: Record<string, unknown>): MemoryFact {
  return MemoryFact.parse({
    factId: row.fact_id,
    subjectId: row.subject_id,
    predicate: row.predicate,
    value: row.value,
    text: row.text,
    visibility: row.visibility,
    importance: row.importance,
    confidence: row.confidence,
    pinned: row.pinned,
    createdAtTurn: row.created_at_turn,
    createdAtWorldMinute: row.created_at_world_minute,
    sourceEventIds: row.source_event_ids,
    supersededByFactId: row.superseded_by_fact_id ?? null,
    correctedByPlayer: row.corrected_by_player,
  });
}

function toLedgerEntry(row: Record<string, unknown>): LedgerEntry {
  return LedgerEntry.parse({
    id: row.entry_id,
    accountId: row.account_id,
    type: row.type,
    amount: row.amount,
    balanceAfter: row.balance_after,
    reasonCode: row.reason_code,
    referenceId: row.reference_id ?? null,
    idempotencyKey: row.idempotency_key ?? null,
    createdAt: iso(row.created_at),
    metadata: row.metadata ?? {},
  });
}

function toPurchaseTransaction(row: Record<string, unknown>): PurchaseTransaction {
  return {
    transactionId: String(row.transaction_id),
    accountId: String(row.account_id),
    platform: row.platform as PurchaseTransaction['platform'],
    storeTransactionId: String(row.store_transaction_id),
    productId: String(row.product_id),
    creditsGranted: Number(row.credits_granted),
    bonusGranted: Number(row.bonus_granted),
    // `numeric` comes back from pg as a string so no precision is lost on the
    // way out. Parsing it here keeps the port's shape a number everywhere.
    priceLocal: row.price_local === null || row.price_local === undefined ? null : Number(row.price_local),
    currency: row.currency === null || row.currency === undefined ? null : String(row.currency),
    status: row.status as PurchaseTransaction['status'],
    createdAt: iso(row.created_at),
  };
}

function toIdempotency(row: Record<string, unknown>): IdempotencyRecord {
  return {
    key: String(row.key),
    userId: String(row.user_id),
    sessionId: String(row.session_id),
    requestHash: String(row.request_hash),
    turnId: String(row.turn_id ?? ''),
    status: row.status as IdempotencyRecord['status'],
    responseBody: row.response_body,
    createdAt: iso(row.created_at),
  };
}

/**
 * Wallet account ids are derived from the user id, so the account row can be
 * created on first write without a separate provisioning step.
 */
function userIdForAccount(accountId: string): string {
  return accountId.startsWith('acct_') ? accountId.slice('acct_'.length) : accountId;
}

/** "characters/0: unrecognized_keys calledName; characters/2: …" — enough to grep for. */
function summarizeIssues(error: { issues: { path: PropertyKey[]; code: string; keys?: string[] }[] }): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.join('/')}: ${issue.code}${issue.keys ? ' ' + issue.keys.join(',') : ''}`)
    .join('; ');
}


// eslint-disable-next-line @typescript-eslint/no-explicit-any
function towerRow(r: any): TowerRunRow {
  const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
  return {
    runId: r.run_id,
    userId: r.user_id,
    day: typeof r.day === 'string' ? r.day.slice(0, 10) : new Date(Date.UTC(r.day.getFullYear(), r.day.getMonth(), r.day.getDate())).toISOString().slice(0, 10),
    seed: Number(r.seed),
    fee: r.fee,
    free: r.free,
    startedAt: iso(r.started_at)!,
    lastSeenAt: iso(r.last_seen_at),
    finishedAt: iso(r.finished_at),
    lastFloor: r.last_floor,
    fellOn: r.fell_on,
    cleared: r.cleared,
    reward: r.reward,
    abandoned: r.abandoned,
    suspicious: r.suspicious,
    ticks: r.ticks,
    realMs: r.real_ms,
    appVersion: r.app_version,
    boons: r.boons,
    floors: r.floors,
    inputs: r.inputs,
    practice: !!r.practice,
    streak: r.streak ?? 1,
    modifier: r.modifier ?? null,
    characterId: r.character_id ?? null,
    startFloor: r.start_floor ?? 1,
  };
}
