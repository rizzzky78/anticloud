import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import "./globals.css";
import { cn } from "@/lib/utils";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import { ThemeProvider } from "@/components/theme-provider";
import { paletteInitScript } from "@/lib/theme-palettes";
import { appOrigins } from "@/lib/env";

const roboto = {
  variable: "font-sans",
};

const geistSans = {
  variable: "font-geist-sans",
};

const geistMono = {
  variable: "font-geist-mono",
};

/**
 * The configured origin (APP_URL or a TRUSTED_ORIGINS entry) the current request arrived on.
 * Unknown hosts fall back to APP_URL: the Host header is never echoed back unvalidated.
 */
async function requestOrigin(): Promise<string> {
  const h = await headers();
  const host = (h.get("x-forwarded-host")?.split(",")[0] ?? h.get("host"))?.trim().toLowerCase();
  return appOrigins.find((o) => new URL(o).host === host) ?? appOrigins[0];
}

export async function generateMetadata(): Promise<Metadata> {
  return {
    // OG/Twitter image URLs follow the address the visitor used (APP_URL or a
    // TRUSTED_ORIGINS entry), so previews load on LAN, tailnet and tunnel alike.
    metadataBase: new URL(await requestOrigin()),
    title: "Anticloud",
    description: "Secure file management platform",
    applicationName: "Anticloud",
    openGraph: {
      type: "website",
      siteName: "Anticloud",
      title: "Anticloud",
      description: "Secure file management platform",
    },
    twitter: {
      card: "summary_large_image",
      title: "Anticloud",
      description: "Secure file management platform",
    },
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#1f1f1f" },
  ],
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Per-request CSP nonce from proxy.ts; reading headers also keeps every
  // page dynamically rendered, which nonces require.
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={cn(
        "h-full antialiased",
        geistSans.variable,
        geistMono.variable,
        roboto.variable,
        "font-sans"
      )}
    >
      <head>
        {/* Restore saved color palettes before first paint (no flash). */}
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{ __html: paletteInitScript }}
        />
      </head>
      <body className="flex min-h-dvh flex-col">
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
          nonce={nonce}
        >
          <TooltipProvider>
            {children}
            <Toaster />
          </TooltipProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
