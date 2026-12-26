import {defineConfig} from '@playwright/test';
import base from './playwright.config';

const origin='http://127.0.0.1:3002';
process.env.MYMIO_LIVE_TEST_PREFIX='/live';
process.env.MYMIO_TEST_PACKAGED_LIVE='1';

export default defineConfig({
  ...base,
  testMatch: [
    '**/production-handoff.spec.ts',
    '**/workspace-appearance.spec.ts',
    '**/{setup-wizard,add-voice-sources,voice-live-journey,voice-import-live-target,sandbox-test-journey,greenroom-rehearsal,cue-cards,chat-lens,fish-drama3,review-voice-audition,revoice}.spec.ts',
    '**/{donation-webhook-connections,streamer-dashboard-journey,streamer-recovery,streamer-overlay-workflow}.spec.ts',
    '**/guest-and-broadcast-outputs.spec.ts',
    '**/broadcast-schedule.spec.ts',
    '**/broadcast-operator-journey.spec.ts',
    '**/guest-iso.spec.ts',
    '**/production-show-tools.spec.ts',
    '**/on-air-tools.spec.ts',
    '**/live-interactions.spec.ts',
    '**/live-production-workflows.spec.ts',
    '**/obs-audio-mixer.spec.ts',
    '**/{overlay-draft-recovery,overlay-publication-ux,generation-queue-workspace,live-generation-queue}.spec.ts',
    '**/{heart-origin.unit,extensions-settings}.spec.ts',
    '**/{launchpad-presets,launchpad-quick-controls,streamer-facecast-tab,facecast-*}.spec.ts',
  ],
  use:{...base.use,baseURL:origin},
  webServer:{
    ...base.webServer,
    command:process.platform==='win32'?'npm.cmd run dev --workspace @mymio/live':'npm run dev --workspace @mymio/live',
    url:origin+'/live/',
  },
});
