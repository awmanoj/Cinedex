#!/usr/bin/env python3
"""Step 2: enrich ranked titles with posters, trailers, plot, language and country.

  python3 scripts/enrich.py

Sources (all cached under .cache/ so re-runs are cheap):
  - IMDb suggestion endpoint   -> poster image, trailer video ids + thumbnails
  - Wikidata API               -> YouTube trailer id, original language, country, Wikipedia article
  - Wikipedia                  -> short plot, soundtrack singers + lyricists (track listings)
Writes data/movies.json and data/series.json for the web app.
"""
import json, os, re, ssl, sys, time, urllib.error, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.path.join(ROOT, ".cache")
OUT = os.path.join(ROOT, "data")
UA = "top-screens-showcase/1.0 (personal, non-commercial)"


def _ssl_context():
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        if os.path.exists("/etc/ssl/cert.pem"):  # macOS python.org builds ship without a CA store
            return ssl.create_default_context(cafile="/etc/ssl/cert.pem")
        return ssl.create_default_context()


SSL = _ssl_context()


class NotFound(Exception):
    pass


def fetch(url, accept="application/json", tries=6):
    """Return response text, None for 404, raise after repeated failures."""
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": accept})
            with urllib.request.urlopen(req, timeout=60, context=SSL) as r:
                return r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            last = e
            if e.code == 429:  # honour rate limits (Wikidata can drop to 1 req/min)
                wait = int(e.headers.get("Retry-After") or 0) or (65 if "wikidata" in url else 10)
                print(f"  rate-limited, waiting {wait}s", flush=True)
                time.sleep(min(wait, 120))
                continue
        except Exception as e:
            last = e
        time.sleep(2 * (i + 1))
    raise RuntimeError(f"{url[:120]}: {last}")


def get(url, accept="application/json"):
    text = fetch(url, accept)
    return json.loads(text) if text else None


def load_cache(name):
    p = os.path.join(CACHE, name)
    return json.load(open(p)) if os.path.exists(p) else {}


def save_cache(name, d):
    with open(os.path.join(CACHE, name), "w") as f:
        json.dump(d, f, ensure_ascii=False)


def resize(url, width):
    """IMDb/Amazon image URLs accept a size suffix before the extension."""
    if not url:
        return None
    return re.sub(r"\._V1_.*\.jpg$", f"._V1_QL75_UX{width}_.jpg", url)


def cached_parallel(cache_name, keys, fn, workers=4, label=None):
    """Run fn(key) for uncached keys in parallel. Failed keys stay uncached so a re-run retries them."""
    cache = load_cache(cache_name)
    todo = [k for k in dict.fromkeys(keys) if k and k not in cache]
    print(f"{label or cache_name}: {len(todo)} to fetch", flush=True)
    failed = 0

    def safe(k):
        try:
            return k, fn(k), None
        except Exception as e:
            return k, None, e

    with ThreadPoolExecutor(workers) as ex:
        for n, (k, v, err) in enumerate(ex.map(safe, todo), 1):
            if err is None:
                cache[k] = v
            else:
                failed += 1
                if failed <= 3:
                    print(f"  ! {k}: {err}", flush=True)
            if n % 250 == 0:
                print(f"  {n}/{len(todo)}", flush=True)
                save_cache(cache_name, cache)
    save_cache(cache_name, cache)
    if failed:
        print(f"  {failed} failed; re-run to retry them", flush=True)
    return cache


# ---------- IMDb suggestion: poster + videos ----------
def imdb_one(t):
    d = get(f"https://v3.sg.media-imdb.com/suggestion/x/{t}.json?includeVideos=1")
    hit = next((x for x in (d or {}).get("d", []) if x.get("id") == t), None)
    if not hit:
        return {}
    vids = [
        {"id": v["id"], "title": v.get("l"), "duration": v.get("s"),
         "thumb": resize((v.get("i") or {}).get("imageUrl"), 640)}
        for v in hit.get("v", [])
    ]
    return {"poster": (hit.get("i") or {}).get("imageUrl"), "videos": vids, "videoCount": hit.get("vt", 0)}


# ---------- Wikidata (MediaWiki API; avoids the rate-limited SPARQL service) ----------
WD_API = "https://www.wikidata.org/w/api.php?format=json&"


def wd_qid(imdb_id):
    d = get(WD_API + "action=query&list=search&srlimit=1&srsearch=haswbstatement:P345=" + imdb_id)
    hits = (d or {}).get("query", {}).get("search", [])
    return hits[0]["title"] if hits else None


def wd_entities(ids, props, extra=""):
    out = {}
    ids = list(ids)
    for s in range(0, len(ids), 50):
        d = get(WD_API + f"action=wbgetentities&props={props}&ids=" + "|".join(ids[s:s + 50]) + extra)
        out.update((d or {}).get("entities", {}))
    return out


def fetch_wikidata(ids):
    cache = load_cache("wikidata.json")
    todo = [i for i in ids if i not in cache]
    print(f"wikidata: {len(todo)} to fetch", flush=True)
    if not todo:
        return cache
    qids = cached_parallel("wikidata_qid.json", todo, wd_qid, workers=4, label="wikidata ids")
    found = {t: qids[t] for t in todo if qids.get(t)}
    ents = wd_entities(set(found.values()), "claims|sitelinks", "&sitefilter=enwiki")

    def vals(e, prop):
        for c in e.get("claims", {}).get(prop, []):
            v = c.get("mainsnak", {}).get("datavalue", {}).get("value")
            if v is not None:
                yield c, v

    label_ids = {v["id"] for e in ents.values() for prop in ("P364", "P495") for _, v in vals(e, prop)}
    labels = {k: v.get("labels", {}).get("en", {}).get("value")
              for k, v in wd_entities(label_ids, "labels", "&languages=en").items()}
    for t in todo:
        if t not in qids:          # lookup failed this run; retry next time
            continue
        e = ents.get(found.get(t), {})
        yt = []
        for c, v in vals(e, "P1651"):
            roles = [q["datavalue"]["value"]["id"] for q in c.get("qualifiers", {}).get("P3831", []) if "datavalue" in q]
            yt.append([v, "Q622550" in roles])
        cache[t] = {
            "yt": yt,
            "lang": [labels[v["id"]] for _, v in vals(e, "P364") if labels.get(v["id"])],
            "country": [labels[v["id"]] for _, v in vals(e, "P495") if labels.get(v["id"])],
            "wiki": (e.get("sitelinks", {}).get("enwiki", {}).get("title") or "").replace(" ", "_") or None,
        }
    save_cache("wikidata.json", cache)
    return cache


# ---------- Wikipedia: summary + soundtrack track listings ----------
def wiki_summary(t):
    d = get("https://en.wikipedia.org/api/rest_v1/page/summary/" + urllib.parse.quote(t, safe=""))
    return (d or {}).get("extract")


LINK = re.compile(r"\[\[(?:[^|\]]*\|)?([^\]]*)\]\]")
BAD_NAME = re.compile(r"\d|=|\{|\}|\[|\]|instrumental|traditional|various|chorus|uncredited|lyrics|music", re.I)


def clean_names(v):
    v = re.sub(r"<ref[^>]*/>|<ref[^>]*>.*?</ref>|<!--.*?-->", "", v, flags=re.S)
    v = re.sub(r"\{\{(?:nowrap|nobr|small)\|([^}]*)\}\}", r"\1", v, flags=re.I)
    v = re.sub(r"\{\{[^}]*\}\}", "", v)
    v = LINK.sub(r"\1", v)
    v = re.sub(r"<br\s*/?>|'{2,3}", ",", v)
    out = []
    for n in re.split(r",|&| and |;|\n|/| feat\.? | featuring ", v):
        n = re.sub(r"\(.*?\)", "", n).strip(" .*-–\"'")
        if 2 < len(n) < 40 and not BAD_NAME.search(n):
            out.append(n)
    return out


def parse_tracks(text):
    """Pull singers (extra column) and lyricists out of {{Track listing}} templates."""
    singers, lyricists = {}, {}
    for m in re.finditer(r"\{\{\s*track ?listing(.*?)\n\s*\}\}", text, flags=re.S | re.I):
        params = {}
        for line in re.split(r"\n\s*\|", m.group(1)):
            kv = line.split("=", 1)
            if len(kv) == 2:
                params[kv[0].strip().lower()] = kv[1].strip()
        extra_is_singer = re.search(r"sing|vocal|perform|artist", params.get("extra_column", ""), re.I)
        for n in clean_names(params.get("all_lyrics", "")):
            lyricists[n] = lyricists.get(n, 0) + 5
        for k, v in params.items():
            if re.fullmatch(r"lyrics\d+", k):
                for n in clean_names(v):
                    lyricists[n] = lyricists.get(n, 0) + 1
            elif extra_is_singer and re.fullmatch(r"extra\d+", k):
                for n in clean_names(v):
                    singers[n] = singers.get(n, 0) + 1
    top = lambda d: [n for n, _ in sorted(d.items(), key=lambda kv: -kv[1])][:12]
    return {"singers": top(singers), "lyricists": top(lyricists)}


def wiki_raw(t):
    return fetch("https://en.wikipedia.org/w/index.php?action=raw&title=" + urllib.parse.quote(t, safe=""),
                 accept="text/plain") or ""


SOUNDTRACK_LINK = re.compile(r"(?:\{\{\s*(?:main|further|see also)\s*\||\[\[)([^\]|}]*?(?:soundtrack|songs|music)\)?)", re.I)


NAMES = r"((?:\[\[[^\]]+\]\](?:\s*,\s*|\s+and\s+|\s*&\s*)?)+)"
LYRIC_PROSE = [
    re.compile(r"lyrics\s+(?:were\s+|are\s+|was\s+)?(?:written|penned|composed|provided)\s+by\s+" + NAMES, re.I),
    re.compile(r"lyrics\s+(?:by|of)\s+" + NAMES, re.I),
    re.compile(r"lyricists?\s+(?:is\s+|are\s+|was\s+|were\s+)?" + NAMES, re.I),
    re.compile(NAMES + r"\s+(?:wrote|penned|writing)\s+(?:the\s+)?(?:song\s+)?lyrics", re.I),
]


def prose_lyricists(text):
    out = []
    for rx in LYRIC_PROSE:
        for m in rx.finditer(text):
            out += [n for n in clean_names(m.group(1)) if n not in out]
    return out[:6]


def wiki_tracks(t):
    """Track listings in the film article, plus its linked '(soundtrack)' article if there is one."""
    text = wiki_raw(t)
    res = parse_tracks(text)
    res["lyricists"] += [n for n in prose_lyricists(text) if n not in res["lyricists"]]
    for m in SOUNDTRACK_LINK.finditer(text):
        target = m.group(1).strip()
        if "(" in target and "soundtrack" in target.lower() and target.replace(" ", "_") != t:
            sub_text = wiki_raw(target.replace(" ", "_"))
            sub = parse_tracks(sub_text)
            sub["lyricists"] += [n for n in prose_lyricists(sub_text) if n not in sub["lyricists"]]
            for k in ("singers", "lyricists"):
                res[k] += [n for n in sub[k] if n not in res[k]]
            break
    return res


def pick_trailer(videos):
    for v in videos:
        if re.search(r"trailer", v.get("title") or "", re.I):
            return v
    return videos[0] if videos else None


def main():
    os.makedirs(OUT, exist_ok=True)
    lists = {k: json.load(open(os.path.join(CACHE, f"base_{k}.json"))) for k in ("movies", "series")}
    ids = [x["id"] for lst in lists.values() for x in lst]
    imdb = cached_parallel("imdb_suggest.json", ids, imdb_one, workers=8, label="imdb posters+trailers")
    wd = fetch_wikidata(ids)
    wiki_titles = [(wd.get(i) or {}).get("wiki") for i in ids]
    wiki = cached_parallel("wikipedia.json", wiki_titles, wiki_summary, label="wikipedia summaries")
    tracks = cached_parallel("wiki_tracks.json", wiki_titles, wiki_tracks, label="wikipedia soundtracks")

    for key, lst in lists.items():
        for x in lst:
            im, w = imdb.get(x["id"]) or {}, wd.get(x["id"]) or {}
            x["poster"] = resize(im.get("poster"), 400)
            x["posterLarge"] = resize(im.get("poster"), 800)
            vids = im.get("videos", [])
            x["trailer"] = pick_trailer(vids)
            x["videos"] = vids
            yts = sorted(w.get("yt", []), key=lambda y: not y[1])
            x["youtube"] = yts[0][0] if yts else None
            x["languages"] = w.get("lang", [])
            x["countries"] = w.get("country", [])
            x["wiki"] = w.get("wiki")
            x["plot"] = wiki.get(x["wiki"]) if x["wiki"] else None

            # merge Wikipedia soundtrack credits; reuse IMDb ids when the name matches a known credit
            st = tracks.get(x["wiki"]) or {}
            known = {p["name"].lower(): p["id"] for role in ("cast", "music", "lyrics", "writers", "directors")
                     for p in x[role]}
            for role, src in (("lyrics", "lyricists"), ("singers", "singers")):
                have = {p["name"].lower() for p in x[role]}
                x[role] += [{"id": known.get(n.lower(), "wp:" + n.lower().replace(" ", "_")), "name": n}
                            for n in st.get(src, []) if n.lower() not in have]

        stats = {f: sum(1 for x in lst if x[f]) for f in
                 ("poster", "trailer", "youtube", "plot", "languages", "music", "lyrics", "singers")}
        print(key, len(lst), stats, flush=True)
        with open(os.path.join(OUT, f"{key}.json"), "w") as f:
            json.dump({"generated": time.strftime("%Y-%m-%d"), "items": lst}, f,
                      ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    main()
