/*
 * The server writes its messages in English. In the Arabic screens they are looked up here by their English text;
 * {0}, {1}, ... stand for the names and amounts inside them, and {n} for a count. A message with no entry is shown
 * as it came.
 * scripts/check-server-text.cjs fails when the server gains a message that has no entry.
 */
import ar from '../i18n/server-messages.ar.json';

const words: Record<string, string> = ar;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const SLOT = /\{(?:\d+|n)\}/;
const SLOTS = /(\{(?:\d+|n)\})/;
const SLOTS_ALL = /\{(?:\d+|n)\}/g;

/** Messages with values in them, the most specific first. */
const patterns = Object.keys(words)
  .filter((english) => SLOT.test(english))
  .sort((a, b) => b.split(SLOT).join('').length - a.split(SLOT).join('').length)
  .map((english) => ({
    // The split keeps each slot between the literal pieces.
    match: new RegExp(
      `^${english
        .split(SLOTS)
        .map((piece) => (piece === '{n}' ? '(\\d+)' : SLOT.test(piece) ? '([\\s\\S]*?)' : escape(piece)))
        .join('')}$`,
    ),
    slots: (english.match(SLOTS_ALL) ?? []) as string[],
    arabic: words[english],
  }));

export function toArabic(text: string, depth = 0): string {
  if (Object.prototype.hasOwnProperty.call(words, text)) return words[text];
  // A message about one line of a form arrives with the field's path in front.
  const inLine = /^(?:\w+\.\d+\.)+/.exec(text);
  if (inLine && Object.prototype.hasOwnProperty.call(words, text.slice(inLine[0].length))) return words[text.slice(inLine[0].length)];
  for (const { match, slots, arabic } of patterns) {
    const found = match.exec(text);
    if (!found) continue;
    // A value may itself be a list of messages, or a status word.
    return arabic.replace(SLOTS_ALL, (slot) => {
      const value = found[slots.indexOf(slot) + 1] ?? '';
      return depth ? value : value.split('; ').map(listed).join('؛ ');
    });
  }
  return text;
}

/** One value, which may be a comma list such as "2 invoice(s), 1 payment(s)". */
function listed(value: string): string {
  const parts = value.split(', ');
  const arabic = parts.map((part) => toArabic(part, 1));
  // A name with a comma in it is left as it was written.
  return arabic.every((part, i) => part !== parts[i]) ? arabic.join('، ') : toArabic(value, 1);
}

/** The text in the language the screen is in. */
export function serverText(text: string): string {
  if (typeof document === 'undefined' || document.documentElement.lang !== 'ar' || !text) return text;
  return toArabic(text);
}
