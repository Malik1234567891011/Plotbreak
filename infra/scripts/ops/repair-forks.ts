/**
 * Gives forks made before the `copyConversation` fix the storyteller memory
 * they should have inherited, plus the one on-screen turn they lost.
 *
 *   npx tsx infra/scripts/ops/repair-forks.ts --url=postgres://…           # dry run, rolled back
 *   npx tsx infra/scripts/ops/repair-forks.ts --url=postgres://… --apply
 *
 * Only ever inserts rows at or before the fork point. Nothing is updated or
 * deleted, the parent run is only read, and running it twice adds nothing.
 */
import pg from 'pg';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const url = args.find((a) => a.startsWith('--url='))?.slice(6) ?? process.env.DATABASE_URL;
if (!url) {
  console.error('Pass --url=postgres://… or set DATABASE_URL.');
  process.exit(1);
}

const TURN_COLUMNS = `action_text, quality_tier, credits_charged, scene_summary, blocks, checks, mutations,
  state_deltas, suggestions, end_state_prompt, media_plan, hero_asset_id, hero_image_url, resolution, beat_plan,
  rng_seed_hash, revision_after, repair_violations, created_at, panel`;

const client = new pg.Client({
  connectionString: url,
  ssl: /supabase|amazonaws|render|neon/.test(url) ? { rejectUnauthorized: false } : undefined,
});

async function main(): Promise<void> {
  await client.connect();
  try {
    await client.query('BEGIN');
    const { rows: forks } = await client.query<{ session_id: string; parent: string; at: number }>(
      `SELECT session_id, forked_from_session_id AS parent, forked_at_turn_index AS at FROM story_sessions
        WHERE forked_from_session_id IS NOT NULL AND forked_at_turn_index IS NOT NULL ORDER BY created_at`,
    );
    for (const fork of forks) {
      const ids = [fork.parent, fork.session_id, fork.at];
      const conversation = await client.query(
        `INSERT INTO pure_conversation (session_id, turn_index, user_text, assistant_text)
         SELECT $2, turn_index, user_text, assistant_text FROM pure_conversation
          WHERE session_id = $1 AND turn_index <= $3
         ON CONFLICT (session_id, turn_index) DO NOTHING`,
        ids,
      );
      // Skipped if the fork has closed an arc of its own: the numbers would clash.
      const arcs = await client.query(
        `INSERT INTO story_arcs (session_id, arc_index, title, recap, carried, from_turn, to_turn, closed_at_tokens)
         SELECT $2, arc_index, title, recap, carried, from_turn, to_turn, closed_at_tokens FROM story_arcs
          WHERE session_id = $1 AND to_turn <= $3
            AND NOT EXISTS (SELECT 1 FROM story_arcs own WHERE own.session_id = $2)
         ON CONFLICT (session_id, arc_index) DO NOTHING`,
        ids,
      );
      const turn = await client.query(
        `INSERT INTO turns (turn_id, session_id, turn_index, ${TURN_COLUMNS})
         SELECT 'turn_' || right($2::text, 8) || '_' || turn_index, $2, turn_index, ${TURN_COLUMNS} FROM turns t
          WHERE session_id = $1 AND turn_index = $3
            AND NOT EXISTS (SELECT 1 FROM turns own WHERE own.session_id = $2 AND own.turn_index = t.turn_index)
         ON CONFLICT (turn_id) DO NOTHING`,
        ids,
      );
      console.log(
        `${fork.session_id} (forked at ${fork.at}): +${conversation.rowCount} remembered turns, ` +
          `+${arcs.rowCount} arcs, +${turn.rowCount} on-screen turn`,
      );
    }
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    console.log(apply ? 'Applied.' : 'Dry run, nothing written. Add --apply to write.');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
