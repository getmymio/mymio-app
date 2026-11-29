import type { Metadata } from 'next';
import './globals.css';
export const metadata: Metadata = { title: 'Mymio — A little voice. Endless possibility.', description: 'Your local voice production workspace. Create, edit, and go live with Mymio.', icons: { icon: '/icon.svg' } };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="en"><body>{children}</body></html>; }
