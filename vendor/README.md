# Third-Party Files

Everything under `vendor/` is third-party code that the Mixer's stem splitter loads, pinned by version and SHA-256 in versioned folders (`vendor/<library>/<version>/`). There is no package manager and no build step: each file is a byte copy of the one the author's Session project vendors from the npm tarball named below. To check the copies:

```sh
shasum -a 256 vendor/onnxruntime-web/1.31.1/* vendor/fft.js/4.0.4/*
```

## Vendored Files

| File | Version | Source | License | SHA-256 | Modification |
|---|---|---|---|---|---|
| `onnxruntime-web/1.31.1/ort.webgpu.min.mjs` | onnxruntime-web 1.31.1 | [npm tarball](https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-1.31.1.tgz) `package/dist/ort.webgpu.min.mjs` | MIT | `329cd956772397a1aedd668e911195d39afefb182f6fc14aafa4f08ac8d8f379` | none: the native WebGPU execution provider entry, Asyncify build |
| `onnxruntime-web/1.31.1/ort-wasm-simd-threaded.asyncify.mjs` | onnxruntime-web 1.31.1 | [npm tarball](https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-1.31.1.tgz) `package/dist/ort-wasm-simd-threaded.asyncify.mjs` | MIT | `59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302` | none: the Emscripten glue, which the entry imports from next to its own URL |
| `onnxruntime-web/1.31.1/LICENSE` | onnxruntime-web 1.31.1 | the copyright line of the file banners | MIT | `2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c` | added: the standard MIT text, because the tarball has no LICENSE file |
| `fft.js/4.0.4/fft.mjs` | fft.js 4.0.4 | [npm tarball](https://registry.npmjs.org/fft.js/-/fft.js-4.0.4.tgz) `package/lib/fft.js` (upstream SHA-256 `4092b92cec888377666265b724d676628d377d4d5f56b03b76d9c2c27fd061ea`) | MIT | `8d2fd1f37385f571fbc8ea7cf43f967fc9f4349ef466f7ab5ca88b3b6a32536d` | ES module shim: its one CommonJS line, `module.exports = FFT;`, became `export default FFT;` |
| `fft.js/4.0.4/LICENSE` | fft.js 4.0.4 | [npm tarball](https://registry.npmjs.org/fft.js/-/fft.js-4.0.4.tgz) `package/README.md` | MIT | `2587ff6443c524b3427871376cbf7d755bbd0512b9e8142e601f9e447c599f75` | added: the MIT text of the README's License section, because the tarball has no LICENSE file |

`ort.webgpu.min.mjs` ends with a `sourceMappingURL` comment for a map that is not vendored, so DevTools logs a harmless 404 for it while it is open.

## Fetched at Run Time

These files are not in the repository. The browser downloads them the first time someone splits a song.

### ONNX Runtime's WebAssembly Binary

`ort-wasm-simd-threaded.asyncify.wasm` from onnxruntime-web 1.31.1 is 28,747,738 bytes, over Cloudflare Pages' 25 MiB limit per asset, so it cannot be served from this site. `separation-runtime.js` fetches it from the first of these URLs that answers, with Subresource Integrity, no credentials, and no referrer, and hands the bytes to ONNX Runtime as `env.wasm.wasmBinary`:

- `https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.asyncify.wasm`
- `https://unpkg.com/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.asyncify.wasm`

Integrity: `sha256-yjGelTnNDx4pHPVgdHYBIerzllD12/hLblLAf0spROw=` (hex `ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec`). A changed copy fails the check and never runs. The two `.mjs` files above are vendored rather than fetched for the same reason: a cross-origin `import()` cannot carry integrity.

The binary also contains third-party code that upstream lists in [ThirdPartyNotices.txt](https://github.com/microsoft/onnxruntime/blob/main/ThirdPartyNotices.txt).

### The HTDemucs-6s Model

`separation-model.js` downloads `htdemucs_6s_core.onnx` (216,370,774 bytes) from [`yanivbl/stem-splitter-htdemucs-6s`](https://huggingface.co/yanivbl/stem-splitter-htdemucs-6s) on Hugging Face at revision `c418299614350c266011295e85c46dd3b3858529`, and accepts it only when its SHA-256 is `3f1faadee943cabdd749506f5e120278553889e0b4154df372a23b3f3f4fe592`. The browser keeps it in the origin private file system, under `models/`, and checks the hash again every time it loads.

The model is HTDemucs 6-stem by Simon Rouard, Francisco Massa, and Alexandre Défossez of Meta AI. The demucs code is MIT-licensed, and the ONNX repository is tagged MIT, but Meta has not stated a license for the trained weights. They are fetched at run time from Hugging Face and not redistributed here; decide on their status before relying on them beyond personal use.
