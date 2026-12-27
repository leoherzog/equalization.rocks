// Saves a finished song as one file and unpacks such a file (ARCHITECTURE.md §3.3, §15.13; the format is in
// js/storage/song-file.js). It lives for one file. A cancel is honoured after each block of 1 MB, and what a cancelled or
// failed op has written is gone when it answers.
//
// file/write {songId} → {path, name, bytes}
//   writes `export/<songId>.zip`.
// file/read {file} → {songId, manifest, path, files}
//   checks the file and unpacks it below `export/open`, which is emptied first. Nothing of the library is touched.

import { EVT, OP } from '../js/contracts/messages.js';
import { getFile, readJson, remove, withSync, writeJson } from '../js/storage/opfs.js';
import { copyPart, openSongFile, songFileName, writeSongFile } from '../js/storage/song-file.js';
import { songPaths } from '../js/storage/song-store.js';
import { serveRpc } from '../js/util/rpc.js';

/** @typedef {import('../js/contracts/types.js').FileWriteArgs} FileWriteArgs */
/** @typedef {import('../js/contracts/types.js').FileWriteResult} FileWriteResult */
/** @typedef {import('../js/contracts/types.js').FileReadArgs} FileReadArgs */
/** @typedef {import('../js/contracts/types.js').FileReadResult} FileReadResult */
/** @typedef {import('../js/contracts/types.js').RpcHandlerContext} RpcHandlerContext */

const EXPORT = 'export';
const UNPACKED = [EXPORT, 'open'];

/** @param {FileWriteArgs} args @param {RpcHandlerContext} ctx @returns {Promise<FileWriteResult>} */
async function write({ songId }, { signal, emit }) {
  const song = songPaths(songId);
  const path = [EXPORT, `${songId}.zip`];
  const manifest = await readJson(song.manifest);
  const analysis = await readJson(song.analysis).catch(() => null);
  try {
    const bytes = await withSync(path, { create: true }, (out) => writeSongFile({ manifest, analysis }, (file) => getFile(song.file(file)), out, {
      signal, onProgress: (value, max) => emit(EVT.FILE_PROGRESS, { value, max }),
    }));
    return { path, name: songFileName(manifest.title), bytes };
  } catch (e) {
    await remove(path);
    throw e;
  }
}

/** @param {FileReadArgs} args @param {RpcHandlerContext} ctx @returns {Promise<FileReadResult>} */
async function read({ file }, { signal, emit }) {
  const { manifest, analysis, parts } = await openSongFile(file);
  const max = parts.reduce((sum, p) => sum + p.bytes, 0);
  let value = 0;
  emit(EVT.FILE_PROGRESS, { value, max });
  await remove(UNPACKED, { recursive: true });
  try {
    for (const part of parts) {
      await withSync([...UNPACKED, ...part.file.split('/')], { create: true }, (out) => copyPart(file, part, manifest.frames, out, {
        signal, onBytes: (n) => emit(EVT.FILE_PROGRESS, { value: value += n, max }),
      }));
    }
    const analysisFile = `${manifest.analysis.dir}/analysis.json`;
    await writeJson([...UNPACKED, ...analysisFile.split('/')], analysis);
    return { songId: manifest.songId, manifest, path: UNPACKED, files: [...parts.map((p) => p.file), analysisFile] };
  } catch (e) {
    await remove(UNPACKED, { recursive: true });
    throw e;
  }
}

serveRpc(self, { [OP.FILE_WRITE]: write, [OP.FILE_READ]: read });
