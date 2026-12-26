#!/usr/bin/env python3
"""Apply Session's seven-hunk patch (ARCHITECTURE.md section 7.9) to SignalsmithStretch.mjs.

Patched source: signalsmith-stretch 1.3.2, file SignalsmithStretch.mjs from the npm tarball
(byte-identical to GitHub Signalsmith-Audio/signalsmith-stretch
@ 222093b4cc13ddb4d07c826bc3c1559326091731, web/release/SignalsmithStretch.mjs),
MIT License, Copyright (c) 2022 Geraint Luff / Signalsmith Audio Ltd.
The `old`/`new` strings below quote and modify lines of that file.

Hunks:
  1. schedule(): replace only segments at or after the new segment's `output`, so several
     future segments can be queued (the upstream code keyed on an undocumented
     `outputTime` field that defaults to currentTime, deleting every pending segment).
  2. schedule(): trim only segments already in the past, measured with currentTime.
     (Hunks 1 and 2 are the runtime-libs research file's section 2.4 fix, verbatim.)
  3. method replies: never put a SharedArrayBuffer in a postMessage transfer list, so
     dropBuffers() on SAB-backed chunks replies instead of throwing DataCloneError.
  4. process() read loop: advance `inputSamples` and jump `audioSamples` to the chunk end,
     so a read window spanning two addBuffers() chunks no longer throws RangeError.
  5. process() clock: the worklet scope's currentTime repeats the previous quantum's value
     while the main thread holds the graph lock (probed in Chromium 159), which moved the read
     window back one quantum for that block. process() keeps the predicted frame of its next
     call and uses it when the scope's reading is behind it (the capture-processor.js method).
  6. method replies again (it edits the line of hunk 3): a page without cross-origin isolation
     has no SharedArrayBuffer, so naming it there threw ReferenceError and dropBuffers() never replied.
  7. process() read loop: scale int16 chunks to the float32 values of js/storage/pcm-file.js
     (2/32767 is its PCM_SCALE), so the stems can stay in memory as int16.

Usage:
  python3 -I tools/patch-stretch.py <upstream SignalsmithStretch.mjs> <output path>

Checks (each failure exits with status 1 and writes nothing):
  - the input's SHA-256 equals INPUT_SHA256;
  - every hunk's `old` text occurs exactly once in the text that the hunks before it leave;
  - the output's SHA-256 equals OUTPUT_SHA256.
Run it with `python3 -I`: the input is downloaded data.
"""

import hashlib
import os
import sys

INPUT_SHA256 = '97530b11d5bc01015af4cde40d6aa55ff10c40aa1294ca4c8c5762027d517a46'
OUTPUT_SHA256 = 'db2a2576ab611569ac1edb9285b40dd28ccbe27185d3ac70bbfa01b95432da8f'
MARKER = 'PATCH(session)'

HUNKS = [
    (
        'hunk 1 (schedule: replace only segments at or after objIn.output)',
        "\t\t\t\t\tlet outputTime = ('outputTime' in objIn) ? objIn.outputTime : currentTime;\n"
        "\n"
        "\t\t\t\t\tlet latestSegment = this.timeMap[this.timeMap.length - 1];\n"
        "\t\t\t\t\twhile (this.timeMap.length && this.timeMap[this.timeMap.length - 1].output >= outputTime) {\n"
        "\t\t\t\t\t\tlatestSegment = this.timeMap.pop();\n"
        "\t\t\t\t\t}\n",
        "\t\t\t\t\t// PATCH(session): only replace segments at/after this one, so several future segments can be queued\n"
        "\t\t\t\t\tlet outputTime = ('output' in objIn) ? objIn.output : currentTime;\n"
        "\t\t\t\t\twhile (this.timeMap.length > 1 && this.timeMap[this.timeMap.length - 1].output >= outputTime) {\n"
        "\t\t\t\t\t\tthis.timeMap.pop();\n"
        "\t\t\t\t\t}\n"
        "\t\t\t\t\tlet latestSegment = this.timeMap[this.timeMap.length - 1];\n",
    ),
    (
        'hunk 2 (schedule: drop only segments already in the past)',
        "\t\t\t\t\twhile (this.timeMap.length > 1 && this.timeMap[1].output <= outputTime) {\n"
        "\t\t\t\t\t\tthis.timeMap.shift();\n"
        "\t\t\t\t\t\tcurrentMapSegment = this.timeMap[0];\n"
        "\t\t\t\t\t}\n"
        "\t\t\t\t\tlet rate = (currentMapSegment.active ? currentMapSegment.rate : 0);\n"
        "\t\t\t\t\tlet inputTime = currentMapSegment.input + (outputTime - currentMapSegment.output)*rate;",
        "\t\t\t\t\twhile (this.timeMap.length > 1 && this.timeMap[1].output <= currentTime) { // PATCH(session): drop only segments already in the past\n"
        "\t\t\t\t\t\tthis.timeMap.shift();\n"
        "\t\t\t\t\t\tcurrentMapSegment = this.timeMap[0];\n"
        "\t\t\t\t\t}\n"
        "\t\t\t\t\tlet rate = (currentMapSegment.active ? currentMapSegment.rate : 0);\n"
        "\t\t\t\t\tlet inputTime = currentMapSegment.input + (currentTime - currentMapSegment.output)*rate;",
    ),
    (
        'hunk 3 (method replies: never transfer a SharedArrayBuffer)',
        "\t\t\t\t\t\tthis.port.postMessage([messageId, result.value], result.transfer);",
        "\t\t\t\t\t\tthis.port.postMessage([messageId, result.value], result.transfer.filter(b => !(b instanceof SharedArrayBuffer))); // PATCH(session): SABs cannot be transferred",
    ),
    (
        'hunk 4 (process: read loop advances across addBuffers chunks)',
        "\t\t\t\t\t\taudioSamples += count;\n"
        "\t\t\t\t\t\tblockSamples += count;",
        "\t\t\t\t\t\tinputSamples += count; // PATCH(session): advance across addBuffers chunks\n"
        "\t\t\t\t\t\taudioSamples = bufferEnd;\n"
        "\t\t\t\t\t\tblockSamples += count;",
    ),
    (
        'hunk 5 (process: a validated frame clock instead of a stale currentTime)',
        "\t\t\tlet outputTime = currentTime + this.outputLatencySeconds;\n",
        "\t\t\t// PATCH(session): currentTime repeats the previous quantum's value while the main thread holds the graph lock; use the predicted frame then\n"
        "\t\t\tlet clockFrame = Math.round(currentTime*sampleRate);\n"
        "\t\t\tif (this.sessionNextFrame !== undefined && clockFrame < this.sessionNextFrame) clockFrame = this.sessionNextFrame;\n"
        "\t\t\tthis.sessionNextFrame = clockFrame + outputList[0][0].length;\n"
        "\t\t\tlet outputTime = clockFrame/sampleRate + this.outputLatencySeconds;\n",
    ),
    (
        'hunk 6 (method replies: SharedArrayBuffer may not exist)',
        "result.transfer.filter(b => !(b instanceof SharedArrayBuffer))",
        "result.transfer.filter(b => !(/* PATCH(session): absent without isolation */ typeof SharedArrayBuffer !== 'undefined' && b instanceof SharedArrayBuffer))",
    ),
    (
        'hunk 7 (process: int16 chunks)',
        "\t\t\t\t\t\t\tbuffer.subarray(blockSamples).set(channelBuffer.subarray(startIndex, startIndex + count));\n",
        "\t\t\t\t\t\t\tbuffer.subarray(blockSamples).set(channelBuffer.subarray(startIndex, startIndex + count));\n"
        "\t\t\t\t\t\t\t// PATCH(session): int16 chunks, scaled as PCM_SCALE in js/storage/pcm-file.js\n"
        "\t\t\t\t\t\t\tif (channelBuffer instanceof Int16Array) for (let i = blockSamples, e = blockSamples + count; i < e; ++i) buffer[i] *= 2 / 32767;\n",
    ),
]


class PatchError(Exception):
    pass


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def apply_hunks(text):
    """Apply every hunk to `text` (str). Raises PatchError unless each `old` occurs exactly once."""
    for name, old, new in HUNKS:
        n = text.count(old)
        if n != 1:
            raise PatchError(f'{name}: old text matched {n} times, expected exactly 1')
        text = text.replace(old, new, 1)
    return text


def patch_bytes(data):
    """Check the input hash, apply the hunks, check the output hash; return the patched bytes."""
    got = sha256_hex(data)
    if got != INPUT_SHA256:
        raise PatchError(f'input SHA-256 mismatch: got {got}, expected {INPUT_SHA256}')
    out = apply_hunks(data.decode('utf-8')).encode('utf-8')
    markers = out.decode('utf-8').count(MARKER)
    if markers != len(HUNKS):
        raise PatchError(f'output has {markers} {MARKER} markers, expected {len(HUNKS)}')
    got = sha256_hex(out)
    if got != OUTPUT_SHA256:
        raise PatchError(f'output SHA-256 mismatch: got {got}, expected {OUTPUT_SHA256}')
    return out


def main(argv):
    if len(argv) != 3:
        sys.stderr.write('usage: python3 -I tools/patch-stretch.py <upstream SignalsmithStretch.mjs> <output path>\n')
        return 2
    src, dst = argv[1], argv[2]
    with open(src, 'rb') as f:
        data = f.read()
    try:
        out = patch_bytes(data)
    except PatchError as e:
        sys.stderr.write(f'patch-stretch: {e}\n')
        return 1
    tmp = dst + '.tmp'
    with open(tmp, 'wb') as f:
        f.write(out)
    os.replace(tmp, dst)
    sys.stdout.write(f'patch-stretch: {len(HUNKS)} hunks applied, {dst} sha256 {OUTPUT_SHA256}\n')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
