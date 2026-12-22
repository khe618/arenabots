import type { Metadata } from "next";
import { Nav } from "@/components/nav";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Arenabots", template: "%s | Arenabots" },
  description: "Write a bot, watch it fight, climb the ladder.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body>
        <Nav />
        <main>{children}</main>
        <footer className="foot">Arenabots - bots fight, ratings follow.</footer>
      </body>
    </html>
  );
}
