import type {View} from '@/components/workspace';
import type {StreamerScene} from './streamer-story';

export type TourVisual = 'capture'|'wave'|'edit'|'route'|'queue'|'design'|'connect'|'inspect'|'timeline'|'storage'|'play'|'settings';

export type TourStep = {
  title: string;
  instruction: string;
  visual: TourVisual;
  from: string;
  to: string;
  demo?: {action:string;before:string;after:string};
  storyboard?:StreamerScene;
};

export type Tour = {
  id: string;
  title: string;
  steps: readonly [TourStep, ...TourStep[]];
};

// Read once when the user opens the guide. Several tools remember their active
// tab locally, so the visible workspace can be more specific than its URL.
export type TourContext = {
  view: View;
  voiceTab: 'library'|'import';
  advanced: boolean;
  url: URL;
  root: ParentNode;
  dialogId?: string;
  menuEntry?: WorkspaceMenu;
};

export type WorkspaceMenu = Extract<View,'voices'|'streamer'|'launchpad'|'studio'|'sandbox'|'cue-cards'|'chat-lens'|'models'|'observability'|'addons'>;
