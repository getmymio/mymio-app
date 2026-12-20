import type { Metadata } from 'next';
import '../../../web/src/app/globals.css';
export const metadata: Metadata = { title: 'Yap! by Mymio', description: 'Your local workspace for voice cloning, spoken alerts, and AI personas.', icons: { icon: '/live/icon.svg' } };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="en"><body>{children}</body></html>; }
