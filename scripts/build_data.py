#!/usr/bin/env python3
"""Build ranked movie + series datasets from the official IMDb non-commercial datasets.

Step 1 of the pipeline (offline, stdlib only):
  python3 scripts/build_data.py --raw /path/to/imdb-tsv-gz-dir

Reads  title.ratings, title.basics, title.crew, title.principals, name.basics (.tsv.gz)
Writes .cache/base_movies.json, .cache/base_series.json

Ranking uses IMDb's published Top-250 weighted-rating formula:
  WR = v/(v+m) * R + m/(v+m) * C
  R = title rating, v = votes, m = minimum votes, C = mean rating of eligible titles
"""
import argparse, csv, gzip, json, os, sys

csv.field_size_limit(sys.maxsize)
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.path.join(ROOT, ".cache")

LISTS = {
    "movies": {"types": {"movie"}, "min_votes": 25000, "top": 1000},
    "series": {"types": {"tvSeries", "tvMiniSeries"}, "min_votes": 15000, "top": 500},
}
CAST_LIMIT = 10


def tsv(raw, name):
    path = os.path.join(raw, f"{name}.tsv.gz")
    with gzip.open(path, "rt", encoding="utf-8", newline="") as f:
        reader = csv.reader(f, delimiter="\t", quoting=csv.QUOTE_NONE)
        next(reader)
        yield from reader


def nn(v):
    return None if v == "\\N" else v


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw", required=True)
    ap.add_argument("--movies", type=int, default=LISTS["movies"]["top"])
    ap.add_argument("--series", type=int, default=LISTS["series"]["top"])
    a = ap.parse_args()
    LISTS["movies"]["top"], LISTS["series"]["top"] = a.movies, a.series
    os.makedirs(CACHE, exist_ok=True)

    print("ratings…", flush=True)
    ratings = {}
    lowest = min(c["min_votes"] for c in LISTS.values())
    for t, r, v in tsv(a.raw, "title.ratings"):
        v = int(v)
        if v >= lowest:
            ratings[t] = (float(r), v)

    print("basics…", flush=True)
    titles = {k: {} for k in LISTS}
    for row in tsv(a.raw, "title.basics"):
        t, ttype, primary, original, adult, start, end, runtime, genres = row
        if t not in ratings or adult == "1":
            continue
        for key, cfg in LISTS.items():
            if ttype in cfg["types"] and ratings[t][1] >= cfg["min_votes"]:
                titles[key][t] = {
                    "id": t,
                    "type": ttype,
                    "title": primary,
                    "originalTitle": original if original != primary else None,
                    "year": int(start) if nn(start) else None,
                    "endYear": int(end) if nn(end) else None,
                    "runtime": int(runtime) if nn(runtime) and runtime.isdigit() else None,
                    "genres": nn(genres).split(",") if nn(genres) else [],
                    "rating": ratings[t][0],
                    "votes": ratings[t][1],
                }

    keep = {}
    for key, cfg in LISTS.items():
        pool = list(titles[key].values())
        m = cfg["min_votes"]
        C = sum(x["rating"] for x in pool) / len(pool)
        for x in pool:
            v, R = x["votes"], x["rating"]
            x["score"] = round(v / (v + m) * R + m / (v + m) * C, 4)
        pool.sort(key=lambda x: (-x["score"], -x["votes"]))
        pool = pool[: cfg["top"]]
        for i, x in enumerate(pool, 1):
            x["rank"] = i
        titles[key] = pool
        print(f"  {key}: {len(pool)} of eligible (m={m}, C={C:.3f})", flush=True)
        for x in pool:
            keep[x["id"]] = x

    print("crew…", flush=True)
    for t, directors, writers in tsv(a.raw, "title.crew"):
        if t in keep:
            keep[t]["_directors"] = nn(directors).split(",") if nn(directors) else []
            keep[t]["_writers"] = nn(writers).split(",") if nn(writers) else []

    print("principals… (large file)", flush=True)
    for t, ordering, n, cat, job, chars in tsv(a.raw, "title.principals"):
        x = keep.get(t)
        if x is None:
            continue
        x.setdefault("_p", []).append((int(ordering), n, cat, nn(job), nn(chars)))

    needed = set()
    for x in keep.values():
        needed.update(x.get("_directors", []))
        needed.update(x.get("_writers", []))
        needed.update(p[1] for p in x.get("_p", []))

    print(f"names… ({len(needed)} people)", flush=True)
    names = {}
    for n, name, birth, death, prof, known in tsv(a.raw, "name.basics"):
        if n in needed:
            names[n] = name

    def person(nid, extra=None):
        d = {"id": nid, "name": names.get(nid, nid)}
        if extra:
            d.update(extra)
        return d

    for x in keep.values():
        ps = sorted(x.pop("_p", []))
        cast, music, lyrics, singers, producers, dop, editors = [], [], [], [], [], [], []
        writer_jobs = {}
        for _, n, cat, job, chars in ps:
            jl = (job or "").lower()
            if cat in ("actor", "actress"):
                role = None
                if chars:
                    try:
                        role = ", ".join(json.loads(chars))
                    except ValueError:
                        role = chars
                if len(cast) < CAST_LIMIT:
                    cast.append(person(n, {"role": role} if role else None))
            elif cat == "composer":
                music.append(person(n))
            elif cat == "writer":
                writer_jobs[n] = job
                if "lyric" in jl:
                    lyrics.append(person(n))
            elif cat == "producer":
                producers.append(person(n, {"job": job} if job else None))
            elif cat == "cinematographer":
                dop.append(person(n))
            elif cat == "editor":
                editors.append(person(n))
            if "singer" in jl or "playback" in jl or "vocal" in jl:
                singers.append(person(n))
        lyricist_ids = {p["id"] for p in lyrics}
        writers = []
        for w in x.pop("_writers", []):
            if w in lyricist_ids:
                continue
            job = writer_jobs.get(w)
            writers.append(person(w, {"job": job} if job else None))
        x["directors"] = [person(d) for d in x.pop("_directors", [])][:8]
        x["creators"] = [w for w in writers if "creat" in (w.get("job") or "").lower()]
        x["writers"] = writers[:8]
        x["cast"] = cast
        x["music"] = music
        x["lyrics"] = lyrics
        x["singers"] = singers
        x["producers"] = producers[:5]
        x["cinematography"] = dop
        x["editing"] = editors

    for key in LISTS:
        out = os.path.join(CACHE, f"base_{key}.json")
        with open(out, "w") as f:
            json.dump(titles[key], f, ensure_ascii=False)
        print("wrote", out, flush=True)


if __name__ == "__main__":
    main()
