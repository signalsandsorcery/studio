/** The panels name a new track by its family and the clock (`drum-1798140891542`): right for a program, not for a musician. */
const MADE_UP = /^([a-z][a-z0-9]*)-\d{13}(?:-|$)/;
const WORDS: Readonly<Record<string, string>> = { drum: 'Drums', voice: 'Voice', arp: 'Arp' };

/** "Drums 1", "Bass 2": the next number of its kind in the song. A name that somebody chose stays. */
export function trackNameFor(asked: string, taken: Iterable<string>): string {
  const family = MADE_UP.exec(asked)?.[1];
  if (!family) return asked;
  const word = WORDS[family] ?? family[0].toUpperCase() + family.slice(1);
  let last = 0;
  for (const name of taken) {
    if (name.startsWith(`${word} `) && /^\d{1,6}$/.test(name.slice(word.length + 1))) last = Math.max(last, Number(name.slice(word.length + 1)));
  }
  return `${word} ${last + 1}`;
}
