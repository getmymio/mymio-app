import type { Metadata } from 'next';
import { Launchpad } from '@/components/launchpad';

export const metadata: Metadata = {
  title: 'Mymio Launchpad',
  description: 'Control alerts, OBS and your live stream from a button grid.',
  manifest: '/live/launchpad.webmanifest',
};

export default function Page() {
  return <Launchpad />;
}
