/**
 * A one-turn reminder for the beat where a player opens a letter or parcel.
 *
 * The storyteller only invents a letter's contents when it is opened, and it
 * reached for the newest events in the transcript: a letter sealed on Day 2
 * morning came out answering a note the player sent that afternoon, with the
 * gloves they had asked for folded inside. A standing rule in the constitution
 * did not change that (4 of 5 replays still did it), so this sits next to the
 * action, on the one turn it matters, and costs every other turn nothing.
 */
const OPENS =
  /\b(open(?:s|ed|ing)?|read(?:s|ing)?|unseal\w*|unfold\w*|unwrap\w*|break(?:s|ing)?|tear(?:s|ing)?|ouvr\w*|lis|lire|décach\w*|dépli\w*|déball\w*|romps|brise)(?![\p{L}])/iu;
const SEALED =
  /(?<![\p{L}])(letters?|envelopes?|parcels?|packages?|notes?|scrolls?|missives?|messages?|seals?|lettres?|enveloppes?|colis|paquets?|parchemins?|sceaux?|billets?)(?![\p{L}])/iu;

export function sealedNote(actionText: string): string | null {
  if (!OPENS.test(actionText) || !SEALED.test(actionText)) return null;
  return [
    '(If this opens a letter, note or parcel that arrived in an earlier beat: find the beat where it arrived.',
    'It was finished before then, so its writer knows nothing the player has said, asked for, sent or',
    'discovered since. If the player later asked the writer for something, that request had not been made:',
    'the thing is not enclosed, not on its way and not mentioned, even in a closing line. The reply to it is',
    'a different letter that has not come yet. Never mention this note.)',
  ].join('\n');
}
