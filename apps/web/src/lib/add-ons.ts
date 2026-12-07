import {Clapperboard, Grid2X2, Music, Palette, Puzzle, ScanFace, Trophy} from 'lucide-react';
import {appUrl} from './application';

type ExtensionStatus = 'available' | 'bundled' | 'installing' | 'installed' | 'error';

export type Extension = {
  id: string;
  name: string;
  description: string;
  repository: string;
  website: string;
  status: ExtensionStatus;
  version: string | null;
  message: string | null;
  restart_required: boolean;
  open_available?: boolean;
  open_path: string;
};

const icons: Record<string, typeof Puzzle> = {
  'facecast-v1': ScanFace,
  'facecast-v2': Palette,
  launchpad: Grid2X2,
  studio: Clapperboard,
  trivioza: Trophy,
  akustia: Music,
};

export const addOnIcons = (id: string) => Object.hasOwn(icons, id) ? icons[id] : Puzzle;
export const addOnsHref = appUrl('live', '/addons/');

export function canOpenAddOn(extension: Extension) {
  const available = extension.open_available ?? (
    extension.status === 'bundled' || extension.status === 'installed' ||
    (extension.status === 'error' && extension.version !== null)
  );
  return available && !extension.restart_required;
}
