# Notes TTS

PDF-to-audiobook web app built with Next.js, PDF.js, MediaPipe Tasks Audio and Kokoro-82M.

## Features

- PDF upload with 25 MB / 500-page limits and PDF signature validation.
- Browser-side PDF text extraction, chapter detection, recurring header/footer filtering, and text cleanup.
- Local neural text-to-speech with Kokoro-82M through MediaPipe Tasks Audio.
- Italian voices: Sara (female) and Nicola (male).
- Speech-rate control.
- Audio chunks saved in IndexedDB so an interrupted generation can resume.
- Chapter audio is combined into one complete MP3 audiobook.
- No Gemini API, API key, per-request charge, daily TTS quota, or server-side audio generation.
- PDF parsing, speech synthesis, WAV assembly, and MP3 encoding run in the browser.

## First use

The first audiobook generation downloads the Kokoro model from Hugging Face (about 295 MB) and the MediaPipe WebAssembly runtime from jsDelivr. The browser caches downloaded assets where supported. Later sessions can reuse the cached model.

Synthesis runs on the user's device. The GPU delegate is selected when the browser exposes WebGPU; otherwise the CPU model is used. Device memory, CPU/GPU speed, browser support, available storage, and network availability are practical limits; there is no provider request quota.

## Run locally

1. Node.js 20.9+.
2. `npm install`
3. `npm run dev`

No `.env.local` file or Gemini API key is required.

## Deploy on Vercel

Deploy the repository normally. No TTS provider secret or Gemini environment variable is required. The TTS route has been removed; the browser loads the open-weight model directly from Hugging Face and the MediaPipe runtime from jsDelivr.

## Audio pipeline

Kokoro returns 24 kHz mono float PCM. The browser converts each chunk to WAV for resumable IndexedDB storage, combines the completed chunks, and encodes the final audiobook as a single MP3 using lamejs.

## Model and library licenses

- Kokoro-82M model: Apache License 2.0.
- MediaPipe Tasks Audio: Apache License 2.0.
- lamejs: MIT License.

The Kokoro model is fetched at runtime from [Hugging Face](https://huggingface.co/litert-community/Kokoro-82M). See the [official MediaPipe Text-to-Speech documentation](https://developers.google.com/edge/mediapipe/solutions/audio/text_to_speech) for supported voices, model details, and setup.
