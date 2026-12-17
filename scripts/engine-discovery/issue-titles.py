"""Diagnostic for semantic reordering against a lexical first page. Local public fixture only."""
import argparse
import gzip
import hashlib
import itertools
import json
from pathlib import Path
import time

from embed import MODEL, TOKENIZER, Tokenizer, checked, encode, np, ort


parser = argparse.ArgumentParser()
parser.add_argument('model', type=Path)
parser.add_argument('corpus', type=Path)
parser.add_argument('output', type=Path)
parser.add_argument('--all', action='store_true')
args = parser.parse_args()
protocol = json.loads(Path(__file__).with_name('queries.json').read_text())
results = json.loads((args.corpus / 'results.json').read_text())
required = {hit['id'] for groups in results.values() for hit in groups['issues']}

# Retain every first-page lexical candidate and a stable sample of background
# distractors. Sample before embedding so the diagnostic is cheap to repeat.
pool = {}
with gzip.open(args.corpus / 'export.ndjson.gz', 'rt') as stream:
    for line in stream:
        resource = json.loads(line)
        if resource['resourceType'] == 'Task':
            pool[resource['id']] = resource['description']
if not required <= pool.keys():
    raise ValueError('Lexical results refer to issues missing from this snapshot')
keys = sorted(pool, key=lambda k: hashlib.sha256(k.encode()).digest())
selected = keys if args.all else [k for i, k in enumerate(keys) if i < 2000 or k in required]

options = ort.SessionOptions()
options.intra_op_num_threads = options.inter_op_num_threads = 1
session = ort.InferenceSession(checked(args.model, 'model.onnx', MODEL), options,
                               providers=['CPUExecutionProvider'])
tok = Tokenizer.from_file(checked(args.model, 'tok.json', TOKENIZER))
tok.no_padding()
tok.no_truncation()


def row(key, text):
    return key, 0, '', tok.encode(text, add_special_tokens=False).ids[:126]


start = time.perf_counter()
titles = sorted([row(k, pool[k]) for k in selected], key=lambda r: len(r[-1]))
vectors = np.concatenate([encode(session, batch) for batch in itertools.batched(titles, 32)])
print(len(titles), 'title vectors in', round(time.perf_counter()-start, 2), 's')
out = {}
for q in protocol['queries']:
    query = encode(session, [row(q['id'], q['query'])])[0]
    indexes = np.argsort(-(vectors @ query), kind='stable')[:10]
    out[q['id']] = [titles[i][0] for i in indexes]
with args.output.open('x') as f:
    json.dump(out, f)
