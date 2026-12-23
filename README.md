# Private photo finder

A password-protected album with no browse-all page. Take a selfie, or choose a photo of yourself, and the page shows the photos you are in.

**There are no viewable photos in this repository.** Every picture, thumbnail, file name and face print was encrypted before upload.

## How it stays private

- Photos and the face index are encrypted with AES-256-GCM. The key is itself locked by a password (PBKDF2-SHA256, 600,000 rounds). Neither the key nor the password is stored here.
- Decryption, face detection and matching all run in the visitor's browser. The selfie is never uploaded, and the page's security policy blocks connections to any other site.
- Location data and other camera metadata were removed from every photo.

Anyone who has the password can open the whole album with enough technical effort, so share it only with people you trust.

## Files

| Path | What it is |
| --- | --- |
| `index.html`, `app.css`, `app.js` | The page |
| `worker.js` | Face detection and matching |
| `lock.json` | The password-locked key |
| `index.bin` | Encrypted face index and photo list |
| `p/`, `t/` | Encrypted photos and thumbnails |

## Credits

[ONNX Runtime Web](https://onnxruntime.ai) (MIT) and [fflate](https://github.com/101arrowz/fflate) (MIT). Face models from [InsightFace](https://github.com/deepinsight/insightface), whose pretrained models are for non-commercial research use only. Type: Rozha One and Anek Latin (SIL OFL).
