# Passage retrieval experiment

The unit returned is a wiki page. The evidence for its rank is a passage. Each retriever selects a page's strongest passage first, then ranks distinct pages. The experiment compares an exact pgvector cosine scan, PostgreSQL English full-text rank with length normalization and OR terms, and reciprocal rank fusion with constant 20. A vector-only candidate can move into the first ten. This experiment runs separately from the interactive search service.

Start with the [approved discovery projection](README.md). Work in a private scratch directory. Use Python 3.12+ with NumPy, tokenizers and onnxruntime. Place the sentence-transformers/all-MiniLM-L6-v2 artifacts `onnx/model_quint8_avx2.onnx` and `tokenizer.json` under the model directory as `model.onnx` and `tok.json`. The encoder checks both SHA-256 digests. No input text leaves the machine.

```sh
python scripts/engine-discovery/embed.py "$model" "$corpus/export.ndjson.gz" "$encoded" --threads 4
bash scripts/engine-check.sh --passages "$corpus" "$encoded" "$encoded"
bun scripts/engine-discovery/review-passages.ts "$encoded"
# An independent reader scores review.json and supplies {id: 0 | 1 | 2} for every ID.
bun scripts/engine-discovery/review-passages.ts "$encoded" "$encoded/grades.json"
```

The default run takes minutes titles and bodies from the bounded fixture. To measure every published page, generate a separate input with `bun scripts/engine-discovery/export.ts "$exports" "$full/export.ndjson.gz" --full-pages`, then use that directory and add `--all-pages` to the encoder. Never reuse vectors from a different projection. Keep input, passages, reviews and scores outside the repo.

The database applies the engine reader's visibility policy to current versions before ranking. A space selection further narrows the visible pages. Boundary checks cover zero, one and two spaces, a hidden exact match, a privileged reader and a superseded version. Timing starts at lookup with a precomputed query vector. It covers SQL and result assembly, with one warmup and three measured passes. It excludes browser rendering, network access to a remote host and query encoding.

The reviewer sees each unique excerpt for a question once in shuffled order, with key, rank and method hidden. Score 2 for substantive information answering the need, 1 for a concrete lead and 0 for topical overlap alone. The review is a small diagnostic of evidence quality. It cannot establish the quality of title navigation, issues or the whole UI.

## Comparing stronger lexical ranking with approximate retrieval

Use separate output directories for every run. The first variant requires all terms retained by PostgreSQL's English dictionary and scores by cover density without length normalization. It can return fewer than ten rows. Short passages no longer earn a bonus just for being short. The second adds one pgvector HNSW graph. The third uses separate graphs for titles and body passages. The query text, authorized page set, cosine distance and reciprocal rank fusion stay the same.

```sh
for mode in all-terms hnsw split; do
  bash scripts/engine-check.sh --passages "$corpus" "$encoded" "$out/$mode" "--$mode"
done
for mode in hnsw split; do
  bun scripts/engine-discovery/recall.ts "$out/all-terms" "$out/$mode"
done
```

The approximate runs set strict iterative scanning, probe with `hnsw.ef_search` of 128 then 512 and write the latter run into `wide/`. The shared graph retrieves up to 120 visible passages. The split graphs retrieve up to 120 body passages and 30 titles before grouping by page. Every method selects up to 30 unique pages and uses the best passage on each selected page. First-page recall requires an exact match on the page and the supporting passage. Rebuilds can produce different graphs, and a selective permission or space filter can leave fewer than ten candidates. Treat these as ranking experiments for discovery only.

Run the review command above against each variant as appropriate. Reuse grades only for identical, query-specific excerpt IDs. The exact comparison in `recall.ts` requires unchanged lexical rankings for the same input. Index scan counters verify that PostgreSQL actually used the graphs. The database needs enough RAM for the ephemeral fixture, including a 256 MiB maintenance budget during single-worker index construction.

## Title and issue diagnostics

```sh
bash scripts/engine-check.sh --discovery "$corpus"
bun scripts/engine-discovery/title-window.ts "$corpus"
OPENBLAS_NUM_THREADS=1 python scripts/engine-discovery/issue-titles.py "$model" "$corpus" "$out/ids.json" --all
bun scripts/engine-discovery/issue-ranks.ts "$corpus" "$out/ids.json" > "$out/issues.ndjson"
```

The first command populates the first-page lexical results. The second uses the dated titles of the source projection to build difficult annual navigation tasks. It reports whether the originating index appears on the first page after truncating candidates to each window. This diagnostic is deliberately enriched and separate from the task review.

The Python diagnostic compares exact cosine ranking of issue summaries to the actual first ten issue results for each input. Omit `--all` for a smoke test on a stable sample of 2,000 issues plus all issue results in the lexical first pages. The Bun script combines ten from each system using the same fusion rule, preserving explicit key lookup. The output contains ordered IDs for local review. Do not publish either corpus or issue outputs. This matrix scan measures relevance on the public fixture only and supplies no evidence about query latency under authorization.
