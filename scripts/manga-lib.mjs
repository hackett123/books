// Manga metadata sources. Deliberately independent of the Goodreads scripts.
//   Wikipedia    — volume list: chapter ranges + English-edition ISBNs
//   AniList      — title, author, whether the series has ended
//   Open Library — covers, looked up by ISBN (title search is unreliable)
import { mkdir, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HEADERS = { "User-Agent": "manga-catalog/1.0" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const slugify = (t) =>
  t.toLowerCase().replace(/×/g, "x").replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

async function getJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { ...HEADERS, ...init.headers },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.json();
}

const wiki = (params) =>
  getJson(`https://en.wikipedia.org/w/api.php?${new URLSearchParams({ format: "json", redirects: "1", ...params })}`);

async function wikitext(page) {
  const d = await wiki({ action: "parse", page, prop: "wikitext" });
  return d.error ? null : { page: d.parse.title, text: d.parse.wikitext["*"] };
}

/** Parse numbering run `part` (1 = first; a page may restart at volume 1 for a sequel). */
export function parseVolumes(text, part = 1) {
  const clean = text.replace(/<!--[\s\S]*?-->/g, "").replace(/<ref[^>]*\/>|<ref[\s\S]*?<\/ref>/g, "");
  const runs = [];
  for (const chunk of clean.split(/\{\{Graphic novel list[ \t]*\n/i).slice(1)) {
    // The final block would otherwise swallow "chapters not yet collected".
    const block = chunk.split(/\{\{Graphic novel list\/footer|\n==/i)[0];
    const n = Number(block.match(/\|\s*VolumeNumber\s*=\s*(\d+)/)?.[1]);
    if (!n) continue;
    if (!runs.length || n <= runs.at(-1).at(-1).n) runs.push([]);
    const isbn = block.match(/\|\s*LicensedISBN\s*=\s*([\d-]{10,}X?)/)?.[1].replace(/-/g, "");

    const chapters = [];
    let next = null; // inside a {{Numbered list}}: number of the next item
    for (const line of block.split("\n")) {
      const open = line.match(/\{\{Numbered list\s*(?:\|\s*start\s*=\s*"?(\d+))?/i);
      const explicit = line.match(/^\s*[*#]\s*(\d{1,4})\.\s/);
      if (open) next = Number(open[1] ?? 1);
      else if (next !== null && /^\s*\}\}\s*$/.test(line)) next = null;
      else if (next !== null && /^\s*\|\s*start\s*=\s*"?(\d+)/.test(line)) next = Number(line.match(/(\d+)/)[1]);
      else if (next !== null && /^\s*\|/.test(line)) chapters.push(next++);
      else if (explicit) chapters.push(Number(explicit[1]));
    }
    runs.at(-1).push({
      n,
      ...(chapters.length && { from: Math.min(...chapters), to: Math.max(...chapters), listed: chapters.length }),
      ...(isbn && { isbn }),
    });
  }
  return runs[part - 1] ?? [];
}

/** Apply hand corrections, drop unreleased trailing volumes, and refuse anything that doesn't add up. */
export function finalizeVolumes(parsed, override = {}) {
  const volumes = parsed.map((v) => {
    const range = override.chapters?.[v.n];
    return range ? { n: v.n, from: range[0], to: range[1], ...(v.isbn && { isbn: v.isbn }) } : { ...v };
  });
  while (volumes.length && volumes.at(-1).from === undefined) volumes.pop();
  if (!volumes.length)
    throw new Error("no usable chapter ranges on the page. Add them under `chapters` in src/data/manga/overrides.json.");
  let expected = 1;
  volumes.forEach((v, i) => {
    if (v.n !== i + 1) throw new Error(`expected volume ${i + 1}, found ${v.n}`);
    if (v.from !== expected)
      throw new Error(`volume ${v.n} starts at chapter ${v.from ?? "?"}, expected ${expected}`);
    if (v.to < v.from || (v.listed && v.listed !== v.to - v.from + 1))
      throw new Error(`volume ${v.n} lists ${v.listed} chapters but spans ${v.from}–${v.to}`);
    expected = v.to + 1;
    delete v.listed;
  });
  return volumes;
}

async function findPage(title) {
  const tries = [`List of ${title} chapters`, `List of ${title.replace(/ x /i, " × ")} chapters`, title];
  for (const t of [...new Set(tries)]) {
    const hit = await wikitext(t);
    if (hit && /\{\{Graphic novel list[ \t]*\n/i.test(hit.text)) return hit;
  }
  throw new Error(`no Wikipedia volume list found for "${title}". Pass it with --page "Exact page title".`);
}

async function fetchAniList(names, id) {
  // A search's top hit can be an unrelated series, so a title has to match:
  // exactly, or as the part before a subtitle ("Demon Slayer: Kimetsu…").
  const query = `query($s:String,$id:Int){Page(perPage:10){media(search:$s,id:$id,type:MANGA,isAdult:false){
    id status synonyms title{english romaji} staff(perPage:12){edges{role node{name{full}}}}}}}`;
  const ask = async (variables) =>
    (await getJson("https://graphql.anilist.co", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    })).data.Page.media;
  let m;
  if (id) [m] = await ask({ id });
  for (const name of id ? [] : names) {
    const want = slugify(name);
    const hits = await ask({ s: name });
    const titles = (x) => [x.title.english, x.title.romaji, ...x.synonyms].filter(Boolean);
    m =
      hits.find((x) => titles(x).some((t) => slugify(t) === want)) ??
      hits.find((x) => titles(x).some((t) => slugify(t.split(":")[0]) === want));
    if (m) break;
  }
  if (!m) throw new Error(`AniList has no title matching "${names[0]}". Pass the right one with --anilist <id>.`);
  const by = (re) => m.staff.edges.filter((e) => re.test(e.role)).map((e) => e.node.name.full);
  const authors = [...new Set([...by(/^(Story & Art|Story|Original Creator)$/), ...by(/^Art$/)])];
  return {
    anilistId: m.id,
    title: m.title.english ?? m.title.romaji,
    author: authors.join(" & "),
    ended: m.status === "FINISHED",
  };
}

/** Build one catalog entry from the live sources. Writes nothing. */
export async function buildSeries(title, { page, part = 1, anilistId, overrides = {}, known } = {}) {
  const name = known?.title ?? title;
  const slug = known?.slug ?? slugify(name);
  const src = page ? await wikitext(page) : await findPage(title);
  if (!src) throw new Error(`Wikipedia has no page "${page}".`);
  // The full name on Wikipedia helps when you typed a short one, but a later
  // list on the page is a different series, so it can't stand in for that.
  const pageName = src.page.match(/^List of (.+?) chapters/)?.[1];
  const meta = await fetchAniList(part === 1 && pageName ? [pageName, title] : [title], anilistId);
  let volumes;
  try {
    volumes = finalizeVolumes(parseVolumes(src.text, part), overrides[slug]);
  } catch (err) {
    throw new Error(`${name}: ${err.message} (Wikipedia: "${src.page}")`);
  }
  return {
    slug,
    title: name,
    matched: meta.title,
    author: overrides[slug]?.author ?? meta.author,
    ended: meta.ended,
    anilistId: meta.anilistId,
    source: { page: src.page, part },
    ...(overrides[slug]?.numbering && { numbering: overrides[slug].numbering }),
    volumes,
  };
}

// ---- Covers -------------------------------------------------------------
const coverPath = (slug, n) => `/covers/manga/${slug}/${String(n).padStart(2, "0")}.webp`;
const coverFile = (slug, n) => path.join(ROOT, "public", coverPath(slug, n));
const exists = (f) => access(f).then(() => true, () => false);

export async function saveCover(slug, n, input) {
  const file = coverFile(slug, n);
  const img = sharp(input);
  const { width = 0 } = await img.metadata();
  if (width < 100) throw new Error(`image is only ${width}px wide`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, await img.resize({ width: 320, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer());
}

/** Point each volume at its local cover, if we have one. */
export async function attachCovers(series) {
  for (const v of series.volumes) {
    if (await exists(coverFile(series.slug, v.n))) v.cover = coverPath(series.slug, v.n);
    else delete v.cover;
  }
  return series;
}

/** Download covers we don't have. Open Library allows 100 ISBN lookups per 5 min, hence the pause. */
export async function fetchCovers(series) {
  const missing = [];
  for (const v of series.volumes) {
    if (await exists(coverFile(series.slug, v.n))) continue;
    if (!v.isbn) { missing.push(v.n); continue; }
    await sleep(3200);
    try {
      const res = await fetch(`https://covers.openlibrary.org/b/isbn/${v.isbn}-L.jpg?default=false`, {
        headers: HEADERS,
        signal: AbortSignal.timeout(45000),
      });
      if (res.status === 403 || res.status === 429) {
        console.warn("  Open Library is rate-limiting; run `npm run manga -- refresh` later for the rest.");
        missing.push(...series.volumes.filter((x) => x.n >= v.n).map((x) => x.n));
        break;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await saveCover(series.slug, v.n, Buffer.from(await res.arrayBuffer()));
    } catch (err) {
      missing.push(v.n);
      if (err.message !== "HTTP 404") console.warn(`  vol. ${v.n} cover: ${err.message}`);
    }
  }
  return missing;
}
