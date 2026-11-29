import { test, expect } from '@playwright/test';
import { mockHeart, HEART } from './heart-fixture';

test('video delivery requires voiceover, validates cuts, and downloads the finished MP4', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.goto('/studio/');
  const panel = page.getByRole('region', { name: 'Video and voiceover export' });
  await expect(panel.getByRole('button', { name: 'Export voiceover video', exact: true })).toBeDisabled();
  await expect(page.getByRole('navigation',{name:'Project workflow',exact:true}).getByRole('button',{name:/Add a video/})).toBeEnabled();
  await page.locator('input[type=file][accept="video/mp4,video/webm"]').setInputFiles({ name: 'original.mp4', mimeType: 'video/mp4', buffer: Buffer.from('local-video-test') });
  await expect(page.locator('.studio-imported-video')).toContainText('original.mp4');
  await page.getByRole('button', { name: 'Compile timeline', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Export voiceover video', exact: true })).toBeEnabled();
  await panel.getByRole('spinbutton', { name: 'Clip start (seconds)' }).fill('3');
  await panel.getByRole('spinbutton', { name: 'Clip end (seconds)' }).fill('1');
  await expect(panel.getByRole('button', { name: 'Export voiceover video', exact: true })).toBeDisabled();
  await expect(panel.getByRole('spinbutton', { name: 'Clip end (seconds)' })).toHaveAttribute('aria-invalid','true');
  await expect(panel.getByRole('status').filter({hasText:'Enter a clip end after its start'})).toBeVisible();
  await panel.getByRole('spinbutton', { name: 'Clip end (seconds)' }).fill('7');
  await panel.getByRole('checkbox', { name: 'Burn subtitles into video' }).check();
  let payload = '';
  let requestId='';
  await page.route(`${HEART}/api/studio/export`, async route => {
    payload = route.request().postDataBuffer()?.toString() ?? '';
    requestId=payload.match(/name="request_id"\r\n\r\n([a-f0-9]{32})/)?.[1]??'';expect(requestId).toHaveLength(32);
    await route.fulfill({ status: 202, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ id: 'video-job', kind: 'video_export',request_id:requestId, status: 'running', message: 'Encoding your video.', progress: null, result: null }) });
  });
  await page.route(`${HEART}/api/jobs/video-job`, route => route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ id: 'video-job', kind: 'video_export',request_id:requestId, status: 'complete', message: 'Your voiceover video is ready.', progress: 1, result: { video_url: '/api/studio/exports/video-job' } }) }));
  await page.route(`${HEART}/api/studio/exports/video-job`, route => route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'video/mp4', body: Buffer.from('finished-video') }));
  await panel.getByRole('button', { name: 'Export voiceover video', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Download MP4', exact: true })).toBeVisible();
  expect(payload).toContain('original.mp4');
  expect(payload).toContain('name="trim_start"\r\n\r\n3');
  expect(payload).toContain('name="trim_end"\r\n\r\n7');
  expect(payload).toContain('name="burn_captions"\r\n\r\ntrue');
  const download = page.waitForEvent('download');
  await panel.getByRole('button', { name: 'Download MP4', exact: true }).click();
  expect((await download).suggestedFilename()).toMatch(/\.mp4$/);
});
