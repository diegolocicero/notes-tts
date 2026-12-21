import { del } from "@vercel/blob";
import { NextResponse } from "next/server";

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { url?: string };
    if (!body.url) return NextResponse.json({ error: "URL mancante." }, { status: 400 });

    const url = new URL(body.url);
    if (
      url.protocol !== "https:" ||
      !url.hostname.endsWith(".public.blob.vercel-storage.com") ||
      !url.pathname.startsWith("/videos/")
    ) {
      return NextResponse.json({ error: "File video non valido." }, { status: 400 });
    }

    await del(body.url);
    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Eliminazione non riuscita." },
      { status: 400 },
    );
  }
}
