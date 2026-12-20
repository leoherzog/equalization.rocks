"""Closed-loop simulation: SMS 'virtual player' <-> follower (noisy, delayed) <-> rate controller.
Positions in source seconds of a 120 BPM recording (beat = 0.5 source s). Run: proto_controller.py"""
import numpy as np

DT = 0.01            # controller tick 10 ms (sim resolution)
BEAT = 0.5           # source seconds per beat (recording tempo 120 BPM)
L_OUT, L_IN = 0.020, 0.010
RT_TRUE = L_OUT + L_IN
DET = 0.046 + 0.010  # window + processing before a follower estimate is available
FOL_SIGMA = 0.020    # follower position noise (s)
DUR = 180.0


def simulate(ctrl, pref_ratio=1.0, rt_err=0.0, alpha=0.4, beta=0.08, gamma=0.02, seed=1, follow=0.6,
             player_events=None):
    rng = np.random.default_rng(seed)
    # --- backing engine state
    x = 0.0                    # engine source position at output of graph (before L_OUT)
    r = 1.0
    hist_t, hist_x = [0.0], [0.0]   # engine history for audible lookup
    # --- player state (beat-level SMS model, Vorberg/Wing style with period correction)
    P_pref = BEAT / pref_ratio  # player's preferred inter-beat interval in context s
    P = BEAT                    # current period
    n = 0
    t_next = 0.0                # next onset time (context)
    onsets = []                 # (t_onset, beat index)
    # --- controller state
    kappa = 1.0
    kappa_ref = 1.0
    est = []                    # follower outputs (t_cap, pos)
    log = []
    t = 0.0
    last_r = 1.0

    def x_aud(tq):              # source position heard at context time tq
        return np.interp(tq - L_OUT, hist_t, hist_x)

    while t < DUR:
        # ---- player produces onsets
        while t_next <= t:
            # asynchrony: onset time minus when the player HEARD backing beat n
            beat_src = n * BEAT
            # time at which audible backing reached beat n (search history)
            th = np.interp(beat_src, np.array(hist_x), np.array(hist_t)) + L_OUT if beat_src <= hist_x[-1] else t_next
            A = t_next - th
            onsets.append((t_next, n))
            # SMS update (phase alpha, period beta, pull to preference gamma)
            P = P - beta * A + gamma * (P_pref - P)
            t_next = t_next + P - alpha * A + rng.normal(0, 0.008)
            n += 1
            if player_events and n in player_events:
                pass
        # ---- follower: position of player at capture times (every 20 ms), delayed and noisy
        if int(round(t / 0.02)) != int(round((t - DT) / 0.02)):
            t_play = t - DET - L_IN       # the player sound being analysed now was made at t_play
            if onsets and t_play > 0:
                # player's position at t_play: interpolate between onsets (beats) -> source seconds
                ot = np.array([o[0] for o in onsets[-8:]]); ob = np.array([o[1] for o in onsets[-8:]])
                if t_play <= ot[-1]:
                    pos = np.interp(t_play, ot, ob) * BEAT
                else:
                    pos = (ob[-1] + (t_play - ot[-1]) / P) * BEAT
                pos += rng.normal(0, FOL_SIGMA)
                est.append((t_play + L_IN, pos))   # t_cap convention: capture time = play time + L_IN
        # ---- controller
        if len(est) > 20:
            r = ctrl(t, est, x, kappa_ref, rt_err, follow, last_r, state := log)
        r = float(np.clip(r, 0.75, 1.5))
        last_r = r
        x += r * DT
        t += DT
        hist_t.append(t); hist_x.append(x)
        if len(hist_t) % 100 == 0:
            log.append((t, r, n * BEAT / max(t, 1e-9)))
    ot = np.array([o[0] for o in onsets]); ob = np.array([o[1] for o in onsets])
    # tempo of player over last 30 s vs first 30 s, asynchrony stats in last 120 s
    def tempo(a, b):
        m = (ot >= a) & (ot < b)
        return BEAT / np.median(np.diff(ot[m]))
    asy = []
    for (to, bi) in onsets:
        if to > 60:
            th = np.interp(bi * BEAT, np.array(hist_x), np.array(hist_t)) + L_OUT
            asy.append(to - th)
    asy = np.array(asy) * 1000
    rr = np.array([l[1] for l in log])
    return dict(tempo_start=tempo(5, 35), tempo_end=tempo(DUR - 30, DUR), asy_med=np.median(np.abs(asy)),
                asy_mean=np.mean(asy), r_end=np.mean(rr[-30:]), r_jitter=np.std(np.diff(rr)) if len(rr) > 2 else 0)


# ---------------- controllers
def reactive(t, est, x, kref, rt_err, follow, last_r, log):
    """Naive: rate = slope of recent player positions; phase snap target = latest detection (no latency comp)."""
    tc = np.array([e[0] for e in est[-100:]]); p = np.array([e[1] for e in est[-100:]])
    slope = np.polyfit(tc - tc[-1], p, 1)[0]
    e = p[-1] - x                       # compares detected (old) player position with engine position now
    return slope + e / 0.5


STATE = {}


def ours(t, est, x, kref, rt_err, follow, last_r, log, H_beats=None, lead_tau=None):
    """Predictive target controller with lead bias, dead-band, slew limit."""
    s = STATE.setdefault(id(log), dict(kappa=kref))
    f = follow
    tau_k = 20.0 + (2.5 - 20.0) * f        # tempo time constant (s)
    tau_lead = 15.0 + (120.0 - 15.0) * f if lead_tau is None else lead_tau
    H = (8 + (1 - 8) * f) * BEAT if H_beats is None else H_beats * BEAT
    dband = 0.040 + (0.015 - 0.040) * f
    max_dev = 0.05 + (0.25 - 0.05) * f
    # measured player tempo: robust slope over last 4 s ending 0.5 s ago
    tc = np.array([e[0] for e in est]); p = np.array([e[1] for e in est])
    m = (tc > tc[-1] - 4.0) & (tc < tc[-1] - 0.5)
    if m.sum() > 20:
        kmeas = np.polyfit(tc[m] - tc[-1], p[m], 1)[0]
        s["kappa"] += DT * ((kmeas - s["kappa"]) / tau_k - (s["kappa"] - kref) / tau_lead)
        s["kappa"] = float(np.clip(s["kappa"], kref - max_dev, kref + max_dev))
    k = s["kappa"]
    # predicted player position at the moment engine output now will be heard: engine x is emitted now,
    # heard at t + L_OUT; RT used by the controller may be mis-calibrated by rt_err
    RT = RT_TRUE + rt_err
    t_cap, p_k = est[-1]
    x_star = p_k + k * (t - t_cap + RT)        # where the engine should be NOW (see spec 4.2)
    e = x_star - x
    e_db = np.sign(e) * max(abs(e) - dband, 0.0)
    r_cmd = k + e_db / H
    # slew limit 2 % per 100 ms
    dr = np.clip(r_cmd - last_r, -0.2 * DT, 0.2 * DT)
    return last_r + dr


if __name__ == "__main__":
    print("controller            pref  rt_err  tempo_start tempo_end  |asy| med  asy mean   r_end  r_jit")
    for name, c in [("reactive", reactive), ("ours f=0.6", ours)]:
        for pref, rte in [(1.0, 0.0), (1.0, 0.03), (0.95, 0.0), (1.05, 0.0), (1.0, -0.03)]:
            STATE.clear()
            res = simulate(c, pref_ratio=pref, rt_err=rte)
            print(f"{name:20s} {pref:5.2f} {rte*1000:6.0f}ms  {res['tempo_start']:10.3f} {res['tempo_end']:9.3f} "
                  f"{res['asy_med']:9.1f}ms {res['asy_mean']:8.1f}ms {res['r_end']:7.3f} {res['r_jitter']:.4f}")
    for f in (0.0, 0.3, 0.6, 1.0):
        STATE.clear()
        res = simulate(ours, pref_ratio=0.95, follow=f)
        print(f"ours follow={f:.1f}      0.95      0ms  {res['tempo_start']:10.3f} {res['tempo_end']:9.3f} "
              f"{res['asy_med']:9.1f}ms {res['asy_mean']:8.1f}ms {res['r_end']:7.3f} {res['r_jitter']:.4f}")
