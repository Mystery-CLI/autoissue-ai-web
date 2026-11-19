import type { Metadata } from "next";
import "./globals.css";
export const metadata: Metadata = { title: "AutoIssue AI — Issue to PR", description: "Review open GitHub issues and approve AI-generated fixes repository by repository.", icons: { icon: "/favicon.svg", shortcut: "/favicon.svg" } };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="en"><body>{children}</body></html>; }
