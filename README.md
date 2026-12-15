# Notes TTS

PDF-to-audiobook web app built with Next.js, PDF.js, Google Gemini Text-to-Speech and JSZip.

## Features

- PDF upload with 25 MB / 500-page limits and PDF magic-byte validation.
- Browser-side PDF text extraction, recurring first/last-line header/footer filtering, page-number removal, Unicode and whitespace cleanup, and line-break de-hyphenation.
- Chapter detection using common chapter headings and short all-caps headings.
- Chunked neural TTS using Gemini 3.8 Flash TTS, with two concurrent requests and server-side retries for rate limits, transient provider errors, and network failures.
- Selectable Gemini prebuilt voice and narration pace.
- WAV files for each chapter, optionally combined into one complete audiobook, packaged in a ZIP with a JSON chapter manifest.
- No PDF content is stored by the server; PDF parsing and ZIP packaging happen in the browser.

## Run locally

1. Node.js 20.9+.
2. `npm install`
3. Copy `.env.example` to `.env.local` and set `GEMINI_API_KEY`.
4. `npm run dev`

Create a Gemini API key in [Google AI Studio](https://aistudio.google.com/apikey).

## Deploy on Vercel

Set `GEMINI_API_KEY` in Project Settings → Environment Variables for Production and Preview. Redeploy after adding or changing the key. Remove the old `OPENAI_API_KEY` variable if it was previously configured; this application no longer calls OpenAI.

## Architecture and deployment boundary

The web client performs PDF parsing, chapter detection, progress tracking, and ZIP packaging. The only server route, `POST /api/tts`, sends bounded text chunks to Gemini using the server-side `GEMINI_API_KEY`; the key is never exposed to the browser. Gemini returns WAV audio (24 kHz, mono, 16-bit PCM), so the client combines WAV data chunks into valid chapter and full-book WAV files.

A production-scale durable job system (persistent job records, SSE, per-user quotas, object storage, cancellation across sessions, OCR, and resumable synthesis) requires provisioning a database, queue/worker runtime, and object storage. Those services are intentionally not silently provisioned or simulated in this repository. Scanned PDFs return a clear OCR-required error. Multi-column reading order is best-effort; complex layouts, equations, tables, footnotes, and embedded code may require OCR/layout-aware extraction or manual review.

## Security notes

The API validates payload shape, voice, speed, and a 3,800-character chunk limit. The Gemini key remains server-side. Upload size, extension, MIME and PDF signature are checked in the browser; PDF.js parses with JavaScript evaluation disabled. For public production use, add authentication, per-user rate limits, provider spend controls, and a durable job backend before accepting untrusted high-volume traffic.
