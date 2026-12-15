import { NextRequest, NextResponse } from "next/server";
export const runtime = "nodejs";
export const maxDuration = 60;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export async function POST(request: NextRequest) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return NextResponse.json({ error: "TTS_NOT_CONFIGURED", message: "Configura OPENAI_API_KEY nelle variabili d'ambiente di Vercel." }, { status: 503 });
  let body: { text?: string; voice?: string; model?: string; speed?: number };
  try { body = await request.json(); } catch { return NextResponse.json({ error: "INVALID_JSON" }, { status: 400 }); }
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const voice = typeof body.voice === "string" ? body.voice : "alloy";
  const model = body.model === "tts-1" ? "tts-1" : "gpt-4o-mini-tts";
  const speed = typeof body.speed === "number" ? Math.min(1.5, Math.max(0.75, body.speed)) : 1;
  if (!text || text.length > 3800) return NextResponse.json({ error: "INVALID_TEXT", message: "Il testo deve contenere da 1 a 3.800 caratteri." }, { status: 400 });
  if (!["alloy","ash","ballad","coral","echo","fable","onyx","nova","sage","shimmer"].includes(voice)) return NextResponse.json({ error: "INVALID_VOICE" }, { status: 400 });
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch("https://api.openai.com/v1/audio/speech", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model, voice, input: text, speed, response_format: "mp3" }), cache: "no-store" });
      if (response.ok) { const audio = await response.arrayBuffer(); return new NextResponse(audio, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "private, no-store", "Content-Length": String(audio.byteLength) } }); }
      const detail = await response.text();
      if ((response.status === 429 || response.status >= 500) && attempt < 3) { await wait(Math.min(8000, 700 * 2 ** attempt)); continue; }
      const code = response.status === 429 ? "TTS_RATE_LIMIT" : response.status === 401 ? "TTS_AUTH_FAILED" : response.status === 413 ? "TTS_INPUT_TOO_LARGE" : "TTS_PROVIDER_ERROR";
      return NextResponse.json({ error: code, message: detail.slice(0, 500) }, { status: response.status >= 400 && response.status < 600 ? response.status : 502 });
    } catch (error) { if (attempt === 3) return NextResponse.json({ error: "TTS_NETWORK_ERROR", message: error instanceof Error ? error.message : "Errore di rete" }, { status: 502 }); await wait(700 * 2 ** attempt); }
  }
  return NextResponse.json({ error: "TTS_FAILED" }, { status: 502 });
}
