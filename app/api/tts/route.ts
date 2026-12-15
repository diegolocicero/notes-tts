import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const maxDuration = 60;

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const MODELS = ["gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts"] as const;
const VOICES = ["Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Leda", "Orus", "Aoede", "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina", "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar", "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi", "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat"];

function getRetryAfter(detail: string, header: string | null) {
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds);
  }
  try {
    const parsed = JSON.parse(detail);
    const retryInfo = parsed.error?.details?.find((item: { "@type"?: string }) => item["@type"]?.endsWith("RetryInfo"));
    const delay = parsed.retryAfter ?? parsed.retryDelay ?? retryInfo?.retryDelay;
    if (typeof delay === "number" && delay > 0) return Math.ceil(delay);
    if (typeof delay === "string") {
      const match = delay.match(/(\d+(?:\.\d+)?)s?/i);
      if (match) return Math.max(1, Math.ceil(Number(match[1])));
    }
  } catch {}
  const match = detail.match(/retry(?:\s+in)?[^0-9]{0,30}(\d+(?:\.\d+)?)\s*s/i)
    ?? detail.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  return match ? Math.max(1, Math.ceil(Number(match[1]))) : 60;
}

function getQuotaWindow(detail: string): "daily" | "minute" | "unknown" {
  if (/per.?day|requests.?per.?day|requests_per_day|daily|rpd|GenerateRequestsPerDay/i.test(detail)) return "daily";
  if (/per.?minute|requests.?per.?minute|requests_per_minute|rpm|GenerateRequestsPerMinute/i.test(detail)) return "minute";
  return "unknown";
}

function getPaceStyle(speed: number) {
  if (speed < 0.9) return `Read this as a natural Italian audiobook narration, clearly and calmly, at a slow pace (${speed.toFixed(1)}x).`;
  if (speed > 1.1) return `Read this as a natural Italian audiobook narration, clearly and fluidly, at a brisk pace (${speed.toFixed(1)}x).`;
  return "Read this as a natural Italian audiobook narration, with clear diction and a natural, steady pace.";
}

export async function POST(request: NextRequest) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return NextResponse.json({ error: "TTS_NOT_CONFIGURED", message: "Configura GEMINI_API_KEY nelle variabili d'ambiente di Vercel." }, { status: 503 });

  let body: { text?: string; voice?: string; speed?: number };
  try { body = await request.json(); }
  catch { return NextResponse.json({ error: "INVALID_JSON" }, { status: 400 }); }

  const text = typeof body.text === "string" ? body.text.trim() : "";
  const voice = typeof body.voice === "string" ? body.voice : "Kore";
  const speed = typeof body.speed === "number" ? Math.min(1.5, Math.max(0.75, body.speed)) : 1;

  if (!text || text.length > 4000) return NextResponse.json({ error: "INVALID_TEXT", message: "Il testo deve contenere da 1 a 4.000 caratteri." }, { status: 400 });
  if (!VOICES.includes(voice)) return NextResponse.json({ error: "INVALID_VOICE", message: "La voce selezionata non è supportata." }, { status: 400 });

  const rateLimits: { model: string; detail: string; retryAfter: number; quotaWindow: "daily" | "minute" | "unknown" }[] = [];
  for (const model of MODELS) {
    const payload = {
      model,
      input: [{ type: "user_input", content: [{
        type: "text",
        text,
        annotations: [{ type: "speech_metadata", style: getPaceStyle(speed) }]
      }] }],
      response_format: { type: "audio" },
      generation_config: { speech_config: [{ voice }] }
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
          method: "POST",
          headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          cache: "no-store"
        });

        if (response.ok) {
          const result = await response.json();
          const audio = result.output_audio?.data ?? result.steps
            ?.filter((step: { type?: string }) => step.type === "model_output")
            .flatMap((step: { content?: Array<{ type?: string; data?: string }> }) => step.content ?? [])
            .find((part: { type?: string; data?: string }) => part.type === "audio" && typeof part.data === "string")?.data;
          if (!audio) return NextResponse.json({ error: "TTS_EMPTY_AUDIO", message: "Gemini non ha restituito una traccia audio." }, { status: 502 });

          const buffer = Buffer.from(audio, "base64");
          return new NextResponse(buffer, { headers: {
            "Content-Type": "audio/wav",
            "Cache-Control": "private, no-store",
            "Content-Length": String(buffer.byteLength),
            "X-TTS-Model": model
          } });
        }

        const detail = await response.text();
        if (response.status === 429) {
          rateLimits.push({ model, detail: detail.slice(0, 700), retryAfter: getRetryAfter(detail, response.headers.get("retry-after")), quotaWindow: getQuotaWindow(detail) });
          break;
        }
        if (response.status >= 500 && attempt === 0) {
          await wait(900);
          continue;
        }
        const code = response.status === 401 || response.status === 403 ? "TTS_AUTH_FAILED"
          : response.status === 400 ? "TTS_INVALID_REQUEST" : "TTS_PROVIDER_ERROR";
        return NextResponse.json({ error: code, message: detail.slice(0, 500), model }, { status: response.status >= 400 && response.status < 600 ? response.status : 502 });
      } catch (error) {
        if (attempt === 1) return NextResponse.json({ error: "TTS_NETWORK_ERROR", message: error instanceof Error ? error.message : "Errore di rete", model }, { status: 502 });
        await wait(700);
      }
    }
  }

  const allDaily = rateLimits.length === MODELS.length && rateLimits.every(item => item.quotaWindow === "daily");
  const minuteLimits = rateLimits.filter(item => item.quotaWindow === "minute");
  const retryAfter = minuteLimits.length ? Math.max(...minuteLimits.map(item => item.retryAfter)) : Math.max(60, ...rateLimits.map(item => item.retryAfter));
  return NextResponse.json({
    error: "TTS_RATE_LIMIT",
    message: allDaily
      ? "Le quote giornaliere di Gemini Flash Lite TTS e Flash TTS sono esaurite."
      : "I modelli Gemini TTS disponibili hanno raggiunto il limite temporaneo di richieste.",
    model: rateLimits.map(item => item.model),
    quotaWindow: allDaily ? "daily" : minuteLimits.length ? "minute" : "unknown",
    retryAfter,
    detail: rateLimits.map(item => `${item.model}: ${item.detail}`).join("\n").slice(0, 1200)
  }, { status: 429, headers: { "Retry-After": String(retryAfter), "Cache-Control": "no-store" } });
}
