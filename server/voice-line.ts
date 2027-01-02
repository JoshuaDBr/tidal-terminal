import { readMarks } from "../web/src/lib/marks.ts";

/**
 * Where a voice note began and finished, told to the agent. Tidal keeps the marks in the note's file name, and the
 * file is renamed on its way to the agent; a voice note carries no text of its own. So a short line goes with it.
 * The page leaves the line out: the note already shows its marks there.
 */
const OPENING = "⚑ Tidal: for the voice note sent with this line: began ", END = ". No reply needed to this line.";

/** The line for a note with this name; null for one without marks. */
export function voiceLine(name: string): string | null {
  const marks = readMarks(name);
  return marks && `${OPENING}${marks.began}; finished ${marks.finished}${END}`;
}

export const isVoiceLine = (text: string): boolean => text.startsWith(OPENING) && text.endsWith(END) && !text.includes("\n");
