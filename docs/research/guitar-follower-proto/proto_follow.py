"""Prototype: features + OLTW (Arzt-style frame variant) on the synthetic fixture.
Usage: proto_follow.py fixture.npz [feature] [diag_weight] [window_s] [fps]"""
import sys
import time
import numpy as np

A = sys.argv
path = A[1]
FEAT = A[2] if len(A) > 2 else "match"
DIAG_W = float(A[3]) if len(A) > 3 else 1.0
WIN_S = float(A[4]) if len(A) > 4 else 4.0
FPS = float(A[5]) if len(A) > 5 else 50.0
STEP_MAX = int(A[6]) if len(A) > 6 else 3
GATED = (A[7] != "0") if len(A) > 7 else True
GATE_ZERO = True
CW = float(__import__('os').environ.get('CW', '0.5'))
BLEED_AWARE = (A[8] != "0") if len(A) > 8 else True

z = np.load(path)
SR = int(z["sr"])
HOP = int(round(SR / FPS))
NFFT = 2048
FMIN, FMAX = 60.0, 10000.0


def band_map(sr=SR, nfft=NFFT, fmin=FMIN, fmax=FMAX):
    df = sr / nfft
    cross = int(2.0 / (2 ** (1 / 12) - 1))  # 33, MATCH/Dixon crossover rule
    cross_midi = int(np.log2(cross * df / 440) * 12 + 69 + 0.5)
    m = np.full(nfft // 2 + 1, -1)
    for k in range(nfft // 2 + 1):
        f = k * df
        if f < fmin or f > fmax:
            continue
        if k <= cross:
            m[k] = k
        else:
            midi = min(127.0, np.log2(f / 440) * 12 + 69)
            m[k] = cross + int(midi + 0.5) - cross_midi
    used = np.unique(m[m >= 0])
    remap = {u: i for i, u in enumerate(used)}
    return np.array([remap[v] if v >= 0 else -1 for v in m]), len(used)


BMAP, NB = band_map()
GATE_STATS = []
# chroma map (bins 80 Hz .. 5 kHz)
freqs = np.arange(NFFT // 2 + 1) * SR / NFFT
CMAP = np.full(len(freqs), -1)
ok = (freqs >= 80) & (freqs <= 5000)
CMAP[ok] = (np.round(12 * np.log2(freqs[ok] / 440) + 69).astype(int)) % 12


def stft_power(x):
    win = np.hanning(NFFT)
    n = 1 + (len(x) - NFFT) // HOP
    idx = np.arange(NFFT)[None, :] + HOP * np.arange(n)[:, None]
    X = np.fft.rfft(x[idx] * win, axis=1)
    return (X.real ** 2 + X.imag ** 2) / (np.sum(win) ** 2 / 4)  # ~ amplitude^2 of a sinusoid


def features(x, kind, bleed=None, bleed_gain=1.0):
    P = stft_power(x)
    Pb = stft_power(bleed)[:len(P)] if bleed is not None else None
    E = np.zeros((P.shape[0], NB))
    for k in range(P.shape[1]):
        if BMAP[k] >= 0:
            E[:, BMAP[k]] += P[:, k]
    tot = E.sum(1)
    if Pb is not None:
        Eb = np.zeros_like(E)
        for k in range(P.shape[1]):
            if BMAP[k] >= 0:
                Eb[:, BMAP[k]] += Pb[:, k]
        excess = np.maximum(E - bleed_gain * Eb, 0).sum(1)
        gate_db = 10 * np.log10(excess + 1e-12)
    else:
        gate_db = 10 * np.log10(tot + 1e-12)
    # online relative gate with hysteresis: track a slow 'playing level' (peak-hold w/ release)
    gate = np.zeros(len(tot), bool)
    lp = -20.0; is_open = False
    for t in range(len(tot)):
        lv = gate_db[t]
        lp = max(lv, lp - 0.02)          # peak hold, release 1 dB/s at 50 fps
        lp = max(lp, -40.0)
        if not is_open and lv > lp - 20.0: is_open = True
        elif is_open and lv < lp - 26.0: is_open = False
        gate[t] = is_open
    GATE_STATS.append((np.mean(gate), ))
    if kind in ("match", "match_combo"):
        D = np.maximum(np.diff(E, axis=0, prepend=E[:1]), 0)
        F = D / (tot[:, None] + 1e-12)
    elif kind == "lse_l2":
        D = np.maximum(np.diff(E, axis=0, prepend=E[:1]), 0)
        F = D / (np.linalg.norm(D, axis=1, keepdims=True) + 1e-12)
    elif kind in ("logflux", "logflux_combo"):
        L = np.log10(1 + 1e4 * E)  # ~ log compression, 1e4 ~ -40 dB knee
        D = np.maximum(np.diff(L, axis=0, prepend=L[:1]), 0)
        s = D.sum(1, keepdims=True)
        F = D / np.maximum(s, 2.0)  # soft normalisation: floor theta=2.0 (tuned)
    elif kind in ("lf2", "lf2_combo", "lf2_onset"):
        # v2: gain-invariant log flux, NOT per-frame normalised; scaled by running onset level
        lvl = np.maximum.accumulate(tot) if False else None
        # running peak of total band energy with slow release (causal) -> eps knee 50 dB below it
        pk = np.zeros(len(tot)); p = 1e-6
        for t in range(len(tot)):
            p = max(tot[t], p * 0.9977)   # ~ -10 dB per 10 s release at 50 fps
            pk[t] = p
        eps = pk[:, None] * 10 ** (-50 / 10) / NB
        Lg = np.log10(E + eps)
        D = np.maximum(np.diff(Lg, axis=0, prepend=Lg[:1]), 0)
        s = D.sum(1)
        # running scale: 95th pct of onset strength over trailing 10 s (causal)
        sc = np.ones(len(s))
        W = int(10 * FPS)
        for t in range(len(s)):
            a = s[max(0, t - W):t + 1]
            sc[t] = max(np.percentile(a, 95), 1e-3)
        F = D / sc[:, None]
        F = np.minimum(F, 2.0 / NB * 8)  # clip per-band outliers
    elif kind == "chroma":
        F = None
    else:
        raise SystemExit(kind)
    if kind in ("chroma", "match_combo", "logflux_combo", "lf2_combo"):
        C = np.zeros((P.shape[0], 12))
        Pl = np.log10(1 + 1e4 * P)
        for k in range(P.shape[1]):
            if CMAP[k] >= 0:
                C[:, CMAP[k]] += Pl[:, k]
        C = C / (np.linalg.norm(C, axis=1, keepdims=True) + 1e-12)
        if F is None:
            F = C
        else:
            F = np.hstack([F, CW * C])  # chroma weight
    F[~gate] = 0.0 if GATE_ZERO else F[~gate]
    return F.astype(np.float32), gate


SIL_HOLD = int(0.30 * FPS)    # live gate must be closed this long before we call it 'silence'
REACQ_W = int(2.0 * FPS)      # +- re-acquisition window around prediction
KAPPA = 0.01                  # prior cost per frame of offset from prediction
SETTLE = int(1.0 * FPS)       # frames after re-seed without step clamp
TEMPO_WIN = int(3.0 * FPS)


LAMBDA = float(__import__('os').environ.get('LAMBDA', '0.05'))
SIGMA = 0.35 * 0.5 * FPS   # 0.35 beat at 120 BPM, in frames
CONFIRM = 3            # active frames (of last 4) needed to leave SILENT


def oltw(ref, live, win, step_max, diag_w, live_gate=None):
    N = len(ref)
    INF = np.float32(np.inf)
    prev = np.full(N + 1, INF, np.float32)
    cur_pos = 0
    out = np.zeros(len(live), int)
    i0, j0 = 0, 0
    hist = []
    silent_run = 0
    recent = []
    state = 'track'
    pred = 0.0
    ratio = 1.0
    reseed_at = -10**9
    started = False
    anchor = 0
    for i in range(len(live)):
        g = True if live_gate is None else bool(live_gate[i])
        silent_run = 0 if g else silent_run + 1
        recent = (recent + [g])[-4:]
        if state == 'track' and silent_run >= SIL_HOLD:
            state = 'silent'
            h = [p for p in hist if i - SIL_HOLD - TEMPO_WIN <= p[0] <= i - SIL_HOLD]
            if len(h) > 10:
                ratio = float(np.clip((h[-1][1] - h[0][1]) / max(1, h[-1][0] - h[0][0]), 0.75, 1.5))
            pred = float(cur_pos)
        if state == 'silent':
            pred += ratio
            if sum(recent) >= CONFIRM:
                state = 'track'
                jp = int(round(pred))
                lo = max(0, jp - REACQ_W); hi = min(N, jp + REACQ_W + 1)
                d = np.abs(ref[lo:hi] - live[i]).sum(1)
                prev = np.full(N + 1, INF, np.float32)
                for k, j in enumerate(range(lo, hi)):
                    prev[j + 1] = d[k] + KAPPA * abs(j - jp)
                i0, j0 = i, lo
                cur_pos = jp
                anchor = jp
                reseed_at = i
            out[i] = int(round(pred)) if state == 'silent' else cur_pos
            continue
        lo = max(j0, cur_pos - win)
        hi = min(N, cur_pos + win + 1)
        d = np.abs(ref[lo:hi] - live[i]).sum(1)
        col = np.full(N + 1, INF, np.float32)
        best, best_j = INF, cur_pos
        for k, j in enumerate(range(lo, hi)):
            if i == 0 and j == 0:
                v = d[k]
            else:
                v = min(col[j] + d[k], prev[j + 1] + d[k], prev[j] + diag_w * d[k])
            col[j + 1] = v
            nc = v / ((i - i0) + (j - j0) + 1.0)
            if i - reseed_at < SETTLE:
                jp_i = anchor + ratio * (i - reseed_at)
                nc = nc + LAMBDA * ((j - jp_i) / SIGMA) ** 2
            if nc < best - 1e-9 or (abs(nc - best) <= 1e-9 and abs(j - cur_pos) < abs(best_j - cur_pos)):
                best, best_j = nc, j
        if not g:  # gated frame inside a short gap: never move on silence
            nxt = cur_pos + (1 if (i % 2 == 0) else 0) if False else cur_pos
        elif i - reseed_at < SETTLE:
            nxt = int(np.clip(best_j, anchor - REACQ_W + (i - reseed_at), anchor + REACQ_W + 3 * (i - reseed_at)))
        elif i > 0:
            nxt = int(np.clip(best_j, cur_pos, cur_pos + step_max))
        else:
            nxt = best_j
        cur_pos = nxt
        out[i] = cur_pos
        hist.append((i, cur_pos))
        if len(hist) > 4 * TEMPO_WIN:
            hist = hist[-2 * TEMPO_WIN:]
        prev = col
    return out



TEMPO_ADAPT = __import__('os').environ.get('TEMPO', '0') == '1'
T_MIN, T_MAX = 0.75, 1.5
EMA = float(__import__('os').environ.get('EMA', '0.8'))
DB = float(__import__('os').environ.get('DB', '0.0'))


def oltw_tempo(ref, live, win, step_max, diag_w, live_gate=None, ref_onset=None):
    """Arzt-SMC2010-style tempo adaptation: the reference feature sequence is edited
    (frame deleted / duplicated just ahead of the current position) so that the live
    performance runs at slope ~1 against the edited ('virtual') reference.
    Deterministic error diffusion instead of random draws."""
    N = len(ref)
    INF = np.float32(np.inf)
    vref = np.arange(N)                       # virtual frame -> original ref frame
    prev = np.full(N + 1, INF, np.float32)
    cur = 0                                   # virtual index
    out = np.zeros(len(live), int)
    i0, j0 = 0, 0
    hist = []                                 # (i, original ref frame)
    silent_run, recent = 0, []
    state, pred, ratio, reseed_at, anchor = 'track', 0.0, 1.0, -10**9, 0
    acc = 0.0
    consec = 0
    t_est = 1.0
    for i in range(len(live)):
        g = True if live_gate is None else bool(live_gate[i])
        silent_run = 0 if g else silent_run + 1
        recent = (recent + [g])[-4:]
        if state == 'track' and silent_run >= SIL_HOLD:
            state = 'silent'
            ratio = t_est
            pred = float(vref[cur])
        if state == 'silent':
            pred += ratio
            if sum(recent) >= CONFIRM:
                state = 'track'
                jp_ref = int(round(pred))
                # rebuild virtual reference from jp_ref with current tempo (fresh edit)
                vref = np.arange(N)
                cur = min(N - 1, jp_ref)
                lo = max(0, cur - REACQ_W); hi = min(N, cur + REACQ_W + 1)
                d = np.abs(ref[vref[lo:hi]] - live[i]).sum(1)
                prev = np.full(len(vref) + 1, INF, np.float32)
                for k, j in enumerate(range(lo, hi)):
                    prev[j + 1] = d[k] + KAPPA * abs(j - cur)
                i0, j0 = i, lo
                anchor = cur
                reseed_at = i
                acc = 0.0
            out[i] = int(round(pred)) if state == 'silent' else vref[cur]
            continue
        # ---- tempo estimate (original ref frames per input frame), window 3 s ending 1 s ago
        h = [p for p in hist if i - 50 - TEMPO_WIN <= p[0] <= i - 50]
        if len(h) > TEMPO_WIN // 2:
            x = np.array([p[0] for p in h], float); y = np.array([p[1] for p in h], float)
            slope = np.polyfit(x, y, 1)[0]
            t_est = float(np.clip(EMA * t_est + (1 - EMA) * slope, T_MIN, T_MAX))
        # ---- alteration (only when tracking normally, not in settle)
        if TEMPO_ADAPT and i - reseed_at >= SETTLE and cur + 3 < len(vref):
            # local stretch already applied ahead: virtual frames ahead currently map 1:1 to ref
            te = 1.0 if abs(t_est - 1) < DB else t_est
            acc += (1 - 1 / te) if te >= 1 else -(1 - te)
            if acc >= 1 and consec < 3:          # delete virtual frame cur+2
                vref = np.delete(vref, cur + 2)
                prev = np.delete(prev, cur + 3)
                acc -= 1; consec += 1
            elif acc <= -1 and consec < 3:       # duplicate cur+1 (insert)
                if ref_onset is not None and ref_onset[vref[cur + 1]]:
                    pass                          # postpone: never duplicate onset frames
                else:
                    vref = np.insert(vref, cur + 1, vref[cur + 1])
                    prev = np.insert(prev, cur + 2, 0.5 * (prev[cur + 1] + prev[cur + 2]) if np.isfinite(prev[cur + 2]) else INF)
                    acc += 1; consec += 1
            else:
                consec = 0
        V = len(vref)
        lo = max(j0, cur - win)
        hi = min(V, cur + win + 1)
        d = np.abs(ref[vref[lo:hi]] - live[i]).sum(1)
        col = np.full(V + 1, INF, np.float32)
        best, best_j = INF, cur
        for k, j in enumerate(range(lo, hi)):
            if i == 0 and j == 0:
                v = d[k]
            else:
                v = min(col[j] + d[k], prev[j + 1] + d[k], prev[j] + diag_w * d[k])
            col[j + 1] = v
            nc = v / ((i - i0) + (j - j0) + 1.0)
            if i - reseed_at < SETTLE:
                jp_i = anchor + ratio * (i - reseed_at)
                nc = nc + LAMBDA * ((j - jp_i) / SIGMA) ** 2
            if nc < best - 1e-9 or (abs(nc - best) <= 1e-9 and abs(j - cur) < abs(best_j - cur)):
                best, best_j = nc, j
        if not g:
            nxt = cur
        elif i - reseed_at < SETTLE:
            nxt = int(np.clip(best_j, anchor - REACQ_W + (i - reseed_at), anchor + REACQ_W + 3 * (i - reseed_at)))
        elif i > 0:
            nxt = int(np.clip(best_j, cur, cur + step_max))
        else:
            nxt = best_j
        cur = min(nxt, V - 1)
        out[i] = vref[cur]
        hist.append((i, vref[cur]))
        if len(hist) > 4 * TEMPO_WIN:
            hist = hist[-2 * TEMPO_WIN:]
        prev = col
    return out


def main():
    ref_x, live_x = z["ref"], z["live"]
    t0 = time.time()
    R, rg = features(ref_x, FEAT)
    L, lg = features(live_x, FEAT, z["live_bleed"] if BLEED_AWARE else None, 1.5)
    tf = time.time() - t0
    t0 = time.time()
    if TEMPO_ADAPT:
        on = R[:, :NB].sum(1) > 0.3
        path = oltw_tempo(R, L, int(WIN_S * FPS), STEP_MAX, DIAG_W, lg if GATED else None, on)
    else:
        path = oltw(R, L, int(WIN_S * FPS), STEP_MAX, DIAG_W, lg if GATED else None)
    ta = time.time() - t0
    # ground truth via tempo maps (no jitter): live time -> beat -> ref time
    tl = np.arange(len(L)) * HOP / SR
    beat = np.interp(tl, z["live_times"], z["live_beats"])
    tr_gt = np.interp(beat, z["ref_times"], z["ref_beats"] * 0 + z["ref_times"]) if False else np.interp(beat, z["ref_beats"], z["ref_times"])
    tr_est = path * HOP / SR
    err = (tr_est - tr_gt) * 1000
    valid = (tl < z["live_times"][-1] - 4) & lg
    e = np.abs(err[valid])
    # onset-wise (with jitter) errors: tracker estimate at first frame whose window END covers the onset
    lon = z["live_on"]; ron = z["ref_on"]
    fr = np.ceil((lon[:, 1] * SR - NFFT) / HOP).astype(int) + 1
    fr = np.clip(fr, 0, len(path) - 1)
    oerr = (path[fr] * HOP / SR - ron[:, 1]) * 1000 + (NFFT / SR * 1000) * 0
    oe = np.abs(oerr)
    print(f"{sys.argv[1].split('/')[-1][:6]:6s} {FEAT:14s} dw={DIAG_W} win={WIN_S}s fps={FPS:g} step={STEP_MAX} | "
          f"frames: med {np.median(e):6.1f} mean {np.mean(e):6.1f} p95 {np.percentile(e,95):6.1f} <50 {np.mean(e<50)*100:5.1f}% <100 {np.mean(e<100)*100:5.1f}% <500(1 beat) {np.mean(e<500)*100:5.1f}% | "
          f"onsets: med {np.median(oe):6.1f} mean {np.mean(oe):6.1f} | feat {tf:.1f}s align {ta:.1f}s ({ta/len(L)*1000:.2f} ms/frame)")
    np.save(sys.argv[1].replace('.npz', f'_{FEAT}_err.npy'), np.vstack([tl, err]))


main()
