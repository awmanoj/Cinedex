# Cinedex

A ranked showcase of the **top 1000 movies** and **top 500 TV / OTT series**. Each title has a trailer thumbnail that plays in the app, a poster when there's no trailer, a plot, cast, director/creator, writers, music, lyricists, singers, language and country. You can filter by genre, person, year, decade, rating, language, country and trailer availability.

## Run it

```bash
python3 -m http.server 8000
# open http://localhost:8000
```

It must be served over http(s), not opened as a `file://` page. Trailer players (IMDb / YouTube embeds) and `fetch()` don't work from `file://`.

## How the ranking works

Titles are ranked by IMDb's published Top-250 weighted rating:

```
WR = v/(v+m)·R + m/(v+m)·C
```

`R` is the title's rating, `v` its votes, `C` the mean rating of eligible titles and `m` the minimum vote count.

| List   | Title types                  | min votes (m) | size |
|--------|------------------------------|---------------|------|
| Movies | `movie`                      | 25,000        | 1000 |
| Series | `tvSeries`, `tvMiniSeries`   | 15,000        | 500  |

The top of the list matches IMDb's own charts closely, but IMDb's live chart uses an undisclosed algorithm, so positions further down can differ.

## Rebuild / refresh the data

```bash
# 1. download the official IMDb datasets (~1.4 GB) somewhere outside the repo
mkdir -p ~/imdb-raw && cd ~/imdb-raw
for f in title.basics title.ratings title.principals name.basics title.crew; do
  curl -O https://datasets.imdbws.com/$f.tsv.gz; done
cd -

# 2. rank + attach credits (≈1.5 min, offline)
python3 scripts/build_data.py --raw ~/imdb-raw          # --movies 2000 --series 1000 to go bigger

# 3. posters, trailers, plots, languages, singers, lyricists (network, cached in .cache/)
python3 scripts/enrich.py                                # re-run to retry any failures
```

Both scripts use only the Python standard library.

## Data sources

| Field | Source |
|---|---|
| Rank, rating, votes, year, runtime, genres | IMDb non-commercial datasets |
| Directors, writers, cast (+ character), composer, producers, DoP, editor | IMDb datasets (`title.crew`, `title.principals`) |
| Poster, trailer video + thumbnail | IMDb suggestion endpoint (`v3.sg.media-imdb.com`) |
| YouTube trailer id, original language, country, Wikipedia article | Wikidata (queried through the [QLever](https://qlever.dev) SPARQL mirror) |
| Plot summary | Wikipedia page summary |
| Singers, lyricists | Wikipedia soundtrack track listings + prose (strong for Indian films; sparse elsewhere) |

**Known gaps:** `title.principals` only holds the ~10 top-billed people per title, so casts are short. Use the "Full credits" link for the rest. Singers and lyricists exist only where Wikipedia lists them, and for series they're mostly empty. Each detail page links to the IMDb soundtrack page.

For personal, non-commercial use, under the [IMDb dataset terms](https://developer.imdb.com/non-commercial-datasets/).
