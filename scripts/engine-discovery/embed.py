"""Offline CPU benchmark encoder. Run on the approved search projection only."""
import argparse
import gzip
import hashlib
import html
import json
from pathlib import Path
import re
import time

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

MODEL = 'b941bf19f1f1283680f449fa6a7336bb5600bdcd5f84d10ddc5cd72218a0fd21'
TOKENIZER = 'be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037'


def checked(folder, name, digest):
    path = folder / name
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError('Wrong model artifact: ' + name)
    return str(path)


def passages(path, tokenizer, all_pages):
    with gzip.open(path, 'rt') as source:
        for line in source:
            r = json.loads(line)
            if r['resourceType'] != 'Composition':
                continue
            if not all_pages and not re.search(r'\bminutes?\b', r['title'], re.I):
                continue
            body = html.unescape(re.sub('<[^>]+>', ' ', r['text']['div'])).strip()[len(r['title']):].strip()
            yield r['id'], -1, r['title'], tokenizer.encode(r['title'], add_special_tokens=False).ids[:126]
            tokens = tokenizer.encode(body, add_special_tokens=False)
            for i in range(0, len(tokens.ids), 108):
                end = min(i + 126, len(tokens.ids))
                snippet = body[tokens.offsets[i][0]:tokens.offsets[end - 1][1]]
                yield r['id'], i, snippet, tokens.ids[i:end]
                if end == len(tokens.ids):
                    break


def encode(session, batch):
    size = max(len(row[-1]) for row in batch) + 2
    x = np.zeros((len(batch), size), dtype=np.int64)
    for i, (_, _, _, ids) in enumerate(batch):
        x[i, :len(ids)+2] = [101, *ids, 102]
    mask = (x != 0).astype(np.int64)
    features = session.run(None, dict(input_ids=x, attention_mask=mask, token_type_ids=np.zeros_like(x)))[0]
    vectors = (features * mask[:, :, None]).sum(axis=1)
    vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
    if vectors.shape[1] != 384 or not np.isfinite(vectors).all():
        raise ValueError('Invalid embedding')
    return vectors.astype('<f4')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('folder', type=Path)
    parser.add_argument('corpus', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--threads', type=int, default=1)
    parser.add_argument('--all-pages', action='store_true')
    args = parser.parse_args()
    options = ort.SessionOptions()
    options.intra_op_num_threads = args.threads
    options.inter_op_num_threads = 1
    session = ort.InferenceSession(checked(args.folder, 'model.onnx', MODEL), options,
                                   providers=['CPUExecutionProvider'])
    tokenizer = Tokenizer.from_file(checked(args.folder, 'tok.json', TOKENIZER))
    tokenizer.no_padding()
    tokenizer.no_truncation()
    queries = json.loads(Path(__file__).with_name('queries.json').read_text())['queries']
    names = [q['query'] for q in queries] + ['asynchronous processing',
        'removing personal identifiers from health data', 'decisions when too few voting members attend']
    args.output.mkdir(mode=0o700)
    rows = [(q, 0, '', tokenizer.encode(q, add_special_tokens=False).ids[:126]) for q in names]
    # Encode queries individually to match live interactive requests.
    vectors = [encode(session, [r])[0].tolist() for r in rows]
    (args.output / 'queries.json').write_text(json.dumps(dict(zip(names, vectors))))
    start = time.monotonic()
    total = 0
    with (args.output / 'rows.ndjson').open('x') as meta, (args.output / 'vectors.f32').open('xb') as out:
        import itertools
        for batch in itertools.batched(passages(args.corpus, tokenizer, args.all_pages), 32):
            # Sorting within a batch saves padding while retaining deterministic order.
            for group in itertools.batched(sorted(batch, key=lambda r: len(r[-1])), 8):
                out.write(encode(session, group).tobytes())
                for key, pos, snippet, _ in group:
                    meta.write(json.dumps([key, pos, snippet]) + '\n')
                total += len(group)
            if total % 1024 == 0:
                out.flush()
                meta.flush()
                print(total, round(time.monotonic() - start, 2), flush=True)
    print(total, round(time.monotonic() - start, 2))


if __name__ == '__main__':
    main()
