import { describe, expect, it } from 'vitest';
import { sealedNote } from './sealed.js';

describe('sealedNote', () => {
  it.each([
    'I then go upstairs and open Duke Kassian’s letter.',
    'I break the seal and read it.',
    'I read the note she left.',
    'J’ouvre la lettre du duc.',
    'Je décachette l’enveloppe.',
  ])('speaks up when something is opened: %s', (action) => {
    expect(sealedNote(action)).toContain('finished before then');
  });

  it.each([
    'I open the door.',
    'I write a letter to Duke Vahl and seal it.',
    'I look around.',
    'I hand the parcel to Bette.',
    'J’ouvre la porte.',
  ])('stays out of every other turn: %s', (action) => {
    expect(sealedNote(action)).toBeNull();
  });
});
