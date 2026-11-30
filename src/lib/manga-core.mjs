// Pure manga logic shared by the site (src/lib/manga.ts) and the command
// (scripts/manga.mjs), so `lookup` and the pages can never disagree.
//
// Reading is stored as CHAPTER RANGES, never "up to volume X": a range can
// start mid-series, and a volume is only "read" when all its chapters are.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PARTS = {
  early: [1, 4], mid: [5, 8], late: [9, 12],
  spring: [3, 5], summer: [6, 8], fall: [9, 11], autumn: [9, 11],
};
const ym = (y, m) => `${y}-${String(m).padStart(2, "0")}`;

function parsePoint(raw) {
  const s = raw.trim().toLowerCase();
  let m;
  if ((m = s.match(/^(\d{4})$/)))
    return { label: m[1], start: ym(m[1], 1), end: ym(m[1], 12) };
  if ((m = s.match(/^(\d{4})-(\d{1,2})$/)) && +m[2] >= 1 && +m[2] <= 12)
    return { label: `${MONTHS[m[2] - 1]} ${m[1]}`, start: ym(m[1], +m[2]), end: ym(m[1], +m[2]) };
  if ((m = s.match(/^([a-z]+)[ -](\d{4})$/))) {
    const part = PARTS[m[1]];
    if (part)
      return {
        label: `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}`,
        start: ym(m[2], part[0]),
        end: ym(m[2], part[1]),
      };
    const i = m[1].length >= 3 ? MONTHS.findIndex((x) => m[1].startsWith(x.toLowerCase())) : -1;
    if (i >= 0) return { label: `${MONTHS[i]} ${m[2]}`, start: ym(m[2], i + 1), end: ym(m[2], i + 1) };
  }
  throw new Error(
    `Can't read the date "${raw}". Try 2024, 2022-2023, "early 2025", "summer 2025", 2026-02, "Dec 2025 -> May 2026", or undated.`
  );
}

/** Approximate date -> { label, start, end } (month bounds used ONLY for sorting/years), or null if undated. */
export function parseWhen(raw) {
  const s = String(raw).trim();
  if (/^undated$/i.test(s)) return null;
  const years = s.match(/^(\d{4})\s*[-–]\s*(\d{4})$/);
  const ends = years ? [years[1], years[2]] : s.split(/\s*(?:→|->|\.\.|–|\sto\s)\s*/);
  if (ends.length > 2) throw new Error(`Too many dates in "${raw}".`);
  const a = parsePoint(ends[0]);
  if (ends.length === 1) return a;
  const b = parsePoint(ends[1]);
  if (b.end < a.start) throw new Error(`"${raw}" ends before it starts.`);
  return { label: years ? `${a.label}–${b.label}` : `${a.label} → ${b.label}`, start: a.start, end: b.end };
}

/** Where a finished chapter lands. `finished` = last volume wholly at or before it. */
export function locateChapter(volumes, chapter) {
  const last = volumes[volumes.length - 1];
  const finished = volumes.filter((v) => v.to <= chapter).pop() ?? null;
  const inside = volumes.find((v) => v.from <= chapter && chapter < v.to) ?? null;
  return { finished, inside, uncollected: chapter > last.to };
}

/** Volume states + what each stretch of reading finished. */
export function computeProgress(volumes, sessions) {
  // Undated first: we can't place them, so they count as already read.
  const ordered = [...sessions].sort((a, b) =>
    (a.when?.end ?? "").localeCompare(b.when?.end ?? "") ||
    (a.when?.start ?? "").localeCompare(b.when?.start ?? "") ||
    a.from - b.from
  );
  const read = new Set();
  const countIn = (v) => {
    let n = 0;
    for (let c = v.from; c <= v.to; c++) if (read.has(c)) n++;
    return n;
  };
  const size = (v) => v.to - v.from + 1;

  const results = ordered.map((s) => {
    const hit = volumes.filter((v) => v.from <= s.to && v.to >= s.from);
    const before = new Map(hit.map((v) => [v.n, countIn(v) === size(v)]));
    for (let c = s.from; c <= s.to; c++) read.add(c);
    const finished = hit
      .filter((v) => {
        const reread = s.from <= v.from && s.to >= v.to;
        return countIn(v) === size(v) && (!before.get(v.n) || reread);
      })
      .map((v) => v.n);
    const partial = hit.filter((v) => countIn(v) < size(v)).map((v) => v.n);
    return { ...s, finished, partial };
  });

  return {
    sessions: results,
    volumes: volumes.map((v) => {
      const done = countIn(v);
      const total = size(v);
      return { ...v, done, total, state: done === total ? "read" : done > 0 ? "partial" : "unread" };
    }),
  };
}

/** [1,2,3,7] -> "1–3, 7" */
export function formatRanges(nums) {
  const out = [];
  for (const n of nums) {
    const last = out[out.length - 1];
    if (last && n === last[1] + 1) last[1] = n;
    else out.push([n, n]);
  }
  return out.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join(", ");
}
