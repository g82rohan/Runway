# Vendored libraries

Third-party code the site serves itself, so no outside server can change what runs in the page.
Each file is the unmodified published file; to update one, replace it and the hash below.

| File | Package | Licence | SHA-256 |
| --- | --- | --- | --- |
| `preact-htm-3.1.1.module.js` | `htm@3.1.1`, `preact/standalone.module.js` (Preact + htm) | MIT (Preact), Apache 2.0 (htm) | `72284e8e9079c87817145df1110f74e8a2aa040b2fc384922e18dfcb46fc1fd7` |
| `transformers-3.8.1.min.js` | `@huggingface/transformers@3.8.1`, `dist/transformers.min.js` | Apache 2.0 | `aa5002b70e789798da263f5f99c62bd3e8fcd0c119258a493c40c180648365fa` |

Both were downloaded from cdn.jsdelivr.net and matched the same files on unpkg.com byte for byte.

The speech engine (`ort-wasm-simd-threaded.jsep.wasm`, 21 MB) is not kept here. It loads from
jsDelivr and `public/js/engine.js` refuses to run it unless its SHA-256 matches.
