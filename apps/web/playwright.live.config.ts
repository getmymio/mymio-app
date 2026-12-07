import {defineConfig} from '@playwright/test';
import base from './playwright.config';

const origin='http://127.0.0.1:3002';
process.env.MYMIO_LIVE_TEST_PREFIX='/live';
process.env.MYMIO_TEST_PACKAGED_LIVE='1';

export default defineConfig({
  ...base,
  testMatch: [
    '**/{setup-wizard,add-voice-sources,voice-live-journey,voice-import-live-target,sandbox-test-journey}.spec.ts',
    '**/{donation-webhook-connections,streamer-dashboard-journey,streamer-recovery,streamer-overlay-workflow}.spec.ts',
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
