// What the polite live region says while a reply streams: only text not yet said, cut at sentence ends.

// A sentence end is . ! ? or … (plus closing quotes or brackets) followed by whitespace, or a newline. Requiring the
// whitespace keeps "3.14" and "e.g." mid-chunk from being cut, and the closing flush says whatever is left.
const sentenceEnd = /[.!?…]["')\]]*(?=\s)|\n/g;

export interface Announcer {
  /** The text newly worth saying after the reply grew to `full`, or null. */
  chunk(full: string): string | null;
  /** Whatever of `full` has not been said, or null. */
  finish(full: string): string | null;
}

export function createAnnouncer(): Announcer {
  let said = 0;

  return {
    chunk(full) {
      const pending = full.slice(said);
      let cut = -1;
      for (const match of pending.matchAll(sentenceEnd)) cut = match.index + match[0].length;
      if (cut < 0) return null;
      said += cut;
      return pending.slice(0, cut).trim() || null;
    },
    finish(full) {
      const rest = full.slice(said).trim();
      said = full.length;
      return rest || null;
    },
  };
}
