import type { Metadata, Viewport } from "next";
import { SwRegister } from "@/components/SwRegister";
import "./globals.css";

export const metadata: Metadata = {
  title: "Krikbuzz Live — Real-Time Cricket Match Centre",
  description:
    "Mobile-first live cricket scoreboard, ball-by-ball commentary, over predictions, fan chat, and grounded AI match Q&A.",
  manifest: "/manifest.json",
};

export const viewport: Viewport = {
  themeColor: "#06130f",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="stadium-backdrop font-sans antialiased">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-[#f5b942] focus:px-3 focus:py-2 focus:text-sm focus:font-semibold focus:text-[#06130f]"
        >
          Skip to match centre
        </a>
        <SwRegister />
        {children}
      </body>
    </html>
  );
}
