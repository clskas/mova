import type { Metadata, Viewport } from "next";
import "./globals.css";
import { RetireOldPwa } from "@/components/RetireOldPwa";

export const metadata: Metadata = {
  title: "SENGA — Mobilité RDC",
  description: "Téléchargez SENGA : taxi, moto-taxi et livraisons partout en RDC, sur Android et iPhone.",
  icons: {
    icon: [{ url: "/favicon.png", sizes: "32x32", type: "image/png" }, { url: "/icon-192.png", sizes: "192x192", type: "image/png" }],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
};

export const viewport: Viewport = {
  themeColor: "#1A1A2E",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="fr">
      <body className="min-h-[100dvh] antialiased overflow-x-hidden">
        <RetireOldPwa />
        {children}
      </body>
    </html>
  );
}
