import logData from "../data/manga/log.json";
import { computeProgress, formatRanges } from "./manga-core.mjs";
import { withBase } from "./url";

// Manga lives apart from the book library on purpose: it never feeds
// getReadBooks(), so book stats, pace, authors, the book timeline and friend
// comparisons are unaffected. Data is written by scripts/manga.mjs.

export interface When {
  label: string; // what we show: "Early 2025"
  start: string; // "2025-01" — month bounds, only for sorting + picking years
  end: string;
}
export interface MangaVolume {
  n: number;
  from: number;
  to: number;
  cover?: string;
  done: number;
  total: number;
  state: "read" | "partial" | "unread";
}
export interface MangaSession {
  from: number;
  to: number;
  when: When | null;
  finished: number[]; // volumes completed during this stretch
  partial: number[]; // volumes touched but still incomplete afterwards
}
export interface MangaSeries {
  slug: string;
  href: string;
  title: string;
  author: string;
  ended: boolean;
  numbering?: string;
  status?: string;
  rating?: number;
  note?: string;
  volumes: MangaVolume[];
  sessions: MangaSession[]; // oldest first, undated before dated
  readCount: number;
}
export interface MangaBlock {
  series: MangaSeries;
  session: MangaSession;
}

interface RawVolume { n: number; from: number; to: number; cover?: string }
interface RawSeries {
  slug: string; title: string; author: string; ended: boolean;
  numbering?: string; volumes: RawVolume[];
}
interface LogEntry {
  sessions: { from: number; to: number; when: When | null }[];
  status?: string; rating?: number; note?: string;
}

const STATUS_LABELS: Record<string, string> = {
  finished: "Finished",
  "caught-up": "Caught up",
  reading: "In progress",
  dropped: "Dropped",
};

const files = import.meta.glob<{ default: RawSeries }>("../data/manga/series/*.json", {
  eager: true,
});
const log = logData as unknown as Record<string, LogEntry>;

const lastEnd = (s: MangaSeries) => s.sessions.at(-1)?.when?.end ?? "";

/** Every logged series, most recently read first (undated last). */
export function getMangaSeries(): MangaSeries[] {
  return Object.values(files)
    .map((f) => f.default)
    .filter((raw) => log[raw.slug])
    .map((raw) => {
      const entry = log[raw.slug];
      const { volumes, sessions } = computeProgress(raw.volumes, entry.sessions) as {
        volumes: MangaVolume[];
        sessions: MangaSession[];
      };
      return {
        slug: raw.slug,
        href: withBase(`/manga/${raw.slug}`),
        title: raw.title,
        author: raw.author,
        ended: raw.ended,
        numbering: raw.numbering,
        // "Finished" beside unread volumes looks wrong when I started partway in.
        status:
          entry.status === "finished" && volumes.some((v) => v.state !== "read")
            ? "Read to the end"
            : entry.status && STATUS_LABELS[entry.status],
        rating: entry.rating,
        note: entry.note,
        volumes: volumes.map((v) => ({ ...v, cover: v.cover && withBase(v.cover) })),
        sessions,
        readCount: volumes.filter((v) => v.state === "read").length,
      };
    })
    .sort((a, b) => lastEnd(b).localeCompare(lastEnd(a)) || a.title.localeCompare(b.title));
}

/** Dated stretches of reading, newest first. Undated ones have no place here. */
export function getMangaBlocks(): MangaBlock[] {
  return getMangaSeries()
    .flatMap((series) => series.sessions.map((session) => ({ series, session })))
    .filter((b) => b.session.when)
    .sort(
      (a, b) =>
        b.session.when!.end.localeCompare(a.session.when!.end) ||
        b.session.when!.start.localeCompare(a.session.when!.start) ||
        a.series.title.localeCompare(b.series.title)
    );
}

export const startYear = (s: MangaSession) => Number(s.when!.start.slice(0, 4));
export const endYear = (s: MangaSession) => Number(s.when!.end.slice(0, 4));

/** Every year any dated stretch touches, including the middle of long ones. */
export function getMangaYears(): number[] {
  const years = new Set<number>();
  for (const { session } of getMangaBlocks())
    for (let y = startYear(session); y <= endYear(session); y++) years.add(y);
  return [...years];
}

/**
 * A year's manga. A stretch appears in every year it spans, but its volumes
 * count only in the year it ended: we don't know how they split.
 */
export function getMangaYear(year: number) {
  const blocks = getMangaBlocks().filter(
    ({ session }) => startYear(session) <= year && endYear(session) >= year
  );
  const volumes = blocks
    .filter(({ session }) => endYear(session) === year)
    .reduce((n, { session }) => n + session.finished.length, 0);
  return { blocks, volumes };
}

/** "Vols. 1–2 + part of 3" */
export function volumesLabel({ finished, partial }: MangaSession): string {
  const full = finished.length
    ? `${finished.length === 1 ? "Vol." : "Vols."} ${formatRanges(finished)}`
    : "";
  const part = partial.length ? `part of ${full ? "" : "vol. "}${formatRanges(partial)}` : "";
  return [full, part].filter(Boolean).join(" + ") || "Not in a volume yet";
}

/** Keep "May 2026" on one line when a date range wraps. */
export const whenLabel = (s: MangaSession) =>
  s.when ? s.when.label.replace(/ (?=\d{4})/g, "\u00a0") : "Undated";

export const plural = (n: number, word: string) =>
  `${n} ${word}${n === 1 || word === "series" ? "" : "s"}`;
