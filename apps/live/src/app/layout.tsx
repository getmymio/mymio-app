import type { Metadata } from 'next';
import '../../../web/src/app/globals.css';
export const metadata: Metadata = { title: 'Mymio Live', description: 'Your local streaming voice and chat companion. Powered by the shared Mymio Heart.', icons: { icon: '/live/icon.svg' } };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="en"><body>{children}</body></html>; }
