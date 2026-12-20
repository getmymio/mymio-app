import { Workspace } from '@/components/workspace';

export const metadata = {
  title: 'Launchpad - Yap! by Mymio',
  description: 'Control live alerts, OBS and macros from the Mymio workspace.',
};

export default function Page() {
  return <Workspace view="launchpad" />;
}
