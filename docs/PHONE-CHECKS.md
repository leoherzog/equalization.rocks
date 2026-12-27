# Checks with a phone in the hand

This list is for one person with an iPhone, an iPad and an Android phone. It needs no developer tools. What each step expects comes from the code and from tests on a Mac.

If there is time for only three, do steps 1 to 3. The other steps stand alone, unless one names another.

## What you need

- About 3 GB of free space on each device, and Wi-Fi: the first song downloads up to 246 MB.
- Three songs that play in a music app: two of about 4 minutes and a long one of 9 to 10 minutes, because a song over 10:00 is refused. MP3, M4A or WAV files, in the Files app of the phone.
- A second phone that can call, wired headphones, Bluetooth headphones, an instrument, and a page-turner pedal if you have one.
- A computer for steps 14 and 15.

## Which address to open

The site is https://equalization.rocks/. It shows what is published.

A version that is not live yet has an address of its own only after the settings in `AGENTS.md`, "Publishing", were made and its branch was pushed, under any name but `main`. Cloudflare then builds a preview of it, and the address of the preview, with https, stands in the Cloudflare dashboard under Workers & Pages, in the project's deployments. Send that address to the phone. On a preview address icons may be missing, which is no fault, and songs from the live site are not there, because each address has its own storage.

The dev server `tools/serve.py` is no way to a phone. It has no https, and Session Musician asks for it.

## How to write it down

Write on top: the device, its system version, the browser, the address and the date. For each step write "as expected", or what you saw instead: the exact sentence on the screen, and the numbers that the step asks for. After a fault do step 25 at once, before you close the page.

Words in **bold** are buttons and labels on the screen. In a sentence, “your song” stands for the title of your song, and your numbers will be other ones.

## The three that matter most

### 1. iPhone: import a song of 4 minutes as a guitarist

- **Do:** Open **Session Musician**, then **Songs**. The line under **Add a song** says "Your instrument: Guitar. You can change it in Settings." Choose a song of 4 minutes. At the question choose **Six stems (246 MB)** and look at the clock. Leave the phone on the table with this page open.
- **Expect:** The card says "Keep this page open." and the screen stays on. After a while the song has **Play**, and its line ends with "You can play the full mix." Later **Separate stems** counts, for a song of 4:00, from "Segment 1 of 41" up to 41, with the time that is left beside it. At the end the card goes away, **Stems** says "6 · HTDemucs", and the song has **Save as file**. The page never loads again by itself.
- **Write down:** the minutes until **Play** and until the end, how warm the phone was, and whether the card said "This takes longer now because the device is warm." If the page closed or started again: the last segment number, and the sentence in **Songs**. Expected there is "“your song”: This device ran out of memory while splitting." with **Continue with the lighter model**, and that button must bring the song to its end. If the page closes in the lighter model too, the song says "Not separated. You can play the full mix."

### 2. iPhone: a phone call while a song plays

- **Do:** Open **Play** and start the song. Note the bar under **Position**, such as "Bar 12.3". Call the iPhone, take the call, talk for ten seconds and hang up. Then press **Play**. Do it a second time, and press **Play** during the call.
- **Expect:** The band stops when the phone rings or when you answer, and it never starts again by itself. The line above the cue buttons says "Another app or a call stopped the sound. Press Play to go on." It may go away when the call is over. One press of **Play** goes on at the bar where the band stopped. **Play** during the call brings no sound and, after 3 seconds, "The device is still using the audio. End the call or the other sound, then press Play."
- **Write down:** what the sound did at the ring, at the answer and at the end, the bar before and after, and how many presses it took.

### 3. iPhone: Again and Next while the page scrolls

- **Do:** Start the song in **Play**. Flick the page so that it rolls, and tap **Next** while it still moves. Wait for the jump and do it again, ten times in all, some with a wet thumb. Then rest one finger on the page and tap **Again** with another. Then put a finger on **Next**, slide it off the button and lift it.
- **Expect:** The four buttons and **Pause** stay at the bottom of the window. Every tap counts the first time: the line above the buttons says "Next: Chorus 1, lands at bar 17" or "Again: Verse 1, lands at bar 9", with your parts and bars. The band jumps at that bar. The finger that slides off does nothing, and the page does not move with it.
- **Write down:** how many of the ten taps counted, and any tap that counted twice or moved the page.

## More on the iPhone

### 4. Silent mode and the locked screen

- **Do:** Switch the phone to silent and start a song. Lock the screen for a minute. If the lock screen has controls, press Pause there and at once Play. Do it again, and wait a minute between the two.
- **Expect:** Silent mode does not mute the band. After Pause on the lock screen the page shows the song paused at its place, and **Play** on the page always goes on. Nothing promises that Play on the lock screen works.
- **Write down:** whether the sound went on with the screen locked, and what each press on the lock screen did.

### 5. Headphones, Siri and an alarm

- **Do:** While the band plays: pull out the wired headphones; ask Siri for the time; let an alarm ring; put on Bluetooth headphones.
- **Expect:** The band may stop. It never starts again by itself, and one press of **Play** goes on at the same place. If the sound comes late afterwards, **Settings**, **Restart audio** says "The audio was restarted. If the sound is still late, close this tab and open the page in a new one."
- **Write down:** for each of the four, whether the band stopped, and whether the bar under **Position** still fits what you hear with the Bluetooth headphones.

### 6. The small model, for a singer

- **Do:** In **Settings** set **Your instrument** to **Vocals**, and under **Advanced** choose **SCNet, 4 stems (smaller download)**. Press **Save**. Add the other song of 4 minutes and choose **Four stems (13 MB)**, or 42 MB without step 1. Afterwards set both back, to **Automatic (HTDemucs, 6 stems; on the graphics processor when possible)** and your instrument.
- **Expect:** The same course as in step 1, with 45 segments for a song of 4:00, and "4 · SCNet" under **Stems**.
- **Write down:** the minutes until the end, and whether it was faster than step 1.

### 7. An import that you leave

- **Do:** Add the long song. While **Separate stems** counts, go to the Home Screen for 5 minutes and come back. Later close the tab, open the address again and go to **Songs**.
- **Expect:** After you come back the count goes on from about its last number, not from 1; "Paused in the background" may show for a moment. If the page loaded again meanwhile, and after the closed tab, the song says "Import not finished. Resume to finish it.", and **Resume** goes on from there too.
- **Write down:** the segment before and after each break, whether the page had loaded again after the 5 minutes, and the minutes for the whole song.

### 8. The song comes back

- **Do:** In **Play** pause a song in its middle with **Pause**. Use other apps for ten minutes, then return. Then throw Safari out of the app switcher and open the address again. Then open the address in a second tab as well, press **Use it here** there, and look at the first tab. Last, go to another site in the second tab and come back with Back.
- **Expect:** The song is open and paused at the same bar, or the page offers "Continue with “your song”" and that opens it there. The second tab first says "Session Musician is already open in another tab.", and after **Use it here** the first one says "Session Musician moved to another tab". After Back Session Musician is there again, if need be after one more **Use it here**.
- **Write down:** the bar before and after each time, which of the two you saw, and what the page showed after Back.

### 9. Follow mode with wired headphones

- **Do:** Open the song from step 1. In the card **Follow mode** switch on **Follow my tempo and position**, and allow the microphone. Press **I use headphones**, then **Listen**, then hold one earpiece to the microphone and press **Measure**. Press **Play** and play your part, slower and faster. Stop playing for ten seconds.
- **Expect:** The card asks one thing at a time: "Use headphones. With the speaker the device hears the band and loses you.", "Press Listen, then stay quiet for 2 seconds.", "Hold one earpiece to the microphone, then press Measure." Then **State** goes from "Listening" to "Locked on", the band follows your tempo, and it says "Waiting for you" while you are silent.
- **Write down:** the sentence if the measurement failed, **Round trip** from the card **Latency calibration** in **Test bench**, and how often **State** said "Lost you: holding tempo". Then call the phone while Follow mode runs, and write what **State** says before and after your next **Play**.

### 10. A pedal

- **Do:** Pair the pedal in the Bluetooth settings of the phone. Open **Footswitch** and press each switch once. Then use the pedal in **Play**, let it sleep, and use it again.
- **Expect:** The card **Set up a pedal** says for example "Last input: PageDown, Next" or "Last input: ArrowLeft, Again". A switch without a cue says "no cue" there, or "Play / pause" when it types Space, and **Learn** beside a cue gives it one. In **Play** each press counts once.
- **Write down:** the name and the mode of the pedal, the words after "Last input:", and whether it worked again after its sleep. If "Nothing arrived. Press the pedal's mode switch and try again." shows, try its other modes and write which one works.

### 11. Signal Chain

- **Do:** Open **Signal Chain**, choose a song, add **Reverb** and an equalizer, and play. Move the position in the player five times while it plays. Then swipe back from the left edge of the screen. Then load the page again and open **Signal Chain**.
- **Expect:** After each move the sound goes on from the new place within a second. Swiping back leads to the tab before, and the site stays open. After the reload the effects are there, with "Your effects are still here. Choose the song again."
- **Write down:** any move after which the sound was silent, late or still the old one.

### 12. The Mixer's desk

- **Do:** Open **Mixer** and load a ZIP of tracks, or the file from step 14, under **Load a session**. Press **Start**, the button with the triangle. Move two faders with two fingers at once. Rest a finger on the page and tap **Mute**. Close the tab, open the address again and go to **Mixer**.
- **Expect:** Each fader follows its own finger. **Mute** counts at the first tap. After the return **Open the last mix** brings the tracks with their faders.
- **Write down:** faders that jumped, crackling, and whether the last mix was there.

### 13. The Mixer splits a song

- **Do:** Under **Split a song into stems** choose the song of 4 minutes. If the page asks about the 216 MB model, press **Download**. At about 30% close the tab, open the address again, go to **Mixer** and press **Continue the split**.
- **Expect:** The status counts, for example "Splitting 40%", with the time that is left beside it. After the return it goes on near the number where it was, not at 0. At the end there are six tracks: Drums, Bass, Guitar, Piano, Vocals and Other. The long song is refused with "Songs up to 6 minutes long can be split."
- **Write down:** the minutes until the end, and the numbers before and after the closed tab. Before iOS 27.3 one tab can import songs or split one song, not both. After an import the Mixer says "In this version of iOS a tab cannot split a song after an import. Close this tab and open the site again.", for a second split "In this version of iOS a tab can split only once. Close this tab and open the site again.", and an import after a split ends with "Close this tab and open the site again, then press Resume." Do what the sentence says and go on.

### 14. A song file from a computer

- **Do:** Import a song on a computer. In **Songs** press **Save as file**, then **Download**. Send the file to the iPhone with AirDrop and keep it in Files. On the iPhone choose it under **Add a song**. Afterwards press **Save as file** on the iPhone, and try **Share** and **Download**.
- **Expect:** A card "Opening “your song.session.zip”" fills its bar and goes away, and **Play** works at once, with "6 · HTDemucs" and no question about a download. If the song is there already, the page asks "Replace “your song”?" The file that the iPhone saves is about as long as the first one and opens on the computer.
- **Write down:** the size of the file, the seconds it took to open, whether **Share** and **Download** both worked, and whether the saved file opened.

### 15. Other kinds of files

- **Do:** Under **Add a song** look at a voice memo, an M4A file from a computer, a large Apple Lossless file and a video. Add the first three.
- **Expect:** The video cannot be chosen. Each of the others becomes a song with its true **Length**, or one sentence says why not, such as "This iPhone or iPad could not read the file. Update iOS, or choose an MP3 or WAV file."
- **Write down:** files that could not be chosen, a **Length** that is too short, and the sentence.

### 16. A private window and Lockdown Mode

- **Do:** Open the address in a private window. Then switch on Lockdown Mode in the settings of the iPhone and open the address in a normal window. Switch it off again afterwards.
- **Expect:** The private window says "Private window" and "Session Musician stores songs on this device, and a private window does not allow that. Open the page in a normal window.", or Session Musician simply works there. In Lockdown Mode it says "Lockdown Mode is on" and names the way to switch it off for this site: "Page Menu, Website Settings, Lockdown Mode." **Signal Chain** and **Mixer** open too, but probably play nothing, because this mode switches off the audio they need.
- **Write down:** the title and the sentence, and whether the named way exists in the menu.

### 17. On the Home Screen

- **Do:** In Safari choose Share, Add to Home Screen. Open the site from its icon, add or open a song and play it. Close it in the app switcher and do it again.
- **Expect:** Session Musician starts without a message, and there is sound both times.
- **Write down:** whether the songs from Safari were there, whether the second start had sound, and whether the microphone works in Follow mode.

### 18. Storage, and a week without a visit

- **Do:** After step 1, note three numbers: **Storage used by this site** in **Songs**, and in the settings of the iPhone the size of the site under Apps, Safari, Advanced, Website Data, and the size of Safari under General, iPhone Storage. Add a song that is not in **Songs** yet, wait for its end and note the three again. Delete it with **Delete** and note them a third time. Then fill the phone, for example with a long video, until about 200 MB are free, and add that song again. When the import stops, delete another song and press **Resume**. Last, leave the site alone for eight days.
- **Expect:** After **Delete** the first two numbers are about what they were before the import. So is the third, but a copy of the file that you chose may stay in it. On the full phone the import ends with "Not enough storage. Delete a song and press Resume.", and **Resume** brings it to its end. The page warns: "Safari may delete these songs if you do not visit for a week or more. Keep the original files."
- **Write down:** the nine numbers, the size of the file that you chose, the sentence on the full phone, and whether the songs were still there after eight days.

## On the iPad

### 19. Import and play at the same time

- **Do:** Add the long song. When it has **Play**, open it and play for a minute, then stop. Look at **Songs**.
- **Expect:** While you play, **Separate stems** says "Paused while you play". After you stop it goes on from its last number, of 103 for a song of 10:00. When it is done, **Play** says "The stems are ready." and **Load them** brings them in, with the song paused at the same place. An iPad with less memory says "Paused while a song is open" instead, and **Continue the import** closes the song and goes on.
- **Write down:** the minutes until the end, and whether the count went on by itself.

### 20. On a music stand

- **Do:** Go through all views upright and sideways, on the iPad and on the iPhone, with the bars of Safari open and closed. Then set the text size of the page to 200% and look again. Open **Settings** sideways.
- **Expect:** Nothing is wider than the window. In **Play** the cue buttons with **Play** stay at the bottom, in one row on the iPad, and nothing covers them. At 200% on a phone they may stand below the song instead and scroll with the page. In **Settings** you can reach **Save**.
- **Write down:** the view, the direction, and what was cut off or covered. A picture of the screen helps.

## On the Android phone

After step 21 do steps 9 and 10 on this phone too, with its song. For step 9 use a wired headset, and a USB interface if you have one. For step 10, a pedal that sends MIDI over Bluetooth needs no pairing: under **Connect a pedal** in **Footswitch** press **Bluetooth MIDI (direct)** and choose it. **HID device** needs Android 17; before that the button is grey, with "Android can use these pedals from version 17 on." below it.

### 21. Import a song of 4 minutes in Chrome

- **Do:** As in step 1.
- **Expect:** As in step 1. With 8 GB of memory or more the report of step 25 has `"tier":"mid"`, with 4 or 6 GB `"tier":"low"`. A phone with less has `"tier":"mini"`: it says "This device does not separate songs by itself." and the song plays as one full mix.
- **Write down:** the memory of the phone, the tier, and the numbers of step 1.

### 22. A call and the media controls

- **Do:** Start a song and pull down the notifications. Press Pause, Play and Next there. Do the same on the locked screen. Then have the phone called as in step 2.
- **Expect:** The controls show the title of the song. Pause and Play work there at any time, and Next is the cue **Next**. The call ends as in step 2: paused, no sound by itself, and one press of **Play** goes on.
- **Write down:** which button did nothing, and any sound that started by itself.

### 23. Crackling

- **Do:** Play a song with six stems for three minutes and scroll in **Play** meanwhile. If "The sound crackles. Use a larger buffer?" shows, press **Use a larger buffer**. If you hear crackling without that sentence, switch on **Steadier sound, a little later** in **Settings** and press **Save**.
- **Expect:** No crackling, or none after the change. The song is then paused at its place, and a press on **Play** answers a little later than before.
- **Write down:** whether you heard crackling, whether the sentence came, and how late **Play** answers before and after.

### 24. Other browsers, and a screen reader

- **Do:** In Chrome press **Save as file** at the song of step 21, then **Download**. If this phone made no stems, copy the file of step 14 to it with a cable. Open the address in Samsung Internet and in Firefox, choose the file there under **Add a song** and play it. Then switch on TalkBack in Chrome and use **Back a bar**, **Forward a bar** and the four buttons under **Tempo**. Do the same with VoiceOver in Safari on the iPhone.
- **Expect:** Session Musician starts and plays in both browsers, in versions from 2025 or later. TalkBack and VoiceOver read each button, and each press moves the song by one bar or changes the tempo.
- **Write down:** the title and the sentence if a browser is refused, and any button that is read without its name.

## Last, on every device

### 25. Copy a report

- **Do:** Open **Settings** in Session Musician and press **Copy a report** under **This device**. Paste it below your notes.
- **Expect:** "Copied. Paste it where you describe the fault." The text begins with "Equalization Rocks!" and has the line "Isolated: true." It holds no names of songs, and nothing is sent anywhere.
- **Write down:** nothing more. If the page says "This browser did not allow the copy.", write that.
