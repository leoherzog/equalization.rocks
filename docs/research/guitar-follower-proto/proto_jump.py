"""Coarse relocation tier on top of the fine OLTW (prototype).
Usage: proto_jump.py jump.npz [coarse 0/1]"""
import os
import sys
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
fixture = sys.argv[1]
COARSE = (sys.argv[2] != "0") if len(sys.argv) > 2 else True
sys.argv = [sys.argv[0], fixture, "lf2_combo", "1.0", "4", "50"]
os.environ.setdefault("CW", "0.25")
exec(open(os.path.join(HERE, "proto_follow.py")).read().split("def main():")[0])

BPM_REF = 120.0
FR_PER_BAR = int(4 * 60 / BPM_REF * FPS)       # 100 frames per bar at 50 fps
SECTION_BARS = [0, 8, 16, 20, 28, 36]           # from 'analysis'
SECTION_LABEL = ["verse", "chorus", "tacet", "riff", "chorus", "end"]
LR_HOP = 15                                     # 300 ms at 50 fps (Arzt: x15 of 20 ms)
LR_WIN = 30                                     # 600 ms Hann (Arzt)
EVAL_EVERY = LR_HOP
MIN_EVID_S, MAX_EVID_S = float(os.environ.get('MIN_EVID', '4.0')), 8.0
MARGIN = float(os.environ.get('MARGIN', '0.2'))
DEBUG = os.environ.get('DEBUG') == '1'
LOST_ONLY = os.environ.get('LOST_ONLY') == '1'
PATHLEN = os.environ.get('PATHLEN', '1') == '1'
CUE_MODE = os.environ.get('CUE_MODE', 'reseed')
REENTRY = os.environ.get('REENTRY', 'reseed')
CO_MODE = os.environ.get('CO_MODE', 'reseed')
PRIOR_LEN = float(os.environ.get('PRIOR_LEN', '1.0'))
PRIOR_TAU = float(os.environ.get('PRIOR_TAU', '1e9'))
POST_CLAMP = int(os.environ.get('POST_CLAMP', '3'))
POST_LEN = float(os.environ.get('POST_LEN', '0'))
MAXRUN_V = int(os.environ.get('MAXRUN_V', '99'))
CUE_AT = float(os.environ.get('CUE_AT', '0'))
CUE_TO = float(os.environ.get('CUE_TO', '0'))
CO_SIG = float(os.environ.get('CO_SIG', '0.35'))
CO_SET = float(os.environ.get('CO_SET', '1.0'))
CONFIRM_N = int(os.environ.get('CONFIRM_N', '3'))
EQ_FACTOR = float(os.environ.get('EQ_FACTOR', '1.0'))


W_ON, W_CH = float(os.environ.get('W_ON', '0.5')), float(os.environ.get('W_CH', '1.0'))


def lr_norm(v):
    on, ch = v[:NB], v[NB:]
    on = on / max(on.sum(), 1e-9)
    ch = ch / max(np.linalg.norm(ch), 1e-9)
    return np.concatenate([W_ON * on, W_CH * ch])


def lowres(F):
    """Arzt 2010 smoothing (600 ms Hann, x15 downsample) but onset and chroma parts normalised separately."""
    h = np.hanning(LR_WIN + 2)[1:-1]
    G = np.zeros_like(F)
    for k in range(F.shape[1]):
        G[:, k] = np.convolve(F[:, k], h, mode="full")[: len(F)]
    G = G[LR_HOP - 1::LR_HOP]
    return np.array([lr_norm(g) for g in G]), None


def run():
    R, rg = features(z["ref"], "lf2_combo")
    conflict_run = 0
    cue_done = False
    L, lg = features(z["live"], "lf2_combo", z["live_bleed"], 1.5)
    RL, _ = lowres(R)
    N = len(R)
    INF = np.float32(np.inf)
    win = int(WIN_S * FPS)
    prev = np.full(N + 1, INF, np.float32)
    prevL = np.ones(N + 1, np.float32)
    cur = 0
    out = np.zeros(len(L), int)
    i0 = j0 = 0
    anchor, reseed_at = 0, -10**9
    ratio = 1.0
    silent_run, recent, state, pred = 0, [], "track", 0.0
    pending = None
    streak = 0
    jumps = []
    live_lr = []                       # low-res live frames as they complete
    live_buf = []
    hist = []

    sig_now, settle_now = SIGMA, SETTLE

    def reseed(i, jp, sigma=None, settle=None):
        nonlocal prev, prevL, i0, j0, cur, anchor, reseed_at, sig_now, settle_now
        sig_now = SIGMA if sigma is None else sigma
        settle_now = SETTLE if settle is None else settle
        lo = max(0, jp - REACQ_W); hi = min(N, jp + REACQ_W + 1)
        d = np.abs(R[lo:hi] - L[i]).sum(1)
        prev = np.full(N + 1, INF, np.float32)
        prevL = np.ones(N + 1, np.float32)
        for k, j in enumerate(range(lo, hi)):
            prev[j + 1] = d[k] + KAPPA * abs(j - jp)
        i0, j0 = i, lo
        cur = jp; anchor = jp; reseed_at = i

    h = np.hanning(LR_WIN + 2)[1:-1]
    for i in range(len(L)):
        g = bool(lg[i])
        silent_run = 0 if g else silent_run + 1
        recent = (recent + [g])[-4:]
        live_buf.append(L[i])
        if CUE_AT > 0 and abs(i / FPS - CUE_AT) < 0.5 / FPS + 1e-9 and not cue_done:
            cue_done = True
            if CUE_MODE == 'transplant':
                delta = int(CUE_TO * FPS) - cur
                newp = np.full(N + 1, INF, np.float32); newL = np.ones(N + 1, np.float32)
                src = np.arange(max(0, -delta), min(N + 1, N + 1 - delta))
                newp[src + delta] = prev[src]; newL[src + delta] = prevL[src]
                prev, prevL = newp, newL
                cur = cur + delta; j0 = max(0, j0 + delta)
                state = 'track'
            else:
                reseed(i, int(CUE_TO * FPS)); state = 'track'
            jumps.append(('cue', round(i / FPS, 2), CUE_TO))
        stalled = len(hist) > FPS and hist[-1][1] - hist[-int(FPS)][1] < 0.25 * FPS
        conflict_run = conflict_run + 1 if (g and state == "track" and (not rg[min(cur, N - 1)] or stalled)) else 0
        lost = conflict_run >= int(1.0 * FPS)
        # ---------------- coarse tier: every 300 ms
        if COARSE and (i + 1) % LR_HOP == 0 and i >= LR_WIN:
            seg = np.array(live_buf[-LR_WIN:])
            v = (seg * h[::-1][:, None]).sum(0)
            live_lr.append(lr_norm(v))
            nL = len(live_lr)
            kmin, kmax = int(MIN_EVID_S * FPS / LR_HOP), int(MAX_EVID_S * FPS / LR_HOP)
            if state == "track" and nL > kmax and i - reseed_at > 2 * FPS:
                Lw = np.array(live_lr[-kmax:])
                cur_lr = cur // LR_HOP
                def seg_cost(start_fr, k):
                    idx = (start_fr + (np.arange(k) * LR_HOP * ratio)).astype(int) // LR_HOP
                    if idx[0] < 0 or idx[-1] >= len(RL):
                        return np.inf, None
                    return float(np.mean(np.linalg.norm(Lw[-k:] - RL[idx], axis=1))), idx
                best = (np.inf, None, None, None, None)
                for k in range(kmin, kmax + 1, 2):
                    # incumbent: linear trajectory ending at cur, best of small shifts (same freedom as candidates)
                    ci, iidx = min((seg_cost(cur - k * LR_HOP * ratio + dl * LR_HOP, k) for dl in (-2, -1, 0, 1, 2)), key=lambda t: t[0])
                    if iidx is None:
                        continue
                    for sb in SECTION_BARS:
                        c, cidx = seg_cost(sb * FR_PER_BAR, k)
                        if cidx is None:
                            continue
                        rel = c / max(ci, 1e-9)
                        if rel < best[0]:
                            best = (rel, sb, k, cidx, iidx, ci)
                rel, sb, k, cidx, iidx, ci = best[0], best[1], best[2], best[3], best[4], (best[5] if len(best) > 5 else None)
                if DEBUG and 30 < i / FPS < 48 and (i // LR_HOP) % 3 == 0:
                    print(f'dbg t={i/FPS:.1f} cur={cur/FPS:.1f} best rel={rel} sb={sb} k={k} ci={ci}')
                margin = 0.05 if lost else (MARGIN if not LOST_ONLY else 2.0)
                need = 2 if lost else CONFIRM_N
                if sb is not None and rel < 1 - margin:
                    implied = int(sb * FR_PER_BAR + k * LR_HOP * ratio)
                    # equivalence via reference self-similarity: candidate ref passage ~ incumbent ref passage
                    eqd = float(np.mean(np.linalg.norm(RL[cidx] - RL[iidx], axis=1)))
                    equivalent = eqd < EQ_FACTOR * ci
                    if abs(implied - cur) > FR_PER_BAR and not equivalent:
                        if pending is not None and abs(pending - implied) < FR_PER_BAR // 2:
                            streak += 1
                        else:
                            streak = 1
                        pending = implied
                        if streak >= need:
                            jumps.append((round(i / FPS, 2), round(cur / FPS, 2), round(implied / FPS, 2), round(rel, 3), round(eqd / ci, 2)))
                            if CO_MODE == 'transplant':
                                delta = implied - cur
                                newp = np.full(N + 1, INF, np.float32); newL = np.ones(N + 1, np.float32)
                                src = np.arange(max(0, -delta), min(N + 1, N + 1 - delta))
                                newp[src + delta] = prev[src]; newL[src + delta] = prevL[src]
                                prev, prevL = newp, newL
                                cur = cur + delta; j0 = max(0, j0 + delta)
                                anchor = cur; reseed_at = i; sig_now = CO_SIG * 0.5 * FPS; settle_now = int(CO_SET * FPS)
                            else:
                                reseed(i, implied, sigma=CO_SIG * 0.5 * FPS, settle=int(CO_SET * FPS))
                            pending, streak = None, 0
                    else:
                        pending, streak = None, 0
                else:
                    pending, streak = None, 0
        # ---------------- fine tier (same as proto_follow.oltw)
        if state == "track" and silent_run >= SIL_HOLD:
            state = "silent"
            hh = [p for p in hist if i - SIL_HOLD - TEMPO_WIN <= p[0] <= i - SIL_HOLD]
            if len(hh) > 10:
                ratio = float(np.clip((hh[-1][1] - hh[0][1]) / max(1, hh[-1][0] - hh[0][0]), 0.75, 1.5))
            pred = float(cur)
        if state == "silent":
            pred += ratio
            if sum(recent) >= CONFIRM:
                state = "track"
                if REENTRY == 'transplant':
                    delta = int(round(pred)) - cur
                    newp = np.full(N + 1, INF, np.float32); newL = np.ones(N + 1, np.float32)
                    src = np.arange(max(0, -delta), min(N + 1, N + 1 - delta))
                    newp[src + delta] = prev[src]; newL[src + delta] = prevL[src]
                    prev, prevL = newp, newL
                    cur = cur + delta; j0 = max(0, j0 + delta)
                    anchor = cur; reseed_at = i; sig_now = SIGMA; settle_now = SETTLE
                else:
                    reseed(i, int(round(pred)))
            out[i] = int(round(pred)) if state == "silent" else cur
            continue
        lo = max(j0, cur - win); hi = min(N, cur + win + 1)
        d = np.abs(R[lo:hi] - L[i]).sum(1)
        col = np.full(N + 1, INF, np.float32)
        colL = np.ones(N + 1, np.float32)
        colRun = np.zeros(N + 1, np.int32)
        best_nc, best_j = INF, cur
        for k2, j in enumerate(range(lo, hi)):
            if i == 0 and j == 0:
                v, ln = d[k2], 1.0
            else:
                a_, b_, c_ = col[j] + d[k2], prev[j + 1] + d[k2], prev[j] + d[k2]
                if colRun[j] >= MAXRUN_V:
                    a_ = INF
                if PATHLEN:
                    if a_ <= b_ and a_ <= c_: v, ln = a_, colL[j] + 1
                    elif b_ <= c_: v, ln = b_, prevL[j + 1] + 1
                    else: v, ln = c_, prevL[j] + 2
                else:
                    v, ln = min(a_, b_, c_), (i - i0) + (j - j0) + 1.0
            col[j + 1] = v
            colL[j + 1] = ln
            colRun[j + 1] = (colRun[j] + 1) if (i > 0 and v == a_ and np.isfinite(a_)) else 0
            nc = v / ln
            if i - reseed_at < PRIOR_LEN * FPS:
                nc = nc + LAMBDA * np.exp(-(i - reseed_at) / (PRIOR_TAU * FPS)) * ((j - (anchor + ratio * (i - reseed_at))) / sig_now) ** 2
            if nc < best_nc - 1e-9 or (abs(nc - best_nc) <= 1e-9 and abs(j - cur) < abs(best_j - cur)):
                best_nc, best_j = nc, j
        if not g:
            nxt = cur
        elif i - reseed_at < settle_now:
            nxt = int(np.clip(best_j, anchor - REACQ_W + (i - reseed_at), anchor + REACQ_W + 3 * (i - reseed_at)))
        elif i > 0:
            nxt = int(np.clip(best_j, cur, cur + (POST_CLAMP if i - reseed_at < POST_LEN * FPS else 3)))
        else:
            nxt = best_j
        cur = nxt
        out[i] = cur
        hist.append((i, cur))
        if len(hist) > 4 * TEMPO_WIN:
            hist = hist[-2 * TEMPO_WIN:]
        prev = col
        prevL = colL
    return out, lg, jumps


path, lg, jumps = run()
# ground truth: live time -> live beat -> (arrangement map) -> ref beat -> ref time ; equivalence chorus 8-16 == 28-36
tl = np.arange(len(path)) * HOP / SR
lbeat = np.interp(tl, z["live_times"], z["live_beats"])
amap = z["amap"]
rbeat = np.full(len(tl), np.nan)
for (lb0, rb0, nb) in amap:
    m = (lbeat >= 4 * lb0) & (lbeat < 4 * (lb0 + nb))
    rbeat[m] = lbeat[m] - 4 * lb0 + 4 * rb0
gt = np.interp(rbeat, z["ref_beats"], z["ref_times"])
est = path * HOP / SR
err = est - gt
# equivalence classes of the synthetic guitar part (content-identical positions):
# verse bars 0-3 == 4-7, chorus bars 8-11 == 12-15 == 28-31 == 32-35 (ref 120 BPM: 1 bar = 2 s)
def equivalents(t):
    b = t / 2.0
    out = [t]
    if 0 <= b < 8:
        out += [((b + 4) % 8) * 2.0]
    if (8 <= b < 16) or (28 <= b < 36):
        off = (b - 8) % 4 if b < 16 else (b - 28) % 4
        out += [(8 + off) * 2, (12 + off) * 2, (28 + off) * 2, (32 + off) * 2]
    return out
err_eq = np.array([min((est[k] - e for e in equivalents(gt[k])), key=abs) if np.isfinite(gt[k]) else np.nan for k in range(len(gt))]) * 1000
valid = np.isfinite(gt) & lg & (tl < tl[-1] - 4)
e = np.abs(err_eq[valid])
print(f"coarse={COARSE} | med {np.median(e):6.1f} mean {np.mean(e):7.1f} p95 {np.percentile(e,95):7.1f} <50 {np.mean(e<50)*100:5.1f}% <100 {np.mean(e<100)*100:5.1f}% <1beat {np.mean(e<500)*100:5.1f}% | jumps {jumps}")
# time to recover after the uncued jump (live bar 16 = start of repeated chorus)
tj = float(np.interp(4 * 16, z["live_beats"], z["live_times"]))
after = (tl > tj) & valid
ok = np.abs(err_eq) < 500
idx = np.flatnonzero(after)
rec = None
for k in idx:
    if np.all(ok[k:k + int(2 * FPS)]):      # stays within 1 beat for 2 s
        rec = tl[k] - tj
        break
print(f"uncued jump at live {tj:.1f}s -> time-to-recover (within 1 beat, held 2 s): {rec}")
for t in (np.arange(31, 36, 0.25) if os.environ.get("FINE") else np.arange(26, 60, 2)):
    k = np.searchsorted(tl, t)
    print(f"{t:3.0f}:{err_eq[k]:7.0f}", end=" ")
print()
