"""Synthetic guitar-follower fixture: Karplus-Strong strums rendered twice
(reference timing + warped 'live' timing with different timbre, noise, bleed).
Writes npz with audio + ground-truth onset pairs."""
import sys
import numpy as np
from scipy.signal import lfilter, butter

SR = 44100
BPM = 120.0
rng = np.random.default_rng(7)

CHORDS = {  # MIDI notes, 6-string voicings (None = muted string)
    "G": [43, 47, 50, 55, 59, 67],
    "D": [None, None, 50, 57, 62, 66],
    "Em": [40, 47, 52, 55, 59, 64],
    "C": [None, 48, 52, 55, 60, 64],
    "Am": [None, 45, 52, 57, 60, 64],
    "F": [41, 48, 53, 57, 60, 65],
}


def midi_hz(m):
    return 440.0 * 2 ** ((m - 69) / 12)


def ks(freq, dur, bright, decay, sr=SR):
    n = int(dur * sr)
    N = max(2, int(round(sr / freq)))
    exc = rng.standard_normal(N)
    b, a = butter(1, min(0.99, bright), btype="low")
    exc = lfilter(b, a, exc)
    x = np.zeros(n)
    x[:N] = exc
    den = np.zeros(N + 2)
    den[0] = 1.0
    den[N] = -decay * 0.5
    den[N + 1] = -decay * 0.5
    return lfilter([1.0], den, x)


def build_score():
    """List of events: (beat, notes, vel, kind). 40 bars of 4/4."""
    ev = []
    prog_a = ["G", "D", "Em", "C"]
    prog_b = ["Am", "F", "C", "G"]
    bar = 0

    def strum_bar(b0, chord, pattern):
        for off, vel, down in pattern:
            notes = [n for n in CHORDS[chord] if n is not None]
            if not down:
                notes = notes[::-1]
            ev.append((b0 + off, notes, vel, "strum"))

    pat = [(0, 1.0, True), (1, 0.7, True), (1.5, 0.5, False), (2.5, 0.6, False), (3, 0.8, True), (3.5, 0.5, False)]
    # Verse 1 (8 bars strum)
    for i in range(8):
        strum_bar(4 * bar, prog_a[i % 4], pat); bar += 1
    # Chorus (8 bars, 8th-note strums)
    pat8 = [(k * 0.5, 0.9 if k % 2 == 0 else 0.6, k % 2 == 0) for k in range(8)]
    for i in range(8):
        strum_bar(4 * bar, prog_b[i % 4], pat8); bar += 1
    # Tacet 4 bars (guitar silent while band plays)
    bar += 4
    # Riff 8 bars: single notes 8ths
    riff = [55, 57, 59, 62, 64, 62, 59, 57]
    for i in range(8):
        for k in range(8):
            ev.append((4 * bar + 0.5 * k, [riff[(k + i) % 8] - (12 if i % 2 else 0)], 0.8, "note"))
        bar += 1
    # Chorus again (8 bars) - repeated section
    for i in range(8):
        strum_bar(4 * bar, prog_b[i % 4], pat8); bar += 1
    # Ending: one held chord
    ev.append((4 * bar, [n for n in CHORDS["G"] if n is not None], 1.0, "strum"))
    total_beats = 4 * bar + 8
    return ev, total_beats


def render(events, beat_to_time, timbre, total_time, jitter_ms=0.0):
    out = np.zeros(int((total_time + 3) * SR))
    onsets = []  # (beat, time)
    for beat, notes, vel, kind in events:
        t0 = beat_to_time(beat) + (rng.normal(0, jitter_ms / 1000) if jitter_ms else 0.0)
        onsets.append((beat, t0))
        stagger = timbre["stagger"] if kind == "strum" else 0.0
        dur = 1.2 if kind == "strum" else 0.45
        for i, m in enumerate(notes):
            s = ks(midi_hz(m), dur, timbre["bright"], timbre["decay"]) * vel
            # crude release: fade out last 30 ms
            fl = int(0.03 * SR)
            s[-fl:] *= np.linspace(1, 0, fl)
            st = int((t0 + i * stagger) * SR)
            if st < 0:
                continue
            e = min(len(out), st + len(s))
            out[st:e] += s[: e - st]
    if timbre.get("drive", 0) > 0:
        out = np.tanh(timbre["drive"] * out) / np.tanh(timbre["drive"])
    if timbre.get("tilt"):
        b, a = butter(2, timbre["tilt"] / (SR / 2), btype="low")
        out = 0.6 * out + 0.4 * lfilter(b, a, out)
    out /= np.max(np.abs(out)) + 1e-9
    return out * timbre["gain"], np.array(onsets)


def drums(beat_to_time, total_beats, total_time, level):
    out = np.zeros(int((total_time + 3) * SR))
    for b in np.arange(0, total_beats, 0.5):
        t = beat_to_time(b)
        st = int(t * SR)
        n = int(0.06 * SR)
        if st + n >= len(out):
            break
        env = np.exp(-np.arange(n) / (0.012 * SR))
        if b % 1 == 0:  # kick-ish + snare-ish
            sig = np.sin(2 * np.pi * 60 * np.arange(n) / SR) * env if b % 2 == 0 else rng.standard_normal(n) * env
        else:  # hat
            sig = rng.standard_normal(n) * env * 0.4
            bb, aa = butter(2, 6000 / (SR / 2), btype="high")
            sig = lfilter(bb, aa, sig)
        out[st:st + n] += sig
    return out * level


def make_tempo_map(rel_tempo_fn, total_beats, bpm=BPM, step=1 / 64):
    """beat->time for a relative-tempo function r(beat) (1 = reference tempo)."""
    beats = np.arange(0, total_beats + step, step)
    dt = 60.0 / bpm / np.array([rel_tempo_fn(b) for b in beats[:-1]]) * step
    times = np.concatenate([[0.0], np.cumsum(dt)])
    return lambda b: float(np.interp(b, beats, times)), beats, times


SECTIONS = [(0, 8), (8, 16), (16, 20), (20, 28), (28, 36), (36, 38)]  # bars [start, end)


def resequence(events, order):
    """order: list of section indices; returns (events in live beats, arrangement map list of (live_bar0, ref_bar0, nbars))."""
    out, amap, lb = [], [], 0
    for si in order:
        b0, b1 = SECTIONS[si]
        for (beat, notes, vel, kind) in events:
            if 4 * b0 <= beat < 4 * b1:
                out.append((beat - 4 * b0 + 4 * lb, notes, vel, kind))
        amap.append((lb, b0, b1 - b0))
        lb += b1 - b0
    return out, amap, 4 * lb


def main(out_path, scenario="drift"):
    events, total_beats = build_score()
    amap = [(0, 0, total_beats // 4)]
    live_events = events
    ref_b2t, rb, rt = make_tempo_map(lambda b: 1.0, total_beats)
    if scenario == "drift":
        def r(b):  # accel to +12%, back, slow to -10%, recover
            if b < 32: return 1.0
            if b < 64: return 1.0 + 0.12 * (b - 32) / 32
            if b < 96: return 1.12 - 0.22 * (b - 64) / 32
            if b < 128: return 0.90
            return 0.90 + 0.10 * min(1, (b - 128) / 16)
    elif scenario == "steady":
        def r(b): return 1.0
    elif scenario == "step":
        def r(b): return 1.0 if b < 48 else 1.15
    elif scenario == "jump":
        live_events, amap, live_total = resequence(events, [0, 1, 1, 2, 3, 4, 5])
        def r(b): return 1.0 if b < 40 else 1.05
    else:
        raise SystemExit("unknown scenario")
    live_total_beats = total_beats if scenario != "jump" else live_total
    live_b2t, lb, lt = make_tempo_map(r, live_total_beats)
    T_ref = ref_b2t(total_beats)
    T_live = live_b2t(live_total_beats)
    ref_timbre = dict(bright=0.5, decay=0.996, stagger=0.012, gain=0.5)
    live_timbre = dict(bright=0.8, decay=0.993, stagger=0.018, gain=0.3, drive=4.0, tilt=2500)
    ref, ref_on = render(events, ref_b2t, ref_timbre, T_ref)
    live, live_on = render(live_events, live_b2t, live_timbre, T_live, jitter_ms=12.0)
    # separation-artefact bleed in reference; speaker bleed + noise in live
    ref = ref + drums(ref_b2t, total_beats, T_ref, 0.03)[: len(ref)]
    live_bleed = drums(live_b2t, live_total_beats, T_live, 0.05)[: len(live)]
    live = live + live_bleed
    live = live + rng.standard_normal(len(live)) * 10 ** (-50 / 20)
    np.savez_compressed(out_path, ref=ref.astype(np.float32), live=live.astype(np.float32), sr=SR, live_bleed=live_bleed.astype(np.float32),
                        ref_on=ref_on, live_on=live_on, ref_beats=rb, ref_times=rt,
                        live_beats=lb, live_times=lt, total_beats=total_beats, amap=np.array(amap))
    print(out_path, f"ref {len(ref)/SR:.1f}s live {len(live)/SR:.1f}s events {len(events)}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "drift")
