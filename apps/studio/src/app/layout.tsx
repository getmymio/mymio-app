import { appearanceScript } from '../../../web/src/lib/appearance';
import type { Metadata } from 'next';
import '../../../web/src/app/globals.css';
export const metadata: Metadata = { title: 'Studio · Yap! by Mymio', description: 'Your local video and voiceover editor.', icons: { icon: '/studio/icon.svg' } };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="en" suppressHydrationWarning><head><script dangerouslySetInnerHTML={{__html:appearanceScript}}/></head><body>{children}</body></html>; }
