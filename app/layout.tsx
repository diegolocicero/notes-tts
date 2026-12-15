import type { Metadata } from "next";
import "./globals.css";
export const metadata: Metadata = { title: "Notes TTS — PDF to Audiobook", description: "Trasforma PDF e libri digitali in audiolibri con voce neurale." };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="it"><body>{children}</body></html>; }
