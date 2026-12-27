# 🎚️ Equalization Rocks!

[![Equalization Rocks!](assets/og-image.png)](https://equalization.rocks/)

## What is this?

[Equalization Rocks!](https://equalization.rocks/) is an audio workbench that runs entirely in your browser, in three tabs. On the **Session Musician** tab, you pick a song, mute your own instrument and play along with the rest of the band, which can follow your tempo and take cues from a footswitch. On the **Signal Chain** tab, you load a song, stack effects between the source and your speakers, and hear each change as you drag a slider. On the **Mixer** tab, you load a multitrack recording and balance every instrument into one finished song. Playback and processing happen on your device with the [Web Audio API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API), so your audio is never uploaded.

### Session Musician

- Pick a song file (WAV, MP3, FLAC, AAC/M4A or anything else your browser decodes, up to 10 minutes) and it is split into drums, bass, guitar, keys, vocals and everything else, with HTDemucs, on your graphics processor when the browser offers WebGPU and on the CPU otherwise. Settings also offers SCNet, a smaller model with four stems
- The beats, bars, sections, chords and key are found and stored with the stems, so a song opens at once the next time
- Your instrument (guitar, bass, keys, vocals or drums) is muted and marked "your part"; mix the other stems, loop a section, start with a count-in, and change the tempo from 50% to 150% without changing the pitch
- Follow mode: the band listens to you through an audio input and follows your tempo and position, after one latency measurement, which a phone or tablet leads you through (use headphones there)
- Cues from the keyboard, the screen or a footswitch (keyboard-style, USB MIDI, Bluetooth MIDI, HID or USB pedals): Again, Next, Vamp and Out move the band at the next bar line
- Let the band improvise: it can stretch a solo you play strongly, or wait for you when you drop out, and it can play softer or dig in with your intensity
- A Test bench that measures the round-trip latency, records takes against the song and scores how well the band followed

Session Musician needs a **browser from 2025 or later**: Chrome or Edge 135, Firefox 144, Safari 26.2, or newer. It is made for a desktop computer first, and most of its testing is in Chrome. On a phone or tablet an import does one thing after the other and stops while a song plays, so keep the page open until it is done; the song already plays as one full mix, with its sections and chords, before its stems are ready, and on a device that cannot split songs it stays that way. Where something is missing, such as file storage in some private windows, the Session Musician tab says so, and the other tabs work as usual. WebGPU makes separation fast; without it, separation runs on the CPU and is slower. Only one browser tab can run Session Musician at a time; another tab can take it over.

The first import downloads the separation model (about 216 MB) and the analysis models (about 30 MB) from Hugging Face, and the ONNX Runtime engine from jsDelivr. On a phone or tablet it asks first and also offers a 13 MB model with four stems. The models stay in your browser's storage with your songs and stems. Session Musician and the Mixer can each use the copy of the HTDemucs model that the other one downloaded. Safari may delete the songs of a site that you do not visit for a week or more, so keep the original files. Your songs are never uploaded.

**Save as file** beside a finished song in Songs saves it with its stems, chords and your mix as one ZIP file, about 75 MB for each minute with six stems. Choose that file under **Add a song** in another browser, and it is ready to play at once: separate a song on a computer and play it on a phone, or keep the file as a backup. The Mixer opens the same file as a multitrack, with every track 6 dB quieter. Safari on a Mac may unpack the file after a download; it opens only as it was saved, so switch off "Open “safe” files after downloading" in Safari's settings.

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `Home` | Back to the start |
| `L` | Loop the current section on or off |
| `[` / `]` | Tempo −1% / +1% (with `Shift`: ±5%) |
| `C` | Count-in on or off |
| `M` | Mute or unmute your part |
| `F` | Follow mode on or off |
| `PageUp` / `PageDown` / `End` | Again / Next / Out |
| `V` (hold) | Vamp while held |
| `T` | Tap tempo |
| `Esc` | Cancel a learn, close a dialog |

The keys work only while the Session Musician tab is selected, and do nothing while a slider, field, checkbox or button that uses them has the focus. After a touch only a text field and an open list keep a cue key. The cue keys (`PageUp`, `PageDown`, `End`, `V` and `T`) also need an open song, or the Footswitch view showing. `L`, `C`, `M`, `F`, `[` and `]` can be switched off in Settings under Keyboard. Again, Next, Vamp and Out also have on-screen buttons.

To use a footswitch, open the Footswitch view, connect the pedal (keyboard-style pedals need nothing; MIDI, Bluetooth MIDI, HID and USB pedals use the matching Connect button), click **Learn** beside a cue and press the pedal. **Page turner** sets the arrows, `PageUp` and `PageDown` at once: right and down give Next, left and up Again. On phones and tablets these keys are set from the start. An iPhone or iPad takes only pedals that type keys. Under **Pedal action**, pick **Press** or **Long press**; Vamp offers **Hold to loop** or **Press on, press off**. Bindings are saved in your browser.

### Signal Chain

- 🎚️ A 9-band graphic EQ from 32 Hz to 16 kHz
- 🗜️ A compressor with threshold, ratio, attack, and release
- 🔁 Delay with feedback and a dry/wet mix
- ⛪ Reverb that ranges from a small closet to a cathedral
- ⚡ Soft-clip distortion with drive and mix
- 🚪 A noise gate that silences everything below its threshold
- ↔️ A stereo panner
- 🔀 Effects you can add, reorder, and remove while the song plays
- 📁 Drag-and-drop audio files of any format your browser can play
- 💾 The chain is kept in your browser for the next visit; you choose the song again

### Mixer

- 📦 Load a .zip of multitrack WAV or AIFF files, or several audio files at once
- ✂️ Split one finished song into drums, bass, guitar, piano, vocals, and everything else, then mix those stems like any session. The split runs on your graphics processor with WebGPU, or on the processor where there is none, and playback can start while the rest is still splitting.
- 🎛️ A channel strip per track with a gate, compression, three-band EQ, drive, pan, echo and reverb sends, mute, solo, a fader, and a level meter
- 🎯 Every track plays in sample-accurate sync, so drums recorded with several mics stay in phase
- ⏳ Playback can start a few seconds after loading while the rest unpacks in the background
- ⏯️ Start, Stop, and a seek bar for the whole session
- 🔊 A Master card with shared reverb and echo, a master fader, and stereo meters
- 📱 On a phone, narrow strips with the fader, mute and solo; tap a track's name for the rest
- 💾 Open the last mix again after you closed the tab, with its faders and settings

The Mixer needs Chrome 103, Firefox 114, Safari 16.4, or newer. Unpacked tracks live in your browser's storage until you load another session, so a large session can need a few gigabytes of free disk space. A private window keeps them in memory instead.

Splitting a song is fastest on a computer with WebGPU, in a current Chrome or Edge. Everywhere else it runs on the processor and takes several times as long. If you close the page during such a split, the Mixer offers to continue it. A song can be 15 minutes long on a computer, and 6 or 10 minutes on a phone or tablet. On Android devices with less than 4 GB of memory the Mixer does not split songs. The first split downloads the 216 MB stem model from Hugging Face and the ONNX Runtime engine (up to 5 MB compressed) from jsDelivr. The model stays in your browser's storage until you clear the site's data, so later splits start right away. Your song is never uploaded.

### Everywhere

- 💬 Plain-language explanations for every effect and its settings
- 🌗 Light, dark, and automatic themes
- 📱 Made for fingers on phones and tablets, where Back goes through the tabs and views

### What works on which device

**No real phone or tablet has been tried yet.** "Tested" means automated tests in Chrome on a Mac, some of them also in Firefox and in Safari's engine there. "Imitated" means tests in Chrome on a Mac with a touch screen, a window of that size, and the limits and gaps of such a device copied. "Not tried" should work, but nobody has seen it.

| | iPhone | iPad | Android | Computer |
|---|---|---|---|---|
| Session Musician: add a song and split it | imitated | not tried | imitated once, as a tablet; with less than 4 GB of memory it plays as one full mix | tested |
| Play along, loop, change the tempo, cues on the screen | imitated | only the layout and the touch controls, imitated | only the layout and Play, imitated | tested |
| Open a song that was saved as a file | imitated | not tried | not tried | tested |
| Follow mode | imitated, with a made-up player | not tried | not tried | tested, with made-up players |
| Footswitch | imitated; only pedals that type keys | not tried; only pedals that type keys | not tried | tested with imitated pedals |
| Signal Chain | not tried | not tried | imitated | tested |
| Mixer | imitated | imitated | only the media controls and two faders at once, imitated | tested |
| Mixer: split a song | imitated | not tried | imitated; not with less than 4 GB of memory | tested |

In Apple's iPhone simulator with Safari 27.2 the site opened once, complete and without a message that something is missing. No song was tried there.

If you have a phone or tablet, [docs/PHONE-CHECKS.md](docs/PHONE-CHECKS.md) lists 25 things to try and what should happen.

## Running Locally

There is no build step. Serve the folder with the dev server, which sends the cross-origin isolation headers Session Musician needs:

```sh
python3 tools/serve.py
```

Then open `http://localhost:8642/` (use `localhost`, not `127.0.0.1`). Any other static file server works for Signal Chain and the Mixer, but the Session Musician tab then says that the page is not isolated. The UI comes from a [Web Awesome Pro](https://webawesome.com/) kit loaded in `index.html`, so a fork needs its own kit in place of mine.

## Icons and Social Cards

`assets/` holds the favicon, app icons, web app manifest, and Open Graph card. The PNGs and `favicon.ico` are rendered from the glyph in `assets/favicon.svg`, so regenerate them after changing it:

```sh
uv run assets/generate.py
```

## Credits

The same credits are in the Session Musician tab, under "About and credits" (on a touch screen not beside an open song in Play). `vendor/VENDOR.md` lists every version, hash and licence.

Models, downloaded at run time from Hugging Face at pinned revisions and not redistributed here:

- The stems come from HTDemucs 6-stem by Simon Rouard, Francisco Massa, and Alexandre Défossez at Meta AI ([demucs](https://github.com/facebookresearch/demucs), code under the MIT License), in the ONNX conversions [`yanivbl/stem-splitter-htdemucs-6s`](https://huggingface.co/yanivbl/stem-splitter-htdemucs-6s) at revision `c418299` (the Mixer and Session Musician) and `kramp/htdemucs-6s-webgpu-onnx` (Session Musician; both conversions MIT). Meta has not stated a license for the weights.
- SCNet 4-stem, int8 ONNX by `audiojs/scnet`: MIT.
- Beat This! `small0` (Institute of Computational Perception, JKU Linz), ONNX export `openmirlab/beat-this-onnx`: MIT.
- ChordMini ChordNet and its CQT plan, ONNX `musetric/chordmini-onnx`: MIT.
- This application uses the LinkSeg 7-class music structure model by M. Buisson, B. McFee and S. Essid, from "Using Pairwise Link Prediction and Graph Attention Networks for Music Structure Analysis", ISMIR 2024 ([github.com/morgan76/LinkSeg](https://github.com/morgan76/LinkSeg)), in the ONNX conversion [elicwhite/linkseg-7c-onnx](https://huggingface.co/elicwhite/linkseg-7c-onnx) (revision `b15f9d9f5f68409cbd2cc0e78beb208df497c6f5`). The model is licensed under the Creative Commons Attribution 4.0 International licence ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). It is used unmodified, downloaded at run time and not redistributed.

Libraries, vendored in `vendor/`:

- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) 1.31.1, © Microsoft Corporation, MIT License, in `vendor/onnxruntime-web/`. Its WebAssembly binary is fetched at run time from jsDelivr.
- [Signalsmith Stretch](https://github.com/Signalsmith-Audio/signalsmith-stretch) 1.3.2, © Signalsmith Audio, MIT License, with seven local patches, in `vendor/signalsmith-stretch/`
- [fft.js](https://github.com/indutny/fft.js) 4.0.4, © Fedor Indutny, MIT License, in `vendor/fft.js/`

Session Musician also ports MIT code from LinkSeg-web, musetric (constant-Q transform, chord smoothing and downbeat tracker) and openmirlab's Beat This! inference; the downbeat tracker descends from madmom and the mel filterbanks restate torchaudio's (both BSD-2-Clause). `vendor/VENDOR.md` lists the commits and carries the license notices. The Foote segmentation follows msaf's design, and the jump graph takes ideas from InfiniteJukeboxAlgorithm (both MIT). Its follower restates parameters of the GPL-2 MATCH Vamp plugin but copies none of its code.

## License

The source code, Session Musician's included, is under the MIT License (MIT). Files under `vendor/` keep their own MIT licenses. `assets/favicon.svg` and the images rendered from it are Font Awesome Pro artwork, © Fonticons, Inc., used under the Font Awesome Pro license and not covered by the grant below.

Copyright © 2026 Leo Herzog

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## About Me

<a href="https://herzog.tech/" target="_blank">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://herzog.tech/signature/link-light.svg.png">
    <source media="(prefers-color-scheme: light)" srcset="https://herzog.tech/signature/link.svg.png">
    <img src="https://herzog.tech/signature/link.svg.png" width="32px">
  </picture>
</a>
<a href="https://mastodon.social/@herzog" target="_blank">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://herzog.tech/signature/mastodon-light.svg.png">
    <source media="(prefers-color-scheme: light)" srcset="https://herzog.tech/signature/mastodon.svg.png">
    <img src="https://herzog.tech/signature/mastodon.svg.png" width="32px">
  </picture>
</a>
<a href="https://github.com/leoherzog" target="_blank">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://herzog.tech/signature/github-light.svg.png">
    <source media="(prefers-color-scheme: light)" srcset="https://herzog.tech/signature/github.svg.png">
    <img src="https://herzog.tech/signature/github.svg.png" width="32px">
  </picture>
</a>
<a href="https://keybase.io/leoherzog" target="_blank">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://herzog.tech/signature/keybase-light.svg.png">
    <source media="(prefers-color-scheme: light)" srcset="https://herzog.tech/signature/keybase.svg.png">
    <img src="https://herzog.tech/signature/keybase.svg.png" width="32px">
  </picture>
</a>
<a href="https://www.linkedin.com/in/leoherzog" target="_blank">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://herzog.tech/signature/linkedin-light.svg.png">
    <source media="(prefers-color-scheme: light)" srcset="https://herzog.tech/signature/linkedin.svg.png">
    <img src="https://herzog.tech/signature/linkedin.svg.png" width="32px">
  </picture>
</a>
<a href="https://hope.edu/directory/people/herzog-leo/" target="_blank">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://herzog.tech/signature/anchor-light.svg.png">
    <source media="(prefers-color-scheme: light)" srcset="https://herzog.tech/signature/anchor.svg.png">
    <img src="https://herzog.tech/signature/anchor.svg.png" width="32px">
  </picture>
</a>
<br />
<a href="https://herzog.tech/$" target="_blank">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://herzog.tech/signature/mug-tea-saucer-solid-light.svg.png">
    <source media="(prefers-color-scheme: light)" srcset="https://herzog.tech/signature/mug-tea-saucer-solid.svg.png">
    <img src="https://herzog.tech/signature/mug-tea-saucer-solid.svg.png" alt="Buy Me A Tea" width="32px">
  </picture>
  Found this helpful? Buy me a tea!
</a>
