#!/usr/bin/env python3
"""Synthetic multi-instrument test songs with exact ground truth (ARCHITECTURE.md §13.3, package F5).

Renders the four songs `short`, `basic`, `drift` and `waltz` (drums, bass, keys, guitar, vocals, each
its own stem), plus the multi-part follow fixture `parts` (fix round 4: a 180 BPM song whose guitar stem
holds three distinct guitar parts), and writes, under `--out/<song>/`:

  mix.wav                    44.1 kHz stereo PCM16, peak -1 dBFS, = the quantized sum of the float stems
                             (decoded by either common int16 convention it is within 1 LSB of the summed
                             stems: see pcm16_encode)
  stems/<stem>.wav           float32 stereo, exactly each instrument's contribution to the mix
  truth.json                 beats, downbeats, bars, tempo curve, sections, chords, guitar onsets, stem map
  truth-analysis.json        an `Analysis` (§4.5) built from the truth; passes tools/validate-json.mjs
  live-guitar-{drift,step}.wav, live-truth-{drift,step}.json     (`short` and `basic` only)
                             the guitar part re-played with another timbre at a warped tempo, mono float32,
                             and its truth {t, x, entry} at 100 Hz (live time -> song position)
  live-<inst>-drift.wav, live-truth-<inst>-drift.json     (`short` and `basic` only; inst = bass, keys,
                             vocals, drums) the instrument's part re-synthesised with a live timbre at the
                             drift tempo, mono float32; its truth adds `instrument` (truth.json is unchanged)
  live-guitar-{orig,drift,part-orig,part-drift}.wav, live-truth-*.json     (`parts` only)
                             the whole guitar stem (all three parts) and ONE part (`rhythm`) re-played with
                             the live timbre, at the song tempo (`orig`) and with a ±4 % sine drift of period
                             60 s (`drift`); the part's truth also lists its silent gaps (`silentGapsS`)

Then it reads every file back and runs a self-check (sum of stems vs mix, durations, peak, headers,
live-truth ratios and onsets, and validate-json.mjs on truth-analysis.json when `node` is on PATH). Exit status 1
when any check fails. Everything is deterministic for a given --seed: a second run writes byte-identical
files. Nothing is written outside --out, and --out may not lie inside the project directory.

Usage:
  $S/venv/bin/python tools/make-test-song.py --out $S/testsongs --all
  $S/venv/bin/python tools/make-test-song.py --out DIR --song short --song waltz --seed 1

The Karplus-Strong guitar (string model, strum patterns, stagger, the reference and live timbres and the
live tanh drive) is ported from this project's own prototype docs/research/guitar-follower-proto/
proto_synth.py (same project, same licence), with three changes: the delay length is tuned for the
half-sample delay of the two-point average, the recursion runs block-wise instead of through a long
`lfilter` denominator (identical output, ~100x faster), and a new stroke damps the strings still ringing
from the previous one (the proto let every strum ring for 1.2 s, which smears 8th-note strumming).
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import time
import zlib
from pathlib import Path

import numpy as np
from scipy.signal import butter, lfilter

SR = 44100
TAIL_S = 2.0                      # silence after the last bar (decays ring into it)
PEAK_DBFS = -1.0                  # mix peak
LSB = 1.0 / 32768                 # one PCM16 step (the unit of the self-check)
LIVE_FPS = 100                    # live-truth sample rate
STEMS = ('drums', 'bass', 'keys', 'guitar', 'vocals')
MODEL_STEM_MAP = {'drums': 'drums', 'bass': 'bass', 'keys': 'other', 'vocals': 'vocals', 'guitar': 'guitar'}
# Default output: $SESSION_TESTSONGS, else $S/testsongs (S = the scratch root of ARCHITECTURE.md §0.2).
DEFAULT_OUT = os.environ.get('SESSION_TESTSONGS') or (os.path.join(os.environ['S'], 'testsongs') if os.environ.get('S') else None)
REPO_ROOT = Path(__file__).resolve().parent.parent

# ---------------------------------------------------------------------------------------------
# Song definitions (§13.3)
# ---------------------------------------------------------------------------------------------

BASIC_FORM = [('intro', 4, 'A'), ('verse', 8, 'B'), ('chorus', 8, 'C'), ('verse', 8, 'B'),
              ('chorus', 8, 'C'), ('solo', 8, 'D'), ('chorus', 8, 'C'), ('outro', 4, 'E')]

SONGS = {
    'short': dict(meter=4, bpm=120.0, ramps=[], form=[('intro', 2, 'A'), ('verse', 4, 'B'), ('chorus', 4, 'C'), ('outro', 4, 'D')],
                  nominal_s=30.0, live=True),
    'basic': dict(meter=4, bpm=120.0, ramps=[], form=BASIC_FORM, nominal_s=114.0, live=True),
    # 112 BPM, raised-cosine ramp to 124 over bars 8-24, hold, ramp to 116 over bars 32-48, hold.
    'drift': dict(meter=4, bpm=112.0, ramps=[(8, 24, 124.0), (32, 48, 116.0)], form=BASIC_FORM, nominal_s=None, live=False),
    'waltz': dict(meter=3, bpm=96.0, ramps=[], form=[('intro', 4, 'A'), ('verse', 8, 'B'), ('chorus', 8, 'C'), ('verse', 8, 'B'),
                                                    ('chorus', 8, 'C'), ('outro', 4, 'D')], nominal_s=77.0, live=False),
}
SPEC_DRIFT_S = 115.0              # §13.3 gives "≈ 115 s" for drift (reported, not asserted)

# Multi-part follow fixture (fix round 4). 180 BPM: a beat is 1/3 s, not a whole number of 20 ms follower
# frames. The guitar stem is the sum of three distinct parts (PARTS_GUITAR); the live takes play only the
# `rhythm` part, which has its own gaps and, in the drum-and-hits break, a sparse figure the other two parts
# drown out in the stem (the shape of the real-song failure: a single part that stops resembling the stem
# for a few bars, followed by a long repetitive section the section analysis labels `inst`).
PARTS_FORM = [('intro', 4, 'A'), ('verse', 8, 'B'), ('chorus', 8, 'C'), ('verse', 8, 'B'), ('chorus', 8, 'C'),
              ('break', 4, 'D'), ('jam', 24, 'E')]
SONGS['parts'] = dict(meter=4, bpm=180.0, ramps=[], form=PARTS_FORM, nominal_s=64 * 4 / 3 + TAIL_S, live=True, parts=True)
PARTS_LIVE_PART = 'rhythm'
PARTS_DRIFT = dict(amp=0.04, periodS=60.0, startBar=4)   # live ratio 1 + amp·sin(2π(x − x0)/period) after bar 4

HARMONY = {'intro': ['C', 'G'], 'verse': ['C', 'Am', 'F', 'G'], 'chorus': ['F', 'G', 'C', 'Am'],
           'solo': ['Am', 'F', 'C', 'G'], 'outro': ['F', 'G', 'C', 'C'], 'break': ['C'], 'jam': ['Am', 'F', 'C', 'G']}
CHORD_DEFS = {'C': (0, 'maj'), 'G': (7, 'maj'), 'F': (5, 'maj'), 'Am': (9, 'min')}
SECTION_LABEL = {'intro': 'intro', 'verse': 'verse', 'chorus': 'chorus', 'solo': 'inst', 'outro': 'outro',
                 'break': 'bridge', 'jam': 'inst'}
LABEL_NAME = {'intro': 'Intro', 'verse': 'Verse', 'chorus': 'Chorus', 'inst': 'Solo / Instrumental', 'outro': 'Outro',
              'bridge': 'Bridge'}
# ChordMini vocabulary [ANA §4.1]: class = 14·root + quality index; major chords are the bare root name.
CM_QUALITIES = ['min', 'maj', 'dim', 'aug', 'min6', 'maj6', 'min7', 'minmaj7', 'maj7', '7', 'dim7', 'hdim7', 'sus2', 'sus4']
PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']

# Guitar voicings (MIDI per string, low E to high E; None = muted), from proto_synth.py.
GUITAR_CHORDS = {
    'G': [43, 47, 50, 55, 59, 67],
    'C': [None, 48, 52, 55, 60, 64],
    'Am': [None, 45, 52, 57, 60, 64],
    'F': [41, 48, 53, 57, 60, 65],
}
# Strum patterns (beat offset, velocity, down?). 4/4 verse = proto `pat` (D-DU-UDU); 3/4 verse = D-DUDU.
VERSE_PATTERN = {4: [(0, 1.0, True), (1, 0.7, True), (1.5, 0.5, False), (2.5, 0.6, False), (3, 0.8, True), (3.5, 0.5, False)],
                 3: [(0, 1.0, True), (1, 0.7, True), (1.5, 0.5, False), (2, 0.8, True), (2.5, 0.5, False)]}
SOLO_RIFF = [57, 60, 62, 64, 67, 64, 62, 60]      # A minor pentatonic 8ths (proto riff shape)

# Timbres (proto ref_timbre / live_timbre; the live one follows §13.3: brighter, decay 0.993, drive 4).
SONG_TIMBRE = dict(bright=0.5, decay=0.996, stagger=(0.012, 0.018))
LIVE_TIMBRE = dict(bright=0.8, decay=0.993, stagger=(0.012, 0.018), drive=4.0)
LIVE_LEVEL_DB = -4.0              # live render RMS relative to the song's stem (active span)
LIVE_JITTER_S = 0.012             # onset jitter, standard deviation (clipped at 3 sigma)

# The song's own band timbres (the renderers' defaults; changing one changes the mix and every stem).
DRUMS_TIMBRE = dict(kick_hz=45.0, snare_hz=180.0, hat_hp_hz=7000.0)
BASS_TIMBRE = dict(lp_hz=700.0)                   # one-pole low-pass on the sawtooth
KEYS_TIMBRE = dict(partials=6, decay=(1.0, 0.9))  # partial k decays at decay[0] + decay[1]·k per second
VOWELS = {'ah': ((730.0, 90.0), (1090.0, 110.0)), 'oh': ((570.0, 80.0), (840.0, 100.0))}
VOCALS_TIMBRE = dict(vowels=VOWELS, vibrato_hz=5.5)
# Live timbres (instruments round): every instrument's drift take is re-synthesised from its score with another
# sound, so the follower is tested on a different instrument than the reference stem, as guitar's takes are
# (§13.3). `drive` is a tanh drive over the whole take, as guitar's; the drums' noise comes from the take's own RNG.
LIVE_TIMBRES = {
    'guitar': LIVE_TIMBRE,
    'bass': dict(BASS_TIMBRE, lp_hz=1100.0, drive=2.0),
    'keys': dict(KEYS_TIMBRE, partials=8, decay=(0.6, 0.6)),
    'vocals': dict(vowels={'ah': ((800.0, 100.0), (1200.0, 120.0)), 'oh': ((500.0, 80.0), (900.0, 100.0))}, vibrato_hz=5.0),
    'drums': dict(kick_hz=50.0, snare_hz=200.0, hat_hp_hz=8000.0),
}
LIVE_INSTRUMENTS = ('bass', 'keys', 'vocals', 'drums')   # the per-instrument drift takes (`short` and `basic`)

# Instrument RMS targets over their active bars, before the common peak normalisation.
TARGET_DB = {'drums': -14.0, 'bass': -16.0, 'keys': -19.0, 'guitar': -15.0, 'vocals': -17.0}
PAN = {'drums': 0.0, 'bass': 0.0, 'keys': -0.3, 'guitar': 0.3, 'vocals': 0.0}


def midi_hz(m):
    return 440.0 * 2.0 ** ((m - 69) / 12.0)


def raised_cos(u):
    """0 → 1 raised-cosine ramp for u in [0, 1], clamped outside."""
    return 0.5 - 0.5 * np.cos(np.pi * np.clip(u, 0.0, 1.0))


def seeded(seed, *names):
    """A numpy Generator keyed by the seed and stable names (crc32), independent per purpose."""
    return np.random.default_rng([int(seed)] + [zlib.crc32(n.encode()) for n in names])


# ---------------------------------------------------------------------------------------------
# Tempo map (beat position → song seconds)
# ---------------------------------------------------------------------------------------------

def bpm_at(spec, beat):
    """Instantaneous tempo at (fractional) beat positions: base BPM plus raised-cosine ramps over bars."""
    b = np.asarray(beat, dtype=np.float64)
    v = np.full(b.shape, spec['bpm'])
    prev = spec['bpm']
    m = spec['meter']
    for bar0, bar1, target in spec['ramps']:
        v = v + (target - prev) * raised_cos((b - bar0 * m) / ((bar1 - bar0) * m))
        prev = target
    return v


class TempoMap:
    def __init__(self, spec, total_beats, step=1.0 / 512):
        self.total_beats = total_beats
        n = int(round(total_beats / step))
        self.b = np.linspace(0.0, float(total_beats), n + 1)
        spb = 60.0 / bpm_at(spec, self.b)
        self.t = np.concatenate([[0.0], np.cumsum(0.5 * (spb[1:] + spb[:-1]) * np.diff(self.b))])

    def time(self, beat):
        return np.interp(beat, self.b, self.t)


# ---------------------------------------------------------------------------------------------
# Song structure
# ---------------------------------------------------------------------------------------------

def build_structure(name, spec):
    meter = spec['meter']
    sections, bar_chords, bar = [], [], 0
    counts = {}
    for kind, nbars, group in spec['form']:
        label = SECTION_LABEL[kind]
        counts[label] = counts.get(label, 0) + 1
        prog = HARMONY[kind]
        for k in range(nbars):
            bar_chords.append(prog[k % len(prog)])
        sections.append(dict(kind=kind, label=label, group=group, startBar=bar, endBar=bar + nbars, occ=counts[label]))
        bar += nbars
    n_bars = bar
    for s in sections:
        s['name'] = LABEL_NAME[s['label']] + (f" {s['occ']}" if counts[s['label']] > 1 else '')
    total_beats = n_bars * meter
    tm = TempoMap(spec, total_beats)
    beat_idx = np.arange(total_beats)
    beats = tm.time(beat_idx)
    music_end = float(tm.time(total_beats))
    frames = int(round((music_end + TAIL_S) * SR))
    bar_kind = []
    for s in sections:
        bar_kind += [s['kind']] * (s['endBar'] - s['startBar'])
    return dict(name=name, spec=spec, meter=meter, sections=sections, n_bars=n_bars, bar_chords=bar_chords,
                bar_kind=bar_kind, total_beats=total_beats, tm=tm, beats=beats, music_end=music_end,
                frames=frames, duration=frames / SR)


# ---------------------------------------------------------------------------------------------
# Synthesis helpers
# ---------------------------------------------------------------------------------------------

def place(buf, start_s, sig):
    """Add `sig` into `buf` starting at the sample nearest `start_s` (clipped at both ends)."""
    st = int(round(start_s * SR))
    if st >= len(buf) or len(sig) == 0:
        return
    s0 = max(0, -st)
    e = min(len(buf), st + len(sig))
    if e > st + s0:
        buf[st + s0:e] += sig[s0:e - st]


def fade_out(sig, n_fade):
    n_fade = min(n_fade, len(sig))
    if n_fade > 0:
        sig[-n_fade:] *= np.linspace(1.0, 0.0, n_fade)
    return sig


def envelope_ar(n, attack_s, release_s):
    env = np.ones(n)
    na = min(n, max(1, int(attack_s * SR)))
    env[:na] = raised_cos(np.arange(na) / na)
    nr = min(n - na, max(1, int(release_s * SR)))
    if nr > 0:
        env[n - nr:] *= raised_cos(np.arange(nr, 0, -1) / nr)
    return env


def saw_blep(freq, n):
    """Band-limited (polyBLEP) sawtooth; `freq` is a scalar or a per-sample array (Hz)."""
    dt = np.broadcast_to(np.asarray(freq, dtype=np.float64) / SR, (n,))
    phase = np.mod(np.cumsum(dt) - dt, 1.0)
    y = 2.0 * phase - 1.0
    lo = phase < dt
    x = phase[lo] / dt[lo]
    y[lo] -= x + x - x * x - 1.0
    hi = phase > 1.0 - dt
    x = (phase[hi] - 1.0) / dt[hi]
    y[hi] -= x * x + x + x + 1.0
    return y


def bandpass(f0, q):
    """RBJ constant-0-dB-peak band-pass biquad."""
    w = 2.0 * np.pi * f0 / SR
    alpha = np.sin(w) / (2.0 * q)
    b = np.array([alpha, 0.0, -alpha])
    a = np.array([1.0 + alpha, -2.0 * np.cos(w), 1.0 - alpha])
    return b / a[0], a / a[0]


def ks_pluck(rng, freq, n, bright, decay):
    """Karplus-Strong string (port of proto_synth.ks): low-passed noise burst into a delay line with a
    two-point averaging loss filter, y[i] = x[i] + decay/2 · (y[i−N] + y[i−N−1]). Computed block-wise
    (each N-sample block depends only on earlier blocks), which equals the proto's lfilter exactly."""
    N = max(2, int(round(SR / freq - 0.5)))       # the averaging filter adds half a sample of delay
    b, a = butter(1, min(0.99, bright), btype='low')
    exc = lfilter(b, a, rng.standard_normal(N))
    yp = np.zeros(n + 1)                          # yp[i + 1] = y[i]; yp[0] = y[-1] = 0
    m = min(N, n)
    yp[1:m + 1] = exc[:m]
    h = 0.5 * decay
    k = N
    while k < n:
        e = min(k + N, n)
        yp[k + 1:e + 1] = h * (yp[k - N + 1:e - N + 1] + yp[k - N:e - N])
        k = e
    return yp[1:]


def pan_stereo(mono, p):
    th = (p + 1.0) * np.pi / 4.0                  # constant-power pan, p in [-1, 1]
    return np.stack([mono * np.cos(th), mono * np.sin(th)], axis=1)


# ---------------------------------------------------------------------------------------------
# Instruments
# ---------------------------------------------------------------------------------------------

def guitar_events(st):
    """Guitar score: list of (beat position, notes in stroke order, velocity, kind, max ring seconds)."""
    meter = st['meter']
    ev = []
    last_bar = st['n_bars'] - 1
    for bar in range(st['n_bars']):
        kind = st['bar_kind'][bar]
        b0 = bar * meter
        chord = [m for m in GUITAR_CHORDS[st['bar_chords'][bar]] if m is not None]
        if kind == 'intro':
            continue                                              # tacet in the intro
        if kind == 'solo':
            i = bar - next(s['startBar'] for s in st['sections'] if s['kind'] == 'solo')
            for k in range(2 * meter):
                note = SOLO_RIFF[(k + i) % len(SOLO_RIFF)] - (12 if i % 2 else 0)
                ev.append((b0 + 0.5 * k, [note], 0.8, 'note', 0.45))
            continue
        if bar == last_bar:
            ev.append((b0, chord, 1.0, 'strum', 3.0))              # final held chord
            continue
        if kind == 'chorus':
            pattern = [(0.5 * k, 0.9 if k % 2 == 0 else 0.6, k % 2 == 0) for k in range(2 * meter)]
        else:                                                     # verse, outro
            pattern = VERSE_PATTERN[meter]
        for off, vel, down in pattern:
            ev.append((b0 + off, chord if down else chord[::-1], vel, 'strum', 1.2))
    return ev


# Multi-part fixture (`parts`): three guitars with distinct rhythms. `rhythm` (the live part) plays syncopated
# power-chord stabs with its own gaps (two verse/chorus gaps and one in the jam) and, in the break, one quiet
# held chord per bar; `strum` strums open chords sparsely (half notes in the jam) and hammers loud 8ths in the
# break; `arp` picks chord tones in quarters in the choruses and in loud 8ths in the break. So the stem resembles
# the rhythm part except in the break, as on the real song, and the jam repeats a 4-bar loop 6 times.
POWER_CHORDS = {'C': [48, 55, 60], 'G': [43, 50, 55], 'F': [41, 48, 53], 'Am': [45, 52, 57]}
ARP_NOTES = {'C': [60, 64, 67, 72], 'G': [62, 67, 71, 74], 'F': [60, 65, 69, 72], 'Am': [60, 64, 69, 72]}
PARTS_GUITAR = ('rhythm', 'strum', 'arp')
PARTS_TIMBRE = {'rhythm': dict(bright=0.6, decay=0.994, stagger=(0.006, 0.010)),
                'strum': SONG_TIMBRE,
                'arp': dict(bright=0.7, decay=0.997, stagger=(0.0, 0.0))}
RHYTHM_TACET_BARS = {10, 11, 19, 20, 21, 52, 53}
RHYTHM_PATTERN = {'verse': [0, 1.5, 2.5, 3], 'chorus': [0, 0.5, 1.5, 2, 3, 3.5], 'jam': [0, 1.5, 2.5, 3.5]}
STRUM_PATTERN = {'verse': [(0, 0.7, True), (2, 0.5, True), (3.5, 0.35, False)],
                 'chorus': [(0, 0.7, True), (1, 0.45, True), (2, 0.6, True), (3, 0.45, True)],
                 'jam': [(0, 0.6, True), (2, 0.45, True)],
                 'break': [(0.5 * k, 1.0 if k in (0, 3, 6) else 0.8, True) for k in range(8)]}
ARP_VELOCITY = {'chorus': 0.4, 'break': 0.8}


def parts_guitar_events(st):
    """Multi-part guitar score: {part: [(beat, notes, velocity, kind, max ring seconds)]} (`parts` only)."""
    meter = st['meter']
    out = {p: [] for p in PARTS_GUITAR}
    for bar in range(st['n_bars']):
        kind = st['bar_kind'][bar]
        b0 = bar * meter
        name = st['bar_chords'][bar]
        if kind == 'intro':
            continue
        if bar not in RHYTHM_TACET_BARS:
            if kind == 'break':
                out['rhythm'].append((b0, POWER_CHORDS[name], 0.45, 'strum', 1.3))
            else:
                for off in RHYTHM_PATTERN[kind]:
                    out['rhythm'].append((b0 + off, POWER_CHORDS[name], 0.8 if off == 0 else 0.65, 'strum', 0.9))
        chord = [m for m in GUITAR_CHORDS[name] if m is not None]
        for off, vel, down in STRUM_PATTERN[kind]:
            out['strum'].append((b0 + off, chord if down else chord[::-1], vel, 'strum', 0.9))
        if kind in ('chorus', 'break'):
            notes = ARP_NOTES[name]
            step = 0.5 if kind == 'break' else 1.0           # 8ths in the break, quarters in the choruses
            for k in range(int(round(meter / step))):
                out['arp'].append((b0 + step * k, [notes[k % len(notes)]], ARP_VELOCITY[kind], 'note', 0.3 if kind == 'break' else 0.5))
    return out


def render_guitar(onsets, events, timbre, frames, rng):
    """Render guitar events at the given onset times (seconds). A new stroke damps the previous one."""
    out = np.zeros(frames)
    for j, (t0, (beat, notes, vel, kind, ring)) in enumerate(zip(onsets, events)):
        nxt = onsets[j + 1] if j + 1 < len(onsets) else np.inf
        end = min(t0 + ring, nxt)
        choked = nxt < t0 + ring
        rel = 0.02 if choked else 0.03
        stagger = rng.uniform(*timbre['stagger']) if kind == 'strum' else 0.0
        for i, m in enumerate(notes):
            st = t0 + i * stagger
            n = int(round((end + rel - st) * SR))
            if n <= 0:
                continue
            s = ks_pluck(rng, midi_hz(m), n, timbre['bright'], timbre['decay']) * vel
            place(out, st, fade_out(s, int(rel * SR)))
    return out


def render_drums(st, rng, timbre=None, beats=None):
    """The kit. `timbre` (default DRUMS_TIMBRE) sets the kick's end pitch, the snare's tone and the hats'
    high-pass; `beats`, a list, collects the beat position of every hit placed."""
    tb = timbre or DRUMS_TIMBRE
    meter, tm = st['meter'], st['tm']
    out = np.zeros(st['frames'])
    hb, ha = butter(2, tb['hat_hp_hz'] / (SR / 2), btype='high')
    sb, sa = butter(2, 1200 / (SR / 2), btype='high')
    cb, ca = butter(2, 3000 / (SR / 2), btype='high')
    hit = (lambda b: beats.append(b)) if beats is not None else (lambda b: None)

    def kick(t):
        n = int(0.4 * SR)
        tt = np.arange(n) / SR
        f = tb['kick_hz'] + 75.0 * np.exp(-tt / 0.03)
        sig = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-tt / 0.15)
        sig[:88] += rng.standard_normal(88) * 0.3 * np.linspace(1, 0, 88)
        place(out, t, sig * 1.0)

    def snare(t, g=0.8):
        n = int(0.25 * SR)
        tt = np.arange(n) / SR
        noise = lfilter(sb, sa, rng.standard_normal(n)) * np.exp(-tt / 0.09)
        tone = np.sin(2 * np.pi * tb['snare_hz'] * tt) * np.exp(-tt / 0.04)
        place(out, t, g * (0.7 * noise + 0.5 * tone))

    def hat(t, g):
        n = int(0.06 * SR)
        tt = np.arange(n) / SR
        place(out, t, g * lfilter(hb, ha, rng.standard_normal(n)) * np.exp(-tt / 0.02))

    def crash(t):
        n = int(2.0 * SR)
        tt = np.arange(n) / SR
        place(out, t, 0.45 * lfilter(cb, ca, rng.standard_normal(n)) * np.exp(-tt / 0.7))

    def tom(t, f):
        n = int(0.18 * SR)
        tt = np.arange(n) / SR
        sig = np.sin(2 * np.pi * f * tt) * np.exp(-tt / 0.08) + 0.15 * rng.standard_normal(n) * np.exp(-tt / 0.02)
        place(out, t, 0.7 * sig)

    section_first = {s['startBar'] for s in st['sections']}
    section_last = {s['endBar'] - 1 for s in st['sections']}
    for bar in range(st['n_bars']):
        b0 = bar * meter
        if bar in section_first:
            crash(tm.time(b0))
            hit(b0)
        for k in range(meter):
            b = b0 + k
            if bar in section_last and k == meter - 1:            # one-beat fill: four 16th toms
                for q, f in enumerate((200.0, 170.0, 140.0, 115.0)):
                    tom(tm.time(b + 0.25 * q), f)
                    hit(b + 0.25 * q)
                continue
            if k == 0 or (meter == 4 and k == 2):
                kick(tm.time(b))
            else:
                snare(tm.time(b), 0.8 if meter == 4 else 0.55)
            hat(tm.time(b), 0.5)
            hat(tm.time(b + 0.5), 0.3)
            hit(b)
            hit(b + 0.5)
    return out


def bass_midi(pc):
    return 33 + (pc - 9) % 12                     # A1 … G#2


def render_bass(st, rng, timbre=None, beats=None):
    """Root notes (8ths in choruses, quarters elsewhere). `timbre` (default BASS_TIMBRE) sets the low-pass;
    `beats`, a list, collects the beat position of every note placed."""
    tb = timbre or BASS_TIMBRE
    meter, tm = st['meter'], st['tm']
    out = np.zeros(st['frames'])
    a = np.exp(-2 * np.pi * tb['lp_hz'] / SR)
    for bar in range(st['n_bars']):
        root, _ = CHORD_DEFS[st['bar_chords'][bar]]
        f = midi_hz(bass_midi(root))
        step = 0.5 if st['bar_kind'][bar] == 'chorus' else 1.0
        for k in range(int(round(meter / step))):
            b = bar * meter + k * step
            t0, t1 = tm.time(b), tm.time(b + step)
            n = int(round(0.9 * (t1 - t0) * SR))
            tt = np.arange(n) / SR
            sig = lfilter([1 - a], [1, -a], saw_blep(f, n))
            env = (0.6 + 0.4 * np.exp(-tt / 0.15)) * envelope_ar(n, 0.004, 0.025)
            place(out, t0, sig * env * (1.0 if k % 2 == 0 else 0.85))
            if beats is not None:
                beats.append(b)
    return out


def chord_tones(name):
    root, q = CHORD_DEFS[name]
    return root, [root, (root + (4 if q == 'maj' else 3)) % 12, (root + 7) % 12]


def render_keys(st, rng, timbre=None, beats=None):
    """One whole-bar triad per bar. `timbre` (default KEYS_TIMBRE) sets the partial count and their decay;
    `beats`, a list, collects the beat position of every chord placed."""
    tb = timbre or KEYS_TIMBRE
    d0, dk = tb['decay']
    meter, tm = st['meter'], st['tm']
    out = np.zeros(st['frames'])
    for bar in range(st['n_bars']):
        root, pcs = chord_tones(st['bar_chords'][bar])
        r = 53 + (root - 5) % 12                  # root in F3 … E4, close root-position triad
        notes = [r, r + (pcs[1] - pcs[0]) % 12, r + 7]
        t0, t1 = tm.time(bar * meter), tm.time((bar + 1) * meter)
        n = int(round((t1 - t0) * SR))
        tt = np.arange(n) / SR
        sig = np.zeros(n)
        for m in notes:
            f = midi_hz(m)
            for k in range(1, tb['partials'] + 1):    # additive partials, exponential decay
                sig += (1.0 / k ** 1.5) * np.exp(-tt * (d0 + dk * k)) * np.sin(2 * np.pi * k * f * tt + 0.7 * k)
        place(out, t0, sig * envelope_ar(n, 0.004, 0.04) / 3.0)
        if beats is not None:
            beats.append(bar * meter)
    return out


def render_vocals(st, rng, timbre=None, beats=None):
    """One sung note per beat in verses and choruses. `timbre` (default VOCALS_TIMBRE) sets the two vowels'
    formant pairs and the vibrato rate; `beats`, a list, collects the beat position of every note placed."""
    tb = timbre or VOCALS_TIMBRE
    meter, tm = st['meter'], st['tm']
    out = np.zeros(st['frames'])
    shape = [0, 1, 2, 1] if meter == 4 else [0, 1, 2]
    filters = {v: [bandpass(f, f / bw) for f, bw in fm] for v, fm in tb['vowels'].items()}
    for bar in range(st['n_bars']):
        if st['bar_kind'][bar] not in ('verse', 'chorus'):
            continue
        _, pcs = chord_tones(st['bar_chords'][bar])
        for k in range(meter):
            b = bar * meter + k
            m = 57 + (pcs[shape[k]] - 9) % 12     # A3 … G#4
            t0, t1 = tm.time(b), tm.time(b + 1)
            n = int(round(0.85 * (t1 - t0) * SR))
            tt = np.arange(n) / SR
            vib = 0.25 * np.sin(2 * np.pi * tb['vibrato_hz'] * tt) * np.clip((tt - 0.15) / 0.1, 0.0, 1.0)
            src = saw_blep(midi_hz(m) * 2.0 ** (vib / 12.0), n)
            (b1, a1), (b2, a2) = filters['ah' if k % 2 == 0 else 'oh']
            sig = lfilter(b1, a1, src) + 0.5 * lfilter(b2, a2, src)
            place(out, t0, sig * envelope_ar(n, 0.04, 0.08))
            if beats is not None:
                beats.append(b)
    return out


# ---------------------------------------------------------------------------------------------
# Live renders (follow tests)
# ---------------------------------------------------------------------------------------------

def warp_ratio(curve, x, music_end, bar8_s):
    """Live tempo / song tempo as a function of song position x (seconds). For `sine` (the `parts` fixture's
    drift) `bar8_s` is the song position where the drift starts (PARTS_DRIFT['startBar'])."""
    x = np.asarray(x, dtype=np.float64)
    if curve == 'drift':                          # 1.0 → 1.05 → 0.97, raised-cosine ramps over the song
        u = x / music_end
        return 1.0 + 0.05 * raised_cos((u - 0.10) / 0.30) - 0.08 * raised_cos((u - 0.50) / 0.35)
    if curve == 'step':                           # +10 % from the downbeat of bar 8
        return np.where(x >= bar8_s, 1.10, 1.0)
    if curve == 'orig':                           # the song's own tempo
        return np.ones_like(x)
    if curve == 'sine':                           # ±4 % sine of period 60 s after the drift start
        ph = 2.0 * np.pi * np.maximum(x - bar8_s, 0.0) / PARTS_DRIFT['periodS']
        return 1.0 + PARTS_DRIFT['amp'] * np.sin(ph)
    raise ValueError(curve)


class LiveWarp:
    """τ(x) = ∫ dx / r(x): live seconds at song position x (midpoint rule, 0.5 ms grid incl. breakpoints)."""

    def __init__(self, curve, st):
        bar8 = float(st['beats'][(PARTS_DRIFT['startBar'] if curve == 'sine' else 8) * st['meter']])
        x_end = st['duration']
        knots = sorted({0.0, x_end, bar8} if curve == 'step' else {0.0, x_end})
        xs = [np.array([0.0])]
        for a, b in zip(knots[:-1], knots[1:]):
            n = max(1, int(np.ceil((b - a) / 0.0005)))
            xs.append(np.linspace(a, b, n + 1)[1:])
        self.x = np.concatenate(xs)
        mid = 0.5 * (self.x[1:] + self.x[:-1])
        self.r_args = (curve, st['music_end'], bar8)
        self.tau = np.concatenate([[0.0], np.cumsum(np.diff(self.x) / warp_ratio(curve, mid, st['music_end'], bar8))])

    def live_time(self, x):
        return np.interp(x, self.x, self.tau)

    def song_pos(self, t):
        return np.interp(t, self.tau, self.x)

    def ratio(self, x):
        return warp_ratio(self.r_args[0], x, self.r_args[1], self.r_args[2])


def active_rms(sig, spans):
    idx = np.zeros(len(sig), dtype=bool)
    for a, b in spans:
        idx[max(0, int(a * SR)):min(len(sig), int(b * SR))] = True
    return float(np.sqrt(np.mean(np.square(sig[idx])))) if idx.any() else 0.0


def render_live(st, curve, events, song_onsets, guitar_ref_mono, seed):
    rng = seeded(seed, st['name'], 'live', curve)
    warp = LiveWarp(curve, st)
    live_dur = float(warp.live_time(st['duration']))
    frames = int(round(live_dur * SR))
    base = warp.live_time(np.asarray(song_onsets))
    jitter = np.clip(rng.normal(0.0, LIVE_JITTER_S, len(base)), -3 * LIVE_JITTER_S, 3 * LIVE_JITTER_S)
    onsets = base + jitter
    raw = render_guitar(list(onsets), events, LIVE_TIMBRE, frames, rng)
    drive = LIVE_TIMBRE['drive']
    live = np.tanh(drive * raw / (np.max(np.abs(raw)) + 1e-12)) / np.tanh(drive)
    ref_rms = active_rms(guitar_ref_mono, [(song_onsets[0], song_onsets[-1] + 1.0)])
    live_rms = active_rms(live, [(onsets[0], onsets[-1] + 1.0)])
    live *= 10 ** (LIVE_LEVEL_DB / 20) * ref_rms / live_rms
    n_t = int(np.floor(frames / SR * LIVE_FPS + 1e-9)) + 1    # t ≤ the file's duration
    t = np.arange(n_t) / LIVE_FPS
    x = warp.song_pos(t)
    truth = dict(curve=curve, fps=LIVE_FPS, entry=float(onsets[0]), durationS=frames / SR,
                 songDurationS=st['duration'],
                 t=[round(float(v), 2) for v in t], x=[round(float(v), 6) for v in x],
                 ratio=[round(float(v), 6) for v in warp.ratio(x)],
                 onsets={'t': [round(float(v), 6) for v in onsets], 'x': [round(float(v), 6) for v in song_onsets]})
    return live.astype(np.float32), truth


class LiveTempoMap:
    """The song's beat → seconds map as played live: time(b) = warp.live_time(song time of b) + a jitter drawn
    once per beat position, so a note's end and the next note's start move together. The jitter is
    N(0, LIVE_JITTER_S) clipped at 3 sigma, and no event moves before the take's start."""

    def __init__(self, tm, warp, rng):
        self.tm, self.warp, self.rng = tm, warp, rng
        self.at = {}                              # beat key → live seconds

    @staticmethod
    def key(beat):
        return int(round(float(beat) * 1024))     # score positions are multiples of 1/4 beat; no float noise

    def time(self, beat):
        k = self.key(beat)
        if k not in self.at:
            j = float(np.clip(self.rng.normal(0.0, LIVE_JITTER_S), -3 * LIVE_JITTER_S, 3 * LIVE_JITTER_S))
            self.at[k] = max(0.0, float(self.warp.live_time(self.tm.time(beat))) + j)
        return self.at[k]


LIVE_RENDER = {'drums': render_drums, 'bass': render_bass, 'keys': render_keys, 'vocals': render_vocals}


def render_live_instrument(st, curve, inst, ref_mono, seed):
    """An instrument's part re-played live (instruments round): the song's score for `inst` rendered with
    LIVE_TIMBRES[inst] at the warped tempo of `curve` with a per-event jitter, at LIVE_LEVEL_DB relative to
    `ref_mono` (the song's stem at its mix level, before panning) over the active spans. Returns mono float32
    and its truth, as render_live does, plus `instrument`; the onsets are the events' beats, once each."""
    rng = seeded(seed, st['name'], 'live', curve, inst)
    warp = LiveWarp(curve, st)
    live_dur = float(warp.live_time(st['duration']))
    frames = int(round(live_dur * SR))
    ltm = LiveTempoMap(st['tm'], warp, rng)
    timbre = LIVE_TIMBRES[inst]
    beats = []
    raw = LIVE_RENDER[inst](dict(st, tm=ltm, frames=frames), rng, timbre, beats)
    uniq = sorted({LiveTempoMap.key(b): b for b in beats}.items())
    # Song order is live order: events lie ≥ 1/4 beat apart, more than twice the largest jitter.
    onsets = np.asarray([ltm.at[k] for k, _ in uniq])
    song_onsets = np.asarray([float(st['tm'].time(b)) for _, b in uniq])
    live = raw
    if timbre.get('drive'):
        drive = timbre['drive']
        live = np.tanh(drive * raw / (np.max(np.abs(raw)) + 1e-12)) / np.tanh(drive)
    ref_rms = active_rms(ref_mono, [(song_onsets[0], song_onsets[-1] + 1.0)])
    live_rms = active_rms(live, [(onsets[0], onsets[-1] + 1.0)])
    live = live * (10 ** (LIVE_LEVEL_DB / 20) * ref_rms / live_rms)
    n_t = int(np.floor(frames / SR * LIVE_FPS + 1e-9)) + 1
    t = np.arange(n_t) / LIVE_FPS
    x = warp.song_pos(t)
    truth = dict(curve=curve, fps=LIVE_FPS, entry=float(onsets[0]), durationS=frames / SR,
                 songDurationS=st['duration'],
                 t=[round(float(v), 2) for v in t], x=[round(float(v), 6) for v in x],
                 ratio=[round(float(v), 6) for v in warp.ratio(x)],
                 onsets={'t': [round(float(v), 6) for v in onsets], 'x': [round(float(v), 6) for v in song_onsets]},
                 instrument=inst)
    return live.astype(np.float32), truth


def silent_gaps(song_onsets, rings, min_gap_s=1.0):
    """Song-time spans of at least `min_gap_s` in which a part does not sound: [ring end, next onset]."""
    gaps = []
    for k in range(len(song_onsets) - 1):
        end = min(song_onsets[k] + rings[k], song_onsets[k + 1])
        if song_onsets[k + 1] - end >= min_gap_s:
            gaps.append([round(float(end), 3), round(float(song_onsets[k + 1]), 3)])
    return gaps


def render_live_parts(st, curve, groups, ref_rms, seed, tag, extra):
    """`parts` fixture: re-play one or more guitar parts (each its own string set, so one part's stroke never
    damps another's) with the live timbre at a warped tempo; `groups` = [(events, song onsets)]. The level is
    LIVE_LEVEL_DB relative to `ref_rms` (the same parts' RMS in the song over their active span)."""
    rng = seeded(seed, st['name'], 'live', curve, tag)
    warp = LiveWarp(curve, st)
    live_dur = float(warp.live_time(st['duration']))
    frames = int(round(live_dur * SR))
    raw = np.zeros(frames)
    all_t, all_x = [], []
    for events, song_onsets in groups:
        base = warp.live_time(np.asarray(song_onsets))
        jitter = np.clip(rng.normal(0.0, LIVE_JITTER_S, len(base)), -3 * LIVE_JITTER_S, 3 * LIVE_JITTER_S)
        onsets = base + jitter
        raw += render_guitar(list(onsets), events, LIVE_TIMBRE, frames, rng)
        all_t += list(onsets)
        all_x += list(song_onsets)
    order = np.argsort(all_t, kind='stable')
    on_t, on_x = np.asarray(all_t)[order], np.asarray(all_x)[order]
    drive = LIVE_TIMBRE['drive']
    live = np.tanh(drive * raw / (np.max(np.abs(raw)) + 1e-12)) / np.tanh(drive)
    live_rms = active_rms(live, [(on_t[0], on_t[-1] + 1.0)])
    live *= 10 ** (LIVE_LEVEL_DB / 20) * ref_rms / live_rms
    n_t = int(np.floor(frames / SR * LIVE_FPS + 1e-9)) + 1
    t = np.arange(n_t) / LIVE_FPS
    x = warp.song_pos(t)
    truth = dict(curve='drift' if curve == 'sine' else curve, fps=LIVE_FPS, entry=float(on_t[0]), durationS=frames / SR,
                 songDurationS=st['duration'],
                 t=[round(float(v), 2) for v in t], x=[round(float(v), 6) for v in x],
                 ratio=[round(float(v), 6) for v in warp.ratio(x)],
                 onsets={'t': [round(float(v), 6) for v in on_t], 'x': [round(float(v), 6) for v in on_x]}, **extra)
    return live.astype(np.float32), truth


# ---------------------------------------------------------------------------------------------
# Truth files
# ---------------------------------------------------------------------------------------------

def chord_class(name):
    root, q = CHORD_DEFS[name]
    return 14 * root + CM_QUALITIES.index(q)


def chord_label(name):
    root, q = CHORD_DEFS[name]
    return PITCH_NAMES[root] if q == 'maj' else f'{PITCH_NAMES[root]}:{q}'


def analysis_version():
    """ANALYSIS_VERSION from js/contracts/constants.js (F1), so truth-analysis.json follows a version bump."""
    src = (REPO_ROOT / 'js' / 'contracts' / 'constants.js').read_text()
    m = re.search(r'export const ANALYSIS_VERSION\s*=\s*(\d+)\s*;', src)
    if not m:
        raise SystemExit('cannot find ANALYSIS_VERSION in js/contracts/constants.js')
    return int(m.group(1))


KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]


def estimate_key(beat_chords):
    """Krumhansl–Kessler key from per-beat chord classes [ANA §A4.6] → (best, second, conf)."""
    tones = {'maj': [0, 4, 7], 'min': [0, 3, 7]}
    hist = np.zeros(12)
    for c in beat_chords:
        root, q = divmod(c, 14)
        rel = tones[CM_QUALITIES[q]]
        for r in rel:
            hist[(root + r) % 12] += 1.0 / len(rel)
    scores = []
    for mode, prof in (('major', KK_MAJOR), ('minor', KK_MINOR)):
        for tonic in range(12):
            p = np.roll(np.asarray(prof), tonic)
            scores.append((float(np.corrcoef(hist, p)[0, 1]), tonic, mode))
    scores.sort(key=lambda s: (-s[0], s[2], s[1]))
    return scores[0], scores[1], scores[0][0] - scores[1][0]


def build_truth(st, seed, guitar_ev, guitar_onsets, song_id):
    meter, beats = st['meter'], st['beats']
    tm = st['tm']
    n_bars = st['n_bars']
    bars = []
    for i in range(n_bars):
        bars.append(dict(i=i, start=float(beats[i * meter]), end=float(tm.time((i + 1) * meter)),
                         firstBeat=i * meter, beatCount=meter))
    sections = [dict(i=k, startBar=s['startBar'], endBar=s['endBar'], start=bars[s['startBar']]['start'],
                     end=bars[s['endBar'] - 1]['end'], label=s['label'], group=s['group'], name=s['name'])
                for k, s in enumerate(st['sections'])]
    bpm = bpm_at(st['spec'], np.arange(st['total_beats'], dtype=np.float64))
    onset_bars = sorted({int(b // meter) for (b, *_rest) in guitar_ev})
    truth = dict(
        name=st['name'], seed=seed, songId=song_id, sampleRate=SR, frames=st['frames'], durationS=st['duration'],
        musicEndS=st['music_end'], meter=meter,
        beats=[float(v) for v in beats], downbeats=[float(beats[i * meter]) for i in range(n_bars)], bars=bars,
        tempoCurve={'beat': list(range(st['total_beats'])), 'x': [float(v) for v in beats], 'bpm': [float(v) for v in bpm]},
        sections=sections,
        chords=[dict(bar=i, root=CHORD_DEFS[c][0], q=CHORD_DEFS[c][1], label=chord_label(c)) for i, c in enumerate(st['bar_chords'])],
        guitar=dict(onsets=[float(v) for v in guitar_onsets], activeBars=onset_bars, entry=float(guitar_onsets[0])),
        stems=list(STEMS), modelStemMap=MODEL_STEM_MAP,
    )
    return truth, bars, sections, bpm


def build_truth_analysis(st, bars, sections, bpm, song_id):
    meter, beats = st['meter'], st['beats']
    n_beats = len(beats)
    a_bars = [dict(b) for b in bars]
    a_bars[-1]['end'] = st['duration']           # the tail belongs to the last bar (§4.5 validator rule)
    a_sections = [dict(s) for s in sections]
    a_sections[-1]['end'] = st['duration']
    beat_chord = [chord_class(st['bar_chords'][j // meter]) for j in range(n_beats)]
    triads = [{'root': CHORD_DEFS[st['bar_chords'][j // meter]][0], 'q': CHORD_DEFS[st['bar_chords'][j // meter]][1]} for j in range(n_beats)]
    segments = []
    for i, c in enumerate(st['bar_chords']):
        if segments and segments[-1]['label'] == chord_label(c):
            segments[-1]['end'] = a_bars[i]['end']
        else:
            segments.append(dict(start=a_bars[i]['start'], end=a_bars[i]['end'], label=chord_label(c)))
    best, second, conf = estimate_key(beat_chord)
    ibi = np.diff(beats)
    return dict(
        schema=1, version=analysis_version(), songId=song_id, durationS=st['duration'],
        inputs=dict(stemsModelId='truth', models=dict(beatthis='truth', linkseg='truth', chordmini='truth')),
        beats=[float(v) for v in beats], beatInBar=[j % meter + 1 for j in range(n_beats)], beatConf=[1] * n_beats,
        meter=meter, pickupBeats=0, bars=a_bars,
        tempo=dict(songBpm=float(60.0 / np.median(ibi)), localBpm=[float(v) for v in bpm]),
        gridFlags=dict(uncertain=False, fMeasure=1, nearBound=False, user=dict(meter=None, tempoScale=1, downbeatShift=0)),
        sections=a_sections, sectionsSource='truth', stageB='skipped',
        chords=dict(beatChord=beat_chord, beatChordConf=[1] * n_beats, beatTriad=triads, segments=segments),
        key=dict(tonic=best[1], mode=best[2], conf=round(conf, 6), alt=dict(tonic=second[1], mode=second[2])),
        jump=None, intensity=None,
    )


# ---------------------------------------------------------------------------------------------
# WAV I/O
# ---------------------------------------------------------------------------------------------

def pcm16_encode(x):
    """float → int16, round to nearest. Readers disagree on the positive scale: Chrome's decodeAudioData
    returns v / 32767 for v ≥ 0 and v / 32768 for v < 0 (measured in CfT 159), while libsndfile, scipy users
    and FFmpeg use v / 32768 throughout. Negative samples use 32768 (both agree); positive samples use the
    midpoint 32767.5, so either reader decodes the mix within 0.5 + 0.5·|x| LSB (≤ 0.95 LSB at −1 dBFS) of
    the summed stems. With one convention's scale the other would see up to 1.4 LSB."""
    q = np.where(x >= 0, np.round(x * 32767.5), np.round(x * 32768.0))
    return np.clip(q, -32768, 32767).astype(np.int16)


def pcm16_decode(v, convention):
    """int16 → float: 'chrome' (v / 32767 for v ≥ 0, v / 32768 below) or 'symmetric' (v / 32768)."""
    v = v.astype(np.float64)
    if convention == 'chrome':
        return np.where(v >= 0, v / 32767.0, v / 32768.0)
    return v / 32768.0


def wav_bytes(data, fmt):
    """Canonical RIFF/WAVE: 16-byte fmt chunk (tag 1 = PCM16, tag 3 = IEEE float32), then data."""
    data = np.atleast_2d(data.T).T if data.ndim == 1 else data
    if fmt == 'pcm16':
        tag, bits, raw = 1, 16, np.ascontiguousarray(data, dtype='<i2').tobytes()
    elif fmt == 'float32':
        tag, bits, raw = 3, 32, np.ascontiguousarray(data, dtype='<f4').tobytes()
    else:
        raise ValueError(fmt)
    ch = data.shape[1]
    block = ch * bits // 8
    return (b'RIFF' + struct.pack('<I', 36 + len(raw)) + b'WAVE'
            + b'fmt ' + struct.pack('<IHHIIHH', 16, tag, ch, SR, SR * block, block, bits)
            + b'data' + struct.pack('<I', len(raw)) + raw)


def read_wav(path):
    buf = Path(path).read_bytes()
    if buf[:4] != b'RIFF' or buf[8:12] != b'WAVE':
        raise ValueError(f'{path}: not RIFF/WAVE')
    pos, fmt, data = 12, None, None
    while pos + 8 <= len(buf):
        cid, size = buf[pos:pos + 4], struct.unpack('<I', buf[pos + 4:pos + 8])[0]
        body = buf[pos + 8:pos + 8 + size]
        if cid == b'fmt ':
            fmt = struct.unpack('<HHIIHH', body[:16])
        elif cid == b'data':
            data = body
        pos += 8 + size + (size & 1)
    tag, ch, sr, _, _, bits = fmt
    dtype = {(1, 16): '<i2', (3, 32): '<f4'}[(tag, bits)]
    return dict(tag=tag, channels=ch, sampleRate=sr, bits=bits, data=np.frombuffer(data, dtype=dtype).reshape(-1, ch), bytes=buf)


def write_file(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(payload)


def json_bytes(obj):
    return (json.dumps(obj, separators=(',', ':'), allow_nan=False) + '\n').encode()


# ---------------------------------------------------------------------------------------------
# One song
# ---------------------------------------------------------------------------------------------

def make_song(name, seed, out_dir, with_live, log):
    t_start = time.perf_counter()
    spec = SONGS[name]
    st = build_structure(name, spec)
    frames = st['frames']

    parts = None
    if spec.get('parts'):
        # Three guitar parts, each rendered on its own strings (one part never damps another), summed.
        pev = parts_guitar_events(st)
        parts = {pn: dict(events=pev[pn], onsets=[float(st['tm'].time(e[0])) for e in pev[pn]]) for pn in PARTS_GUITAR}
        for pn in PARTS_GUITAR:
            parts[pn]['mono'] = render_guitar(parts[pn]['onsets'], parts[pn]['events'], PARTS_TIMBRE[pn], frames, seeded(seed, name, 'guitar', pn))
        merged = sorted(((e, pn) for pn in PARTS_GUITAR for e in pev[pn]), key=lambda q: q[0][0])
        events = [e for e, _ in merged]
        song_onsets = [float(st['tm'].time(e[0])) for e in events]
        guitar_mono = sum(parts[pn]['mono'] for pn in PARTS_GUITAR)
    else:
        events = guitar_events(st)
        song_onsets = [float(st['tm'].time(e[0])) for e in events]
        guitar_mono = render_guitar(song_onsets, events, SONG_TIMBRE, frames, seeded(seed, name, 'guitar'))
    mono = {
        'drums': render_drums(st, seeded(seed, name, 'drums')),
        'bass': render_bass(st, seeded(seed, name, 'bass')),
        'keys': render_keys(st, seeded(seed, name, 'keys')),
        'guitar': guitar_mono,
        'vocals': render_vocals(st, seeded(seed, name, 'vocals')),
    }
    bar_span = lambda i: (float(st['tm'].time(i * st['meter'])), float(st['tm'].time((i + 1) * st['meter'])))
    active = {
        'drums': range(st['n_bars']), 'bass': range(st['n_bars']), 'keys': range(st['n_bars']),
        'guitar': sorted({int(e[0] // st['meter']) for e in events}),
        'vocals': [i for i, k in enumerate(st['bar_kind']) if k in ('verse', 'chorus')],
    }
    for k in STEMS:
        rms = active_rms(mono[k], [bar_span(i) for i in active[k]])
        if k == 'guitar' and parts:
            for pn in PARTS_GUITAR:
                parts[pn]['mono'] = parts[pn]['mono'] * (10 ** (TARGET_DB[k] / 20) / rms)
        mono[k] *= 10 ** (TARGET_DB[k] / 20) / rms
    stereo = {k: pan_stereo(mono[k], PAN[k]) for k in STEMS}
    total = sum(stereo[k] for k in STEMS)
    g = 10 ** (PEAK_DBFS / 20) / float(np.max(np.abs(total)))
    stems32 = {k: (stereo[k] * g).astype(np.float32) for k in STEMS}
    mix64 = np.zeros((frames, 2))
    for k in STEMS:
        mix64 += stems32[k].astype(np.float64)
    mix16 = pcm16_encode(mix64)

    files = {'mix.wav': wav_bytes(mix16, 'pcm16')}
    for k in STEMS:
        files[f'stems/{k}.wav'] = wav_bytes(stems32[k], 'float32')
    song_id = hashlib.sha256(files['mix.wav']).hexdigest()
    truth, bars, sections, bpm = build_truth(st, seed, events, song_onsets, song_id)
    if parts:
        truth['guitarParts'] = {pn: dict(onsets=[float(v) for v in parts[pn]['onsets']],
                                         activeBars=sorted({int(e[0] // st['meter']) for e in parts[pn]['events']}))
                                for pn in PARTS_GUITAR}
        truth['liveGuitarPart'] = PARTS_LIVE_PART
    files['truth.json'] = json_bytes(truth)
    files['truth-analysis.json'] = json_bytes(build_truth_analysis(st, bars, sections, bpm, song_id))

    if with_live and spec['live'] and parts:
        guitar_ref = mono['guitar'] * g
        whole_rms = active_rms(guitar_ref, [(song_onsets[0], song_onsets[-1] + 1.0)])
        lp = parts[PARTS_LIVE_PART]
        part_rms = active_rms(lp['mono'] * g, [(lp['onsets'][0], lp['onsets'][-1] + 1.0)])
        rings = [e[4] for e in lp['events']]
        gaps = [[0.0, round(lp['onsets'][0], 3)]] + silent_gaps(lp['onsets'], rings) + \
            [[round(min(lp['onsets'][-1] + rings[-1], st['duration']), 3), round(st['duration'], 3)]]
        for curve, fname in (('orig', 'orig'), ('sine', 'drift')):
            extra = {}
            if curve == 'sine':
                extra = dict(amp=PARTS_DRIFT['amp'], periodS=PARTS_DRIFT['periodS'],
                             driftStartS=round(float(st['beats'][PARTS_DRIFT['startBar'] * st['meter']]), 6))
            groups = [(parts[pn]['events'], parts[pn]['onsets']) for pn in PARTS_GUITAR]
            live, ltruth = render_live_parts(st, curve, groups, whole_rms, seed, 'whole', extra)
            files[f'live-guitar-{fname}.wav'] = wav_bytes(live, 'float32')
            files[f'live-truth-{fname}.json'] = json_bytes(ltruth)
            live, ltruth = render_live_parts(st, curve, [(lp['events'], lp['onsets'])], part_rms, seed, PARTS_LIVE_PART,
                                             dict(extra, part=PARTS_LIVE_PART, silentGapsS=gaps))
            files[f'live-guitar-part-{fname}.wav'] = wav_bytes(live, 'float32')
            files[f'live-truth-part-{fname}.json'] = json_bytes(ltruth)
    elif with_live and spec['live']:
        guitar_ref = mono['guitar'] * g          # the guitar source at its mix level, before panning
        for curve in ('drift', 'step'):
            live, ltruth = render_live(st, curve, events, song_onsets, guitar_ref, seed)
            files[f'live-guitar-{curve}.wav'] = wav_bytes(live, 'float32')
            files[f'live-truth-{curve}.json'] = json_bytes(ltruth)
        # The other instruments' drift takes (instruments round): their own RNG names, so nothing above changes.
        for inst in LIVE_INSTRUMENTS:
            live, ltruth = render_live_instrument(st, 'drift', inst, mono[inst] * g, seed)
            files[f'live-{inst}-drift.wav'] = wav_bytes(live, 'float32')
            files[f'live-truth-{inst}-drift.json'] = json_bytes(ltruth)

    # Write into a fresh partial directory, then swap it in, so readers never see a half-written song.
    final = out_dir / name
    part = out_dir / f'.{name}.partial'
    if part.exists():
        shutil.rmtree(part)
    for rel, payload in files.items():
        write_file(part / rel, payload)
    old = out_dir / f'.{name}.old'
    if old.exists():
        shutil.rmtree(old)
    if final.exists():
        final.rename(old)
    part.rename(final)
    if old.exists():
        shutil.rmtree(old)
    log(f'{name}: rendered and wrote {len(files)} files in {time.perf_counter() - t_start:.1f} s')
    return st


# ---------------------------------------------------------------------------------------------
# Self-check (reads everything back from disk)
# ---------------------------------------------------------------------------------------------

def nominal_duration(spec):
    """Independent duration from the tempo curve (scipy quad on 60/bpm per ramp piece) + tail."""
    from scipy.integrate import quad
    m = spec['meter']
    total_beats = sum(n for _, n, _ in spec['form']) * m
    knots = sorted({0.0, float(total_beats), *[float(b * m) for r in spec['ramps'] for b in r[:2]]})
    music = sum(quad(lambda b: 60.0 / float(bpm_at(spec, b)), a, b, epsabs=1e-12, epsrel=1e-12)[0]
                for a, b in zip(knots[:-1], knots[1:]))
    return music + TAIL_S


def self_check(name, out_dir, with_live, node):
    spec = SONGS[name]
    d = out_dir / name
    res, fails = {}, []

    def need(cond, msg):
        if not cond:
            fails.append(msg)

    mix = read_wav(d / 'mix.wav')
    need((mix['tag'], mix['channels'], mix['sampleRate'], mix['bits']) == (1, 2, SR, 16), 'mix.wav is not PCM16 stereo 44.1 kHz')
    frames = mix['data'].shape[0]
    mixf = pcm16_decode(mix['data'], 'chrome')
    acc = np.zeros_like(mixf)
    for k in STEMS:
        s = read_wav(d / 'stems' / f'{k}.wav')
        need((s['tag'], s['channels'], s['sampleRate'], s['bits']) == (3, 2, SR, 32), f'stems/{k}.wav is not float32 stereo 44.1 kHz')
        need(s['data'].shape[0] == frames, f'stems/{k}.wav has {s["data"].shape[0]} frames, mix {frames}')
        acc += s['data'].astype(np.float64)
        res[f'stemPeakDb.{k}'] = round(20 * float(np.log10(float(np.max(np.abs(s['data']))) + 1e-12)), 2)
    # max |Σ stems − mix| under both int16 decoding conventions (see pcm16_encode); the larger is reported.
    lsb_chrome = float(np.max(np.abs(acc - mixf)) / LSB)
    lsb_sym = float(np.max(np.abs(acc - pcm16_decode(mix['data'], 'symmetric'))) / LSB)
    lsb = max(lsb_chrome, lsb_sym)
    res['maxSumMinusMixLsb'] = round(lsb, 4)
    res['maxSumMinusMixLsbChromeDecode'] = round(lsb_chrome, 4)
    res['maxSumMinusMixLsbSymmetricDecode'] = round(lsb_sym, 4)
    need(lsb <= 1.0, f'max |Σ stems − mix| = {lsb:.3f} LSB > 1')
    peak_db = 20 * np.log10(np.max(np.abs(mixf)))
    res['mixPeakDbfs'] = round(float(peak_db), 3)
    need(abs(peak_db - PEAK_DBFS) < 0.01, f'mix peak {peak_db:.3f} dBFS, want {PEAK_DBFS}')

    # Independent reader: scipy.io.wavfile must parse the same samples.
    from scipy.io import wavfile
    sr2, arr2 = wavfile.read(d / 'mix.wav')
    need(sr2 == SR and np.array_equal(arr2, mix['data']), 'scipy.io.wavfile disagrees on mix.wav')
    sr3, arr3 = wavfile.read(d / 'stems' / 'guitar.wav')
    need(sr3 == SR and arr3.dtype == np.float32 and arr3.shape == (frames, 2), 'scipy.io.wavfile disagrees on stems/guitar.wav')

    dur = frames / SR
    nominal = spec['nominal_s'] if spec['nominal_s'] is not None else nominal_duration(spec)
    res['durationS'] = round(dur, 6)
    res['nominalS'] = round(nominal, 6)
    need(abs(dur - nominal) <= 0.1, f'duration {dur:.3f} s, nominal {nominal:.3f} s')
    if spec['nominal_s'] is None:
        res['specApproxS'] = SPEC_DRIFT_S
    if spec['nominal_s'] is not None:
        need(abs(nominal_duration(spec) - spec['nominal_s']) < 1e-6, 'tempo curve integral differs from the §13.3 length')

    truth = json.loads((d / 'truth.json').read_text())
    ana = json.loads((d / 'truth-analysis.json').read_text())
    need(truth['songId'] == hashlib.sha256(mix['bytes']).hexdigest() == ana['songId'], 'songId is not sha256(mix.wav)')
    need(truth['frames'] == frames and abs(ana['durationS'] - dur) < 1e-9, 'truth durations disagree with mix.wav')
    need(ana['key']['tonic'] == 0 and ana['key']['mode'] == 'major', f'key estimate {ana["key"]} is not C major')
    res['key'] = ana['key']
    # Guitar tacet before the first truth onset, and sounding right at it.
    gs = read_wav(d / 'stems' / 'guitar.wav')['data']
    nz = np.flatnonzero(np.any(gs != 0, axis=1))
    first = nz[0] / SR if len(nz) else -1
    res['guitarFirstSampleS'] = round(first, 6)
    need(abs(first - truth['guitar']['entry']) <= 1.0 / SR, f'guitar stem starts at {first:.4f} s, truth entry {truth["guitar"]["entry"]:.4f} s')
    # Vocals silent outside verses and choruses (bar-exact, the notes end at 85 % of a beat).
    vs = read_wav(d / 'stems' / 'vocals.wav')['data']
    sung = np.zeros(frames, dtype=bool)
    for s in truth['sections']:
        if s['label'] in ('verse', 'chorus'):
            sung[int(round(s['start'] * SR)):int(round(s['end'] * SR))] = True
    res['vocalsOutsideMax'] = float(np.max(np.abs(vs[~sung]))) if (~sung).any() else 0.0
    need(res['vocalsOutsideMax'] == 0.0, 'vocals sound outside verses/choruses')

    if node:
        p = subprocess.run([node, str(REPO_ROOT / 'tools' / 'validate-json.mjs'), 'analysis', str(d / 'truth-analysis.json')],
                           capture_output=True, text=True)
        res['validateJsonExit'] = p.returncode
        need(p.returncode == 0, f'validate-json.mjs analysis: {p.stderr.strip() or p.stdout.strip()}')
    else:
        res['validateJsonExit'] = 'node not found'
        need(False, 'node not found on PATH: validate-json.mjs could not check truth-analysis.json (or pass --no-check)')

    if with_live and spec['live']:
        # (file name, expected ratio span): `parts` has whole-stem and one-part takes at the song tempo and with
        # a ±4 % sine drift; the other songs have the drift and step curves.
        takes = ((('orig', (1.0, 1.0)), ('drift', (1.0 - PARTS_DRIFT['amp'], 1.0 + PARTS_DRIFT['amp'])),
                  ('part-orig', (1.0, 1.0)), ('part-drift', (1.0 - PARTS_DRIFT['amp'], 1.0 + PARTS_DRIFT['amp'])))
                 if spec.get('parts') else (('drift', (0.97, 1.05)), ('step', (1.0, 1.1))))
        for curve, want in takes:
            lt = json.loads((d / f'live-truth-{curve}.json').read_text())
            lw = read_wav(d / f'live-guitar-{curve}.wav')
            need((lw['tag'], lw['channels'], lw['sampleRate'], lw['bits']) == (3, 1, SR, 32), f'live-guitar-{curve}.wav is not mono float32')
            t, x = np.asarray(lt['t']), np.asarray(lt['x'])
            need(np.allclose(np.diff(t), 1.0 / LIVE_FPS), f'live-truth-{curve}: t is not a 100 Hz grid')
            need(np.all(np.diff(x) > 0), f'live-truth-{curve}: x is not increasing')
            fd = np.diff(x) / np.diff(t)          # ratio measured from the truth itself
            if curve == 'step':                   # drop the one interval that straddles the step
                fd = fd[np.abs(fd - 1.0) < 1e-3].tolist() + fd[np.abs(fd - 1.1) < 1e-3].tolist()
                fd = np.asarray(fd)
                need(len(fd) >= len(t) - 2, 'live-truth-step: more than one interval off the 1.0 / 1.1 ratios')
            lo, hi = float(np.min(fd)), float(np.max(fd))
            res[f'live.{curve}.ratioMin'] = round(lo, 5)
            res[f'live.{curve}.ratioMax'] = round(hi, 5)
            need(abs(lo - want[0]) < 1e-3 and abs(hi - want[1]) < 1e-3, f'live-truth-{curve}: ratios span {lo:.4f}…{hi:.4f}, want {want}')
            ldur = lw['data'].shape[0] / SR
            res[f'live.{curve}.durationS'] = round(ldur, 4)
            need(abs(ldur - lt['durationS']) < 1e-9 and ldur - 1.0 / LIVE_FPS < t[-1] <= ldur + 1e-9
                 and dur - 0.02 <= x[-1] <= dur + 1e-9, f'live-truth-{curve}: duration mismatch')
            nzl = np.flatnonzero(lw['data'][:, 0] != 0)
            res[f'live.{curve}.entryS'] = round(lt['entry'], 4)
            res[f'live.{curve}.firstSampleS'] = round(nzl[0] / SR, 4)
            need(abs(nzl[0] / SR - lt['entry']) <= 1.0 / SR, f'live-guitar-{curve}.wav starts at {nzl[0] / SR:.4f}, entry {lt["entry"]:.4f}')
            # Each live onset maps (through the truth, minus its jitter) back to its song onset.
            on_t, on_x = np.asarray(lt['onsets']['t']), np.asarray(lt['onsets']['x'])
            err = np.interp(on_t, t, x) - on_x
            res[f'live.{curve}.onsetJitterStdMs'] = round(float(np.std(err)) * 1000, 2)
            need(np.max(np.abs(err)) < 0.05, f'live-truth-{curve}: onsets do not follow the truth (max {np.max(np.abs(err)):.3f} s)')
            if curve.startswith('part-'):
                # The one-part take holds only that part's onsets, and its gaps lie between them.
                part = truth['guitarParts'][lt['part']]
                need(len(on_x) == len(part['onsets']) and np.allclose(on_x, part['onsets'], atol=1e-5),
                     f'live-truth-{curve}: onsets are not those of the {lt["part"]} part')
                res[f'live.{curve}.silentGaps'] = len(lt['silentGapsS'])
                inside = [g for g in lt['silentGapsS'] if np.any((on_x > g[0] + 1e-6) & (on_x < g[1] - 1e-6))]
                need(not inside and len(lt['silentGapsS']) >= 5, f'live-truth-{curve}: bad silentGapsS {lt["silentGapsS"]}')
        if not spec.get('parts'):
            st = build_structure(name, spec)
            for inst in LIVE_INSTRUMENTS:
                check_instrument_take(d, inst, dur, res, need, st)
    return res, fails


def score_onsets(st, inst):
    """Song times of the score's `inst` events, once per beat position, in order: the beats the song's own render
    of `inst` (its stem: default timbre, the song's tempo map) places. The RNG only shapes the sound, not the beats."""
    beats = []
    LIVE_RENDER[inst](st, np.random.default_rng(0), None, beats)
    return np.asarray([float(st['tm'].time(b)) for _, b in sorted({LiveTempoMap.key(b): b for b in beats}.items())])


def check_instrument_take(d, inst, dur, res, need, st):
    """Self-check of one instrument's drift take (live-<inst>-drift.wav and its truth); `st` is the song's
    structure (build_structure), for the score's events."""
    tag = f'live-{inst}-drift'
    lt = json.loads((d / f'live-truth-{inst}-drift.json').read_text())
    lw = read_wav(d / f'{tag}.wav')
    need((lw['tag'], lw['channels'], lw['sampleRate'], lw['bits']) == (3, 1, SR, 32), f'{tag}.wav is not mono float32')
    need(lt.get('instrument') == inst and lt.get('curve') == 'drift', f'live-truth-{inst}-drift: instrument/curve {lt.get("instrument")}/{lt.get("curve")}')
    t, x = np.asarray(lt['t']), np.asarray(lt['x'])
    need(np.allclose(np.diff(t), 1.0 / LIVE_FPS) and lt['fps'] == LIVE_FPS, f'live-truth-{inst}-drift: t is not a 100 Hz grid')
    need(np.all(np.diff(x) > 0), f'live-truth-{inst}-drift: x is not increasing')
    fd = np.diff(x) / np.diff(t)
    lo, hi = float(np.min(fd)), float(np.max(fd))
    res[f'{tag}.ratioMin'] = round(lo, 5)
    res[f'{tag}.ratioMax'] = round(hi, 5)
    need(abs(lo - 0.97) < 1e-3 and abs(hi - 1.05) < 1e-3, f'live-truth-{inst}-drift: ratios span {lo:.4f}…{hi:.4f}, want 0.97…1.05')
    ldur = lw['data'].shape[0] / SR
    res[f'{tag}.durationS'] = round(ldur, 4)
    need(abs(ldur - lt['durationS']) < 1e-9 and ldur - 1.0 / LIVE_FPS < t[-1] <= ldur + 1e-9
         and dur - 0.02 <= x[-1] <= dur + 1e-9 and abs(lt['songDurationS'] - dur) < 1e-9, f'live-truth-{inst}-drift: duration mismatch')
    # The first event is the entry, and the take is silent before it: its first sample sounds within the first
    # samples of the event (round to the nearest sample, then envelopes and filters that start at zero).
    on_t, on_x = np.asarray(lt['onsets']['t']), np.asarray(lt['onsets']['x'])
    need(len(on_t) == len(on_x) > 0 and np.all(np.diff(on_t) > 0) and np.all(np.diff(on_x) > 0),
         f'live-truth-{inst}-drift: onsets are not increasing')
    need(abs(lt['entry'] - on_t[0]) <= 5e-7, f'live-truth-{inst}-drift: entry {lt["entry"]} is not the first event {on_t[0]}')
    nzl = np.flatnonzero(lw['data'][:, 0] != 0)
    first = nzl[0] / SR if len(nzl) else -1.0
    res[f'{tag}.entryS'] = round(lt['entry'], 4)
    res[f'{tag}.firstSampleS'] = round(first, 6)
    need(-1.0 / SR <= first - lt['entry'] <= 3.0 / SR, f'{tag}.wav starts at {first:.5f}, entry {lt["entry"]:.5f}')
    # Each live onset maps (through the truth, minus its jitter) back to its song onset.
    err = np.interp(on_t, t, x) - on_x
    res[f'{tag}.onsets'] = len(on_t)
    res[f'{tag}.onsetJitterStdMs'] = round(float(np.std(err)) * 1000, 2)
    need(np.max(np.abs(err)) < 0.05, f'live-truth-{inst}-drift: onsets do not follow the truth (max {np.max(np.abs(err)):.3f} s)')
    # The onsets are the score's events for `inst`, each once: none dropped, added or moved (onsets.x is rounded to
    # 6 decimals).
    want = score_onsets(st, inst)
    need(len(on_x) == len(want) and np.allclose(on_x, want, rtol=0.0, atol=1e-6),
         f'live-truth-{inst}-drift: {len(on_x)} onsets are not the score\'s {len(want)} {inst} events')


# ---------------------------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------------------------

def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0], formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--out', default=DEFAULT_OUT, help='output root (default: $SESSION_TESTSONGS, else $S/testsongs)')
    ap.add_argument('--all', action='store_true', help='make every song (short, basic, drift, waltz, parts)')
    ap.add_argument('--song', action='append', choices=list(SONGS), help='make this song (repeatable)')
    ap.add_argument('--seed', type=int, default=1, help='random seed (default 1); same seed → byte-identical files')
    ap.add_argument('--no-live', action='store_true',
                    help='skip the live renders (the guitar takes and the bass, keys, vocals and drums drift takes)')
    ap.add_argument('--no-check', action='store_true', help='skip the self-check')
    args = ap.parse_args(argv)

    names = list(SONGS) if args.all else (args.song or [])
    if not names:
        ap.error('choose --all or at least one --song')
    names = [n for n in SONGS if n in names]
    if not args.out:
        ap.error('no output directory: pass --out, or set SESSION_TESTSONGS or S (the scratch root)')
    out_dir = Path(os.path.realpath(args.out))
    repo = Path(os.path.realpath(REPO_ROOT))
    if out_dir == repo or repo in out_dir.parents:
        ap.error(f'--out {out_dir} is inside the project directory; generated files belong in the scratch directory')
    out_dir.mkdir(parents=True, exist_ok=True)

    log = lambda msg: print(msg, flush=True)
    t0 = time.perf_counter()
    for n in names:
        make_song(n, args.seed, out_dir, not args.no_live, log)
    t_gen = time.perf_counter() - t0
    log(f'generated {len(names)} song(s) in {t_gen:.1f} s → {out_dir}')
    if args.no_check:
        return 0

    node = shutil.which('node')
    report, ok = {}, True
    for n in names:
        res, fails = self_check(n, out_dir, not args.no_live, node)
        report[n] = dict(results=res, failures=fails)
        ok = ok and not fails
        status = 'ok' if not fails else 'FAIL'
        live = ''
        if 'live.step.ratioMin' in res:
            live = (f", live drift ratio {res['live.drift.ratioMin']}–{res['live.drift.ratioMax']}"
                    f", step {res['live.step.ratioMin']}–{res['live.step.ratioMax']}")
            if all(f'live-{i}-drift.onsets' in res for i in LIVE_INSTRUMENTS):
                live += ', drift takes ' + ', '.join(f"{i} ({res[f'live-{i}-drift.onsets']} events from {res[f'live-{i}-drift.entryS']} s)"
                                                     for i in LIVE_INSTRUMENTS)
        elif 'live.part-drift.ratioMin' in res:
            live = (f", live drift ratio {res['live.drift.ratioMin']}–{res['live.drift.ratioMax']}"
                    f", one part ({PARTS_LIVE_PART}) drift {res['live.part-drift.ratioMin']}–{res['live.part-drift.ratioMax']}")
        log(f"self-check {n}: {status}: max |Σ stems − mix| = {res['maxSumMinusMixLsb']} LSB, "
            f"duration {res['durationS']:.3f} s (nominal {res['nominalS']:.3f}"
            f"{', §13.3 says ≈ %g' % res['specApproxS'] if 'specApproxS' in res else ''}), peak {res['mixPeakDbfs']} dBFS, "
            f"validate-json {res['validateJsonExit']}{live}")
        for f in fails:
            log(f'  FAIL: {f}')
    total = time.perf_counter() - t0
    report['_summary'] = dict(ok=ok, seed=args.seed, songs=names, generateS=round(t_gen, 2), totalS=round(total, 2))
    # Keep the entries of songs this run did not make (a run with --song must not drop the others' results).
    prev_path = out_dir / 'selfcheck.json'
    try:
        prev = json.loads(prev_path.read_text()) if prev_path.exists() else {}
    except ValueError:
        prev = {}
    merged = {k: v for k, v in prev.items() if k in SONGS and k not in names}
    merged.update(report)
    prev_path.write_text(json.dumps(merged, indent=1) + '\n')
    log(f"self-check {'passed' if ok else 'FAILED'}; total {total:.1f} s")
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
