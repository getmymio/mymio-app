import {defineConfig} from '@playwright/test';
import base from './playwright.config';

const origin='http://127.0.0.1:3001';
const entry='/studio/editor/';
process.env.MYMIO_STUDIO_TEST_ENTRY=entry;

export default defineConfig({
  ...base,
  testMatch:[
    '**/studio-clip-farm*.spec.ts',
    '**/studio-editor-recovery.spec.ts',
    '**/studio-voiceover-recovery.spec.ts',
    '**/studio-demo*.spec.ts','**/studio-speech-actions*.spec.ts','**/studio-finish*.spec.ts','**/studio-scene*.spec.ts',
    '**/studio-episode-delivery.spec.ts',
    '**/studio-{setup-return,job-recovery,narration-handoff,workflow-clarity,navigation-review,voiceover-ux,show-highlights}.spec.ts',
    '**/studio-{editor-interactions,video-editor,auto-edit,audio-tracks,speech-review,clip-discovery,publishing-ux,marker-alignment,stream-sources,obs-voice-command}.spec.ts',
  ],
  use:{...base.use,baseURL:origin},
  webServer:{
    ...base.webServer,
    command:process.platform==='win32'?'npm.cmd run dev --workspace @mymio/studio':'npm run dev --workspace @mymio/studio',
    url:origin+entry,
  },
});
