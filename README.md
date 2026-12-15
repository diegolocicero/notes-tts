# Notes TTS

PDF-to-audiobook web app built with Next.js, PDF.js, OpenAI Text-to-Speech and JSZip.

## Features

- PDF upload with 25 MB / 500-page limits and PDF magic-byte validation.
- Browser-side PDF text extraction, recurring first/last-line header/footer filtering, page-number removal, Unicode and whitespace cleanup, and line-break de-hyphenation.
- Chapter detection using common chapter headings and short all-caps headings.
- Chunked neural TTS with two concurrent requests, server-side retries for 429/5xx/network errors, configurable voice/model/speed.
- MP3 chapter files packaged into a ZIP with a JSON chapter manifest.
- No PDF content is stored by the server; PDF parsing and ZIP packaging happen in the browser.

## Run locally

1. Node.js 20.9+.
2. `npm install`
3. Copy `.env.example` to `.env.local` and set `OPENAI_API_KEY`.
4. `npm run dev`

## Deploy on Vercel

Import `diegolocicero/notes-tts` as a Next.js project and set `OPENAI_API_KEY` in Project Settings → Environment Variables for Production and Preview. Redeploy after adding the key.

## Architecture and deployment boundary

The web client performs PDF parsing, chapter detection, progress tracking, and ZIP packaging. The only server route, `POST /api/tts`, proxies bounded text chunks to OpenAI and never exposes the API key. The route retries transient provider failures with exponential backoff. This serverless-first implementation avoids pretending that Vercel Functions provide a durable worker or persistent filesystem.

A production-scale durable job system (persistent job records, SSE, per-user quotas, object storage, cancellation across sessions, OCR, FFmpeg chapter markers, and resumable synthesis) requires provisioning a database, queue/worker runtime, and object storage. Those services are intentionally not silently provisioned or simulated in this repository. Scanned PDFs return a clear OCR-required error. Multi-column reading order is best-effort; complex layouts, equations, tables, footnotes, and embedded code may require OCR/layout-aware extraction or manual review.

## Security notes

The API validates payload shape, voice, speed, and a 3,800-character chunk limit. The OpenAI key remains server-side. Upload size, extension, MIME and PDF signature are checked in the browser; PDF.js parses with JavaScript evaluation disabled. For public production use, add authentication, per-user rate limits, provider spend controls, and a durable job backend before accepting untrusted high-volume traffic.
