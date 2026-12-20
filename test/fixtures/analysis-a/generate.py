"""Generate the S4 golden fixtures in test/fixtures/analysis-a/ (ARCHITECTURE.md §12 S4).

Run with the scratch venv that has numpy, scipy and onnxruntime, in isolated mode:

  $S/analysis/venv/bin/python -I -B test/fixtures/analysis-a/generate.py \
      --scout-scripts $S/analysis/scripts \
      --omir-src $S/analysis/dl/omir/src \
      --beatthis $S/models/openmirlab/beat-this-onnx@1677583e5382330c61ea206c5b84a1460f5cbe0a/beat_this_small0.onnx \
      --songs $S/testsongs --out test/fixtures/analysis-a

What it writes:
  frontend-x.f32, frontend-S.f32   seeded 1.5 s test signal at 22,050 Hz and its Beat This! log-mel
                                   (the scout's numpy transcription of LogMelSpect, frontend.py) [ANA §2.2]
  dbn-logits-<case>.f32            interleaved [beatLogit, downbeatLogit] × T float32 (little endian)
  dbn-golden.json                  per case: the openmirlab beat-this-infer bar_tracking result
                                   (BarTracker, beats_per_bar [3, 4], min_bpm 55, max_bpm 215, fps 50,
                                   transition_lambda 100, fed exactly like Beat This! postp_dbn), the
                                   Viterbi log-probability of each meter, and the Beat This! 'minimal'
                                   postprocessor result on the same logits.
The real-song logits come from the registry Beat This! small0 ONNX (onnxruntime CPU) on the F5 test
songs, through the same front end and split_piece / keep_first chunking (chunk 1500, border 6).
"""
import argparse
import json
import math
import sys

import numpy as np

ap = argparse.ArgumentParser()
ap.add_argument('--scout-scripts', required=True)
ap.add_argument('--omir-src', required=True)
ap.add_argument('--beatthis', required=True)
ap.add_argument('--songs', required=True)
ap.add_argument('--out', required=True)
args = ap.parse_args()

sys.path.insert(0, args.scout_scripts)
sys.path.insert(0, args.omir_src)
from frontend import melfb, beat_this_logmel  # noqa: E402
from beat_this_infer.bar_tracking.tracker import BarTracker, threshold_activations  # noqa: E402

SR = 22050
FPS = 50
FB = melfb(513, 30, 11000, 128, SR, 'slaney')
out = args.out


def write_f32(name, arr):
    a = np.ascontiguousarray(arr, dtype='<f4')
    a.tofile(f'{out}/{name}')
    return a


# ---------------------------------------------------------------- 1. front-end fixture
rng = np.random.default_rng(20261206)
n = int(1.5 * SR)
t = np.arange(n) / SR
x = np.zeros(n)
x[: SR // 2] += 0.5 * np.sin(2 * np.pi * 1000 * t[: SR // 2])                     # 1 kHz tone
f_inst = 100 * (80 ** (t / t[-1]))                                                   # 100 Hz → 8 kHz chirp
x += 0.2 * np.sin(2 * np.pi * np.cumsum(f_inst) / SR)
for c in np.arange(0.1, 1.5, 0.25):                                                  # decaying noise clicks
    i = int(c * SR)
    m = min(800, n - i)
    x[i:i + m] += rng.standard_normal(m) * np.exp(-np.arange(m) / 120) * 0.6
x += 0.02 * rng.standard_normal(n)
x = x.astype(np.float32)
S = beat_this_logmel(x, FB)
write_f32('frontend-x.f32', x)
write_f32('frontend-S.f32', S)
print('frontend', x.shape, S.shape, float(S.min()), float(S.max()))


# ---------------------------------------------------------------- 2. logits
def decimate2(x44):
    from scipy import signal
    h = signal.firwin(255, 0.48, window=('kaiser', 12))
    y = np.convolve(x44.astype(np.float64), h)[127::2][: (len(x44) + 1) // 2]
    return y.astype(np.float32)


def read_mix(path):
    from scipy.io import wavfile
    sr, v = wavfile.read(path)
    assert sr == 44100 and v.dtype == np.int16, (sr, v.dtype)
    v = v.astype(np.float64)
    f = np.where(v >= 0, v / 32767.0, v / 32768.0).astype(np.float32)   # Chrome's decodeAudioData scaling
    return ((f[:, 0] + f[:, 1]) * np.float32(0.5)).astype(np.float32)


def beat_this_logits(S, session):
    T = S.shape[0]
    chunk, border = 1500, 6
    starts = list(range(-border, T - border, chunk - 2 * border))
    if T > chunk - 2 * border:
        starts[-1] = T - (chunk - border)
    beat = np.full(T, -1000.0, np.float32)
    down = np.full(T, -1000.0, np.float32)
    outs = []
    for s in starts:
        c = S[max(s, 0):min(s + chunk, T)]
        c = np.pad(c, ((max(0, -s), max(0, min(border, s + chunk - T))), (0, 0)))
        b, d = session.run(None, {'spect': c[None].astype(np.float32)})
        outs.append((s, b[0][border:-border], d[0][border:-border]))
    for s, b, d in reversed(outs):
        beat[s + border:s + border + len(b)] = b
        down[s + border:s + border + len(d)] = d
    return beat, down, starts


def synth_logits(T, beat_times, down_times, rng, noise=0.8, spurious=0, missing=()):
    """Logit curves with a Gaussian bump (σ = 1 frame) at each beat, on a −8 baseline."""
    fr = np.arange(T)
    beat = np.full(T, -8.0) + noise * rng.standard_normal(T)
    down = np.full(T, -9.0) + noise * rng.standard_normal(T)
    for k, bt in enumerate(beat_times):
        if k in missing:
            continue
        beat += 13.0 * np.exp(-0.5 * ((fr - bt * FPS) / 1.0) ** 2)
    for dt in down_times:
        down += 13.0 * np.exp(-0.5 * ((fr - dt * FPS) / 1.0) ** 2)
    for _ in range(spurious):
        c = rng.uniform(0, T)
        beat += 7.0 * np.exp(-0.5 * ((fr - c) / 1.0) ** 2)
    return beat.astype(np.float32), down.astype(np.float32)


cases = []
import onnxruntime as ort  # noqa: E402
sess = ort.InferenceSession(args.beatthis, providers=['CPUExecutionProvider'])
for song in ('basic', 'drift', 'waltz'):
    mix = read_mix(f'{args.songs}/{song}/mix.wav')
    x22 = decimate2(mix)
    S = beat_this_logmel(x22, FB)
    beat, down, starts = beat_this_logits(S, sess)
    cases.append({'name': song, 'kind': 'beat-this', 'beat': beat, 'down': down, 'starts': starts})
    print(song, 'T', S.shape[0], 'chunks', starts)

rng = np.random.default_rng(7)
# 100 BPM 4/4, 70 s, with a pickup of one beat, spurious peaks and two missing beats.
bts = np.arange(0.6 + 0.6 * 1, 68, 0.6)
pick = 0.6
beats = np.r_[pick, bts]
downs = beats[1::4]
T = int(70 * FPS)
b, d = synth_logits(T, beats, downs, rng, spurious=12, missing=(17, 40))
cases.append({'name': 'synth-100-4', 'kind': 'synthetic', 'beat': b, 'down': d})
# 3/4 accelerating 132 → 156 BPM over 60 s.
tt, cur = [], 0.8
while cur < 60:
    tt.append(cur)
    bpm = 132 + 24 * cur / 60
    cur += 60 / bpm
tt = np.array(tt)
b, d = synth_logits(int(62 * FPS), tt, tt[::3], rng, noise=1.0, spurious=6)
cases.append({'name': 'synth-accel-3', 'kind': 'synthetic', 'beat': b, 'down': d})


# ---------------------------------------------------------------- 3. golden decoders
def postp_dbn_input(beat, down):
    eps = 1e-5
    bp = 1.0 / (1.0 + np.exp(-beat.astype(np.float64)))
    dp = 1.0 / (1.0 + np.exp(-down.astype(np.float64)))
    bp = bp * (1 - eps) + eps / 2
    dp = dp * (1 - eps) + eps / 2
    return np.vstack((np.maximum(bp - dp, eps / 2), dp)).T


def deduplicate_peaks(peaks, width=1):
    result = []
    peaks = map(int, peaks)
    try:
        p = next(peaks)
    except StopIteration:
        return np.array(result)
    c = 1
    for p2 in peaks:
        if p2 - p <= width:
            c += 1
            p += (p2 - p) / c
        else:
            result.append(p)
            p = p2
            c = 1
    result.append(p)
    return np.array(result)


def postp_minimal(beat, down):
    def peaks(l):
        l = l.astype(np.float32)
        p = np.pad(l, 3, constant_values=-np.inf)
        mx = np.lib.stride_tricks.sliding_window_view(p, 7).max(1)
        keep = np.where(l != mx, np.float32(-1000), l)
        return np.nonzero(keep > 0)[0]
    bt = deduplicate_peaks(peaks(beat)) / FPS
    dt = deduplicate_peaks(peaks(down)) / FPS
    dt = np.asarray(dt, dtype=np.float64)
    if len(bt) > 0:
        for i, d_time in enumerate(dt):
            dt[i] = bt[np.argmin(np.abs(bt - d_time))]
    return np.asarray(bt, dtype=np.float64), np.unique(dt)


tracker = BarTracker(beats_per_bar=[3, 4], min_bpm=55.0, max_bpm=215.0, fps=FPS, transition_lambda=100)
golden = {
    'about': 'Golden DBN and minimal-peak results for js/analysis/dbn.js and beatthis.js. Generated by '
             'generate.py with openmirlab beat-this-infer bar_tracking @ d8bc726b8778a4d0d7082085495db0e015a54311 '
             '(BarTracker beats_per_bar [3, 4], min_bpm 55, max_bpm 215, fps 50, transition_lambda 100, fed like '
             'Beat This! postp_dbn) and a numpy port of Beat This! postp_minimal @ b95c8ab0c58c2d9fcfd40508ae8dffbc05ac4f5c.',
    'fps': FPS,
    'cases': [],
}
for c in cases:
    T = len(c['beat'])
    inter = np.empty(2 * T, np.float32)
    inter[0::2] = c['beat']
    inter[1::2] = c['down']
    fname = f"dbn-logits-{c['name']}.f32"
    write_f32(fname, inter)
    act = postp_dbn_input(c['beat'], c['down'])
    res = tracker(act)
    thr, first = threshold_activations(act, tracker.threshold)
    logp = {str(int(bpb)): float(h.viterbi(thr)[1]) for bpb, h in zip(tracker.beats_per_bar, tracker.hmms)}
    meter = int(tracker.beats_per_bar[int(np.argmax([logp['3'], logp['4']]))])
    mb, md = postp_minimal(c['beat'], c['down'])
    golden['cases'].append({
        'name': c['name'], 'kind': c['kind'], 'logits': fname, 'frames': T,
        'first': int(first),
        'meter': meter, 'logProb': logp,
        'beats': [round(float(v), 6) for v in res[:, 0]],
        'beatInBar': [int(v) for v in res[:, 1]],
        'minimal': {'beats': [round(float(v), 6) for v in mb], 'downbeats': [round(float(v), 6) for v in md]},
    })
    print(c['name'], 'T', T, 'meter', meter, 'beats', len(res), 'logp', logp, 'minimal', len(mb), len(md))

with open(f'{out}/dbn-golden.json', 'w') as f:
    json.dump(golden, f, separators=(',', ':'))
    f.write('\n')
