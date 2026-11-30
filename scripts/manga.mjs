#!/usr/bin/env node
/*
 * manga.mjs — the manga log. Entirely separate from the Goodreads sync.
 *
 *   npm run manga -- add "Death Note" --chapters 1-41 --when undated
 *   npm run manga -- add "Tokyo Ghoul" --volumes 1-14 --when 2022-2023
 *   npm run manga -- add "Jujutsu Kaisen" --all --when 2026-02 --alias jjk
 *   npm run manga -- progress csm --chapter 160 --when 2026-11
 *   npm run manga -- lookup hxh 290
 *   npm run manga -- set jjk --rating 4.5 --status finished --note "…"
 *   npm run manga -- cover jjk 22 ./jjk-22.jpg
 *   npm run manga -- refresh [series]
 *
 * "--chapter 290" means chapter 290 is FINISHED. `add` logs an explicit range
 * (also for rereads); `progress` continues from the furthest chapter logged
 * and never fills earlier gaps. Both show the result and ask before saving.
 *
 * Flags: --dry-run (save nothing), --yes (don't ask), --page "Wikipedia page",
 * --part N (Nth volume list on that page, e.g. a sequel), --anilist ID,
 * --force (refresh only: accept changed/removed volumes).
 */
import { readFile, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import { ROOT, slugify, buildSeries, attachCovers, fetchCovers, saveCover } from "./manga-lib.mjs";
import { parseWhen, locateChapter, computeProgress, formatRanges } from "../src/lib/manga-core.mjs";

const DATA = path.join(ROOT, "src", "data", "manga");
const LOG = path.join(DATA, "log.json");
const STATUSES = ["finished", "caught-up", "reading", "dropped"];
const str = { type: "string" };
const bool = { type: "boolean" };

const readJson = async (f) => JSON.parse(await readFile(f, "utf8"));
const writeJson = (f, d) => writeFile(f, JSON.stringify(d, null, 2) + "\n");
const seriesFile = (slug) => path.join(DATA, "series", `${slug}.json`);
const norm = (s) => slugify(s);

async function main() {
  const { values: opt, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      chapters: str, volumes: str, all: bool, chapter: str, volume: str, when: str,
      alias: { type: "string", multiple: true }, rating: str, status: str, note: str,
      page: str, part: str, anilist: str,
      "dry-run": bool, yes: bool, force: bool,
    },
  });
  const [command, name, ...rest] = positionals;
  const log = await readJson(LOG);
  const overrides = await readJson(path.join(DATA, "overrides.json"));
  const files = (await readdir(path.join(DATA, "series"))).filter((f) => f.endsWith(".json"));
  const catalog = new Map();
  for (const f of files) {
    const s = await readJson(path.join(DATA, "series", f));
    catalog.set(s.slug, s);
  }
  const find = (q) => {
    const key = norm(q);
    return [...catalog.values()].find(
      (s) => s.slug === key || (log[s.slug]?.aliases ?? []).some((a) => norm(a) === key)
    );
  };
  const need = (q) => {
    if (!q) throw new Error("Which series? Give a title or alias.");
    const s = find(q);
    if (!s) throw new Error(`"${q}" isn't in the log. Known: ${[...catalog.keys()].join(", ") || "none"}. Use \`add\` first.`);
    return s;
  };
  const build = (title, known) =>
    buildSeries(title, {
      known,
      overrides,
      page: opt.page ?? known?.source.page,
      part: opt.part ? int(opt.part, "--part") : known?.source.part,
      anilistId: opt.anilist ? int(opt.anilist, "--anilist") : known?.anilistId,
    });
  const save = async (series, entry) => {
    await writeJson(seriesFile(series.slug), await attachCovers(series));
    await writeJson(LOG, { ...log, [series.slug]: entry });
  };

  switch (command) {
    case "add": {
      if (!name) throw new Error("Which series? Give a title.");
      if (!opt.when) throw new Error("--when is required (use --when undated if you don't know).");
      const when = checkedWhen(opt.when);
      const known = find(name);
      const series = known ?? (await build(name));
      if (!known && catalog.has(series.slug)) throw new Error(`${series.title} already exists.`);
      const [from, to] = pickRange(series, opt);
      const old = log[series.slug] ?? { sessions: [] };
      const entry = withMeta({ ...old, sessions: [...old.sessions, { from, to, when }] }, opt);
      preview(series, entry, { from, to, when });
      if (!(await confirm(opt))) return;
      const { matched, ...record } = series;
      await save(record, entry);
      if (!known) await covers(record);
      console.log("Saved.");
      break;
    }

    case "progress": {
      const series = need(name);
      if (!opt.when) throw new Error("--when is required.");
      const when = checkedWhen(opt.when);
      if (!opt.chapter === !opt.volume) throw new Error("Give either --chapter N or --volume N.");
      const to = opt.chapter ? int(opt.chapter, "--chapter") : vol(series, int(opt.volume, "--volume")).to;
      checkChapter(series, to);
      const entry = structuredClone(log[series.slug]);
      const furthest = entry.sessions.reduce((a, b) => (b.to > a.to ? b : a));
      if (to <= furthest.to)
        throw new Error(`Already logged through chapter ${furthest.to}. For a reread or a gap, use \`add\` with --chapters.`);
      const from = furthest.to + 1;
      // Same stretch of time, picked straight back up: extend it.
      if (when && furthest.when?.label === when.label) furthest.to = to;
      else entry.sessions.push({ from, to, when });
      const updated = withMeta(entry, opt);
      preview(series, updated, { from, to, when });
      if (!(await confirm(opt))) return;
      await save(series, updated);
      console.log("Saved.");
      break;
    }

    case "lookup": {
      if (!name || !rest[0]) throw new Error('Usage: lookup "Series" <chapter>');
      const series = find(name) ?? (await build(name));
      const chapter = int(rest[0], "chapter");
      checkChapter(series, chapter);
      console.log(`${series.title}, after finishing chapter ${chapter}: ${describe(series, chapter)}`);
      if (series.numbering) console.log(`Note: ${series.numbering}`);
      break;
    }

    case "set": {
      const series = need(name);
      if (![opt.rating, opt.status, opt.note, opt.alias].some((v) => v !== undefined))
        throw new Error("Nothing to set: use --rating, --status, --note or --alias.");
      const entry = withMeta(log[series.slug], opt);
      const { sessions, ...shown } = entry;
      console.log(series.title, shown);
      if (!(await confirm(opt))) return;
      await save(series, entry);
      console.log("Saved.");
      break;
    }

    case "cover": {
      const series = need(name);
      if (!rest[1]) throw new Error('Usage: cover "Series" <volume> <image file>');
      const v = vol(series, int(rest[0], "volume"));
      const image = await readFile(path.resolve(rest[1]));
      console.log(`Use ${rest[1]} as the cover of ${series.title} vol. ${v.n}.`);
      if (!(await confirm(opt))) return;
      await saveCover(series.slug, v.n, image);
      await writeJson(seriesFile(series.slug), await attachCovers(series));
      console.log("Saved.");
      break;
    }

    case "refresh": {
      // Build and check EVERYTHING before writing anything.
      const targets = name ? [need(name)] : [...catalog.values()];
      if (!name && (opt.page || opt.part || opt.anilist))
        throw new Error("--page, --part and --anilist need a series name.");
      const fresh = [];
      const problems = [];
      for (const old of targets) {
        const { matched, ...next } = await build(old.title, old);
        for (const v of old.volumes) {
          const now = next.volumes.find((x) => x.n === v.n);
          if (!now) problems.push(`${old.title} vol. ${v.n} disappeared`);
          else if (now.from !== v.from || now.to !== v.to)
            problems.push(`${old.title} vol. ${v.n}: ch. ${v.from}–${v.to} became ${now.from}–${now.to}`);
        }
        const added = next.volumes.length - old.volumes.length;
        console.log(`${old.title}: ${added > 0 ? `${added} new volume(s)` : "no new volumes"}`);
        fresh.push(next);
      }
      if (problems.length && !opt.force)
        throw new Error(`Existing volumes changed, so nothing was saved:\n  ${problems.join("\n  ")}\nIf that's right, rerun with --force.`);
      if (problems.length) console.warn(`Accepting:\n  ${problems.join("\n  ")}`);
      if (opt["dry-run"]) return console.log("Dry run: nothing saved.");
      for (const s of fresh) await writeJson(seriesFile(s.slug), await attachCovers(s));
      for (const s of fresh) await covers(s);
      console.log("Refreshed. Your reading log wasn't touched.");
      break;
    }

    default:
      throw new Error("Commands: add, progress, lookup, set, cover, refresh. See the top of scripts/manga.mjs.");
  }
}

function int(raw, label) {
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${label} must be a whole number above 0, got "${raw}".`);
  return Number(raw);
}

function checkedWhen(raw) {
  const when = parseWhen(raw);
  if (when && when.start > new Date().toISOString().slice(0, 7)) throw new Error(`"${raw}" is in the future.`);
  return when;
}

function vol(series, n) {
  const v = series.volumes.find((x) => x.n === n);
  if (!v) throw new Error(`${series.title} has volumes 1–${series.volumes.length}, not ${n}.`);
  return v;
}

function checkChapter(series, chapter) {
  const last = series.volumes.at(-1).to;
  if (series.ended && chapter > last)
    throw new Error(`${series.title} ends at chapter ${last}, so ${chapter} can't be right.`);
}

function pickRange(series, opt) {
  if ([opt.all, opt.chapters, opt.volumes].filter(Boolean).length !== 1)
    throw new Error("Give exactly one of --all, --chapters A-B or --volumes A-B.");
  if (opt.all) return [1, series.volumes.at(-1).to];
  const m = (opt.chapters ?? opt.volumes).match(/^(\d+)(?:-(\d+|end))?$/);
  if (!m) throw new Error("Ranges look like 1-41, 12, or 140-end.");
  const last = opt.chapters ? series.volumes.at(-1).to : series.volumes.length;
  const a = int(m[1], "range start");
  const b = m[2] === "end" ? last : int(m[2] ?? m[1], "range end");
  if (b < a) throw new Error("That range runs backwards.");
  if (opt.volumes) return [vol(series, a).from, vol(series, b).to];
  checkChapter(series, b);
  return [a, b];
}

function withMeta(entry, opt) {
  const next = { ...entry };
  if (opt.rating !== undefined) {
    const r = Number(opt.rating);
    if (!(r > 0 && r <= 5)) throw new Error("--rating must be above 0 and at most 5.");
    next.rating = r;
  }
  if (opt.status !== undefined) {
    if (!STATUSES.includes(opt.status)) throw new Error(`--status must be one of: ${STATUSES.join(", ")}.`);
    next.status = opt.status;
  }
  if (opt.note !== undefined) next.note = opt.note;
  if (opt.alias) next.aliases = [...new Set([...(next.aliases ?? []), ...opt.alias])];
  return next;
}

function describe(series, chapter) {
  const { finished, inside, uncollected } = locateChapter(series.volumes, chapter);
  const parts = [finished ? `finished vol. ${finished.n}` : "no volume finished yet"];
  if (inside)
    parts.push(`${chapter - inside.from + 1} of ${inside.to - inside.from + 1} chapters into vol. ${inside.n}`);
  else if (uncollected)
    parts.push(`chapters after ${series.volumes.at(-1).to} aren't in a listed volume yet (try \`refresh\`)`);
  else {
    const next = series.volumes.find((v) => v.n === finished.n + 1);
    if (next) parts.push(`vol. ${next.n} starts at ${next.from}`);
  }
  return parts.join("; ");
}

function preview(series, entry, { from, to, when }) {
  const { volumes } = computeProgress(series.volumes, entry.sessions);
  const read = volumes.filter((v) => v.state === "read").map((v) => v.n);
  const partial = volumes.filter((v) => v.state === "partial");
  console.log(`\n${series.title} — ${series.author}${series.ended ? "" : " (ongoing)"}`);
  if (series.matched) console.log(`  Matched    AniList "${series.matched}" · Wikipedia "${series.source.page}"`);
  console.log(`  Logging    ch. ${from}–${to}, ${when?.label ?? "undated"}`);
  console.log(`  Finished   ${read.length ? `vol. ${formatRanges(read)}` : "no volumes"} (of ${volumes.length})`);
  for (const v of partial) console.log(`  Partial    vol. ${v.n}: ${v.done} of ${v.total} chapters`);
  if (to > series.volumes.at(-1).to)
    console.log(`  Note       ch. ${series.volumes.at(-1).to + 1}–${to} aren't in a listed volume yet`);
  if (series.numbering) console.log(`  Note       ${series.numbering}`);
}

async function confirm(opt) {
  if (opt["dry-run"]) {
    console.log("Dry run: nothing saved.");
    return false;
  }
  if (opt.yes) return true;
  if (!process.stdin.isTTY) throw new Error("Can't ask for confirmation here. Rerun with --yes to save.");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question("Save this? [y/N] ");
  rl.close();
  if (/^y(es)?$/i.test(answer.trim())) return true;
  console.log("Nothing saved.");
  return false;
}

async function covers(series) {
  console.log(`Checking covers for ${series.title}…`);
  const missing = await fetchCovers(series);
  await writeJson(seriesFile(series.slug), await attachCovers(series));
  if (missing.length)
    console.log(`  No cover for vol. ${formatRanges(missing)}. Add one with: npm run manga -- cover ${series.slug} <volume> <image>`);
}

main().catch((err) => {
  console.error(`\n${err.message}\n`);
  process.exit(1);
});
