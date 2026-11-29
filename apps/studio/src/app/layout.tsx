import type { Metadata } from 'next';
import '../../../web/src/app/globals.css';
export const metadata: Metadata = { title: 'Mymio Studio', description: 'Your local video and voiceover editor. Powered by the shared Mymio Heart.', icons: { icon: '/studio/icon.svg' } };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="en"><body>{children}</body></html>; }
