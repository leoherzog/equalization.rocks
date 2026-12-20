"""Expected LinkSeg decoder outputs for test/fixtures/analysis-a/linkseg-decode.json.

An independent plain-Python transcription of LinkSeg-web src/decode.ts @ 694d27356082712dc82a3e06dbf9c7d543c9e399
(itself a port of LinkSeg post_processing.py): midpoints of consecutive beat times; boundary peaks of `bound`
over a ±window (left max over (limitLeft, i), empty -> 0; right max over (i, limitRight), empty -> 10; peak if
above both and above tau); segments [0, peaks..., last mid index]; label of a segment = mode (smallest class on
ties) of the per-beat argmax (first maximum on ties) over rows [left, right).
usage: python3 -I -B test/fixtures/analysis-a/linkseg_decode_ref.py $SESSION_REFDATA/analysis test/fixtures/analysis-a/linkseg-decode.json
"""
import json
import struct
import sys

LABELS = ['silence', 'verse', 'chorus', 'intro', 'outro', 'inst', 'bridge']


def f32(path):
    data = open(path, 'rb').read()
    return list(struct.unpack('<%df' % (len(data) // 4), data))


def get_indices(bt, index, avg_future, avg_past):
    left, right = 0, len(bt) - 1
    i = index
    while i > 0:
        if bt[index] - bt[i] > avg_future:
            left = i - 1
            break
        i -= 1
    i = index
    while i < len(bt):
        if bt[i] - bt[index] > avg_past:
            right = i - 1
            break
        i += 1
    return left, right


def pick_peaks(nc, bt, max_future, max_past, tau):
    peaks = []
    for i in range(1, len(nc) - 1):
        lo, hi = get_indices(bt, i, max_future, max_past)
        left = [nc[j] for j in range(i - 1, lo, -1)]
        right = [nc[j] for j in range(i + 1, hi)]
        ml = max(left) if left else 0.0
        mr = max(right) if right else 10.0
        if ml < nc[i] and nc[i] > mr and nc[i] > tau:
            peaks.append(i)
    return peaks


def argmax_row(label, r, n):
    row = label[r * n:(r + 1) * n]
    best = 0
    for c in range(1, n):
        if row[c] > row[best]:
            best = c
    return best


def mode_smallest(vals):
    counts = {}
    for v in vals:
        counts[v] = counts.get(v, 0) + 1
    top = max(counts.values())
    return min(v for v, c in counts.items() if c == top)


def decode(bound, label, bt, duration, n=7, max_past=8.0, max_future=8.0, tau=0.0):
    mid = [(bt[i] + bt[i + 1]) / 2 for i in range(len(bt) - 1)]
    peaks = pick_peaks(bound, mid, max_future, max_past, tau)
    idx = [0] + peaks + [len(mid) - 1]
    labels = []
    for a, b in zip(idx[:-1], idx[1:]):
        preds = [argmax_row(label, r, n) for r in range(a, b)]
        labels.append(LABELS[mode_smallest(preds)] if preds else LABELS[0])
    times = [0.0] + [mid[i] for i in peaks] + [duration]
    return {'times': times, 'labels': labels, 'peaks': peaks}


def beat_grid(beats):
    """LinkSeg-web windows.ts beat requantisation: floor(t·22050/256), add 0, sort, unique, ≤ 1500, back to s."""
    frames = sorted(set([0] + [int((t * 22050) // 256) for t in beats if t >= 0]))
    while len(frames) > 1500:
        frames = frames[::2]
    return [f * 256 / 22050 for f in frames]


ref, out_path = sys.argv[1], sys.argv[2]
bound = f32(f'{ref}/ls_bound.f32')
label = f32(f'{ref}/ls_label.f32')
assert len(bound) == 299 and len(label) == 300 * 7
bt300 = beat_grid([0.5 * k for k in range(1, 300)])
assert len(bt300) == 300, len(bt300)
cases = []
for win, tau in ((8.0, 0.0), (4.0, 0.0), (8.0, 0.3), (16.0, 0.0)):
    r = decode(bound, label, bt300, 150.5, max_past=win, max_future=win, tau=tau)
    cases.append({'name': f'ls-fixture-win{win:g}-tau{tau:g}', 'bound': 'ls_bound.f32', 'label': 'ls_label.f32',
                  'bt': bt300, 'duration': 150.5, 'peakWindowS': win, 'tau': tau, 'expected': r})

# Hand-made edge cases: label ties (argmax first), mode ties (smallest class), plateaus, empty windows.
bt = [0.0, 0.4, 1.0, 1.4, 2.1, 2.5, 3.0, 3.7, 4.0, 4.6, 5.1, 5.5]
N = len(bt)
small_bound = [0.1, 0.9, 0.2, 0.2, 0.6, 0.6, 0.3, 0.95, 0.1, 0.4, 0.2]
small_label = []
for r in range(N):
    row = [0.0] * 7
    if r < 3:
        row[3] = 1.0; row[1] = 1.0          # tie: verse vs intro -> argmax first -> 1 (verse)
    elif r < 6:
        row[2 if r % 2 else 1] = 2.0        # alternating verse/chorus -> mode tie -> smallest (verse)
    else:
        row[5] = 0.5 + 0.01 * r
    small_label.extend(row)
for win, tau in ((1.0, 0.0), (2.0, 0.5), (0.3, 0.0)):
    r = decode(small_bound, small_label, bt, 6.0, max_past=win, max_future=win, tau=tau)
    cases.append({'name': f'small-win{win:g}-tau{tau:g}', 'boundInline': small_bound, 'labelInline': small_label,
                  'bt': bt, 'duration': 6.0, 'peakWindowS': win, 'tau': tau, 'expected': r})
flat = [0.5] * (N - 1)
r = decode(flat, small_label, bt, 6.0)
cases.append({'name': 'flat-no-peaks', 'boundInline': flat, 'labelInline': small_label, 'bt': bt, 'duration': 6.0,
              'peakWindowS': 8.0, 'tau': 0.0, 'expected': r})

doc = {'about': 'Expected LinkSeg decoder outputs (times, labels, peak indices) from an independent Python '
                'transcription of LinkSeg-web src/decode.ts @ 694d27356082712dc82a3e06dbf9c7d543c9e399 '
                '(linkseg_decode_ref.py); ls_bound.f32/ls_label.f32 are the scout ONNX outputs (onnxruntime CPU, '
                'registry linkseg_7c.onnx) on ls_in.f32.',
       'labelOrder': LABELS, 'cases': cases}
for c in cases:
    print(c['name'], len(c['expected']['labels']), 'segments', c['expected']['labels'][:6], [round(t, 3) for t in c['expected']['times'][:6]])
with open(out_path, 'w') as f:
    json.dump(doc, f, separators=(',', ':'))
    f.write('\n')
