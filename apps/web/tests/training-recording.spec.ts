import { test, expect } from '@playwright/test';
import { mockHeart,reference } from './heart-fixture';

test.use({
  permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
});

test('a profile save waits for the current microphone take to finish',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/voices/?section=create');
  const form=page.locator('#create-voice-profile');
  await form.getByRole('textbox',{name:'Voice name',exact:true}).fill('Draft voice');
  await form.getByRole('combobox',{name:'Reference recording',exact:true}).selectOption(reference.id);
  const save=form.getByRole('button',{name:'Save voice profile',exact:true});
  await expect(save).toBeEnabled();
  await page.getByRole('button',{name:'Record your voice',exact:true}).click();
  const stop=page.getByRole('button',{name:'Stop recording',exact:true});
  await expect(stop).toBeEnabled();
  await expect(save).toBeDisabled();
  await expect(form.getByRole('button',{name:'Discard profile draft',exact:true})).toBeDisabled();
  await expect(save).toHaveAccessibleDescription('Finish the current recording action before saving this voice profile.');
  await stop.click();
  await expect(save).toBeEnabled();
  expect(heart.requests).toEqual([]);
});

test('browser Back keeps the Fine-tuning microphone controls visible during a take',async({page})=>{
  await mockHeart(page);
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/models/');
  const tabs=page.getByRole('tablist',{name:'Voice model tools'});
  const models=tabs.getByRole('tab',{name:'Speech models',exact:true});
  const training=tabs.getByRole('tab',{name:'Fine-tuning',exact:true});
  await training.click();
  await page.getByRole('combobox',{name:'Training language',exact:true}).selectOption('en');
  await page.getByRole('button',{name:'Record prompt 1',exact:true}).click();
  const stop=page.getByRole('button',{name:'Stop recording prompt 1',exact:true});
  await expect(stop).toBeEnabled();
  await expect(models).toBeDisabled();
  await page.goBack();
  await expect(training).toHaveAttribute('aria-selected','true');
  await expect(page).toHaveURL(/tab=training/);
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(models).toBeEnabled();
  await models.click();
  await expect(models).toHaveAttribute('aria-selected','true');
});

test('records a training prompt through AudioWorklet and uploads its WAV with the prompt transcript', async ({ page }, testInfo) => {
  await mockHeart(page);
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/training/');
  await page.getByRole('combobox',{name:'Training language',exact:true}).selectOption('en');
  await page.getByRole('button', { name: 'Record prompt 1', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop recording prompt 1', exact: true })).toBeEnabled();
  // Collect actual audio-worklet frames for a valid recording duration using Chrome's synthetic input.
  await page.waitForTimeout(1_100);
  await page.getByRole('button', { name: 'Stop recording prompt 1', exact: true }).click();
  const transcript = page.getByRole('textbox', { name: /training-prompt-1-\d+\.wav/ });
  await expect(transcript).toHaveValue('Every new idea begins with a little curiosity.');
  await expect(page.locator('.sample-transcripts audio')).toHaveCount(1);
  const preview = page.locator('.sample-transcripts audio');
  await expect.poll(() => preview.evaluate(element => (element as HTMLAudioElement).duration)).toBeGreaterThan(0.3);
  await page.screenshot({ path: testInfo.outputPath('training-recorded-prompt.png'), fullPage: true });
  const requestPromise = page.waitForRequest(request => request.url().endsWith('/api/references') && request.method() === 'POST');
  await page.getByRole('button', { name: 'Add 1 recordings', exact: true }).click();
  const request = await requestPromise;
  const body = request.postDataBuffer()!;
  const multipart = body.toString('utf8');
  expect(multipart).toMatch(/filename="training-prompt-1-\d+\.wav"/);
  expect(multipart).toContain('Every new idea begins with a little curiosity.');
  const riff = body.indexOf(Buffer.from('RIFF'));
  expect(riff).toBeGreaterThan(0);
  expect(body.subarray(riff + 8, riff + 12).toString('ascii')).toBe('WAVE');
  const channels = body.readUInt16LE(riff + 22);
  expect([1, 2]).toContain(channels);
  expect(body.readUInt16LE(riff + 34)).toBe(16);
  const rate = body.readUInt32LE(riff + 24);
  const capturedSeconds = body.readUInt32LE(riff + 40) / (rate * channels * 2);
  expect(capturedSeconds).toBeGreaterThan(0.3);
  expect(capturedSeconds).toBeLessThan(30);
  await expect(page.getByRole('status').filter({ hasText: '1 recording added.' })).toBeVisible();
  await expect(page.getByText('1 of 1 recordings checked - 1 added.', { exact: true })).toBeVisible();
  await expect(page.locator('.training-reference').filter({ hasText: 'Uploaded narrator' }).getByRole('checkbox')).toBeChecked();
  await expect(page.locator('.count-badge').filter({ hasText: '1 selected' })).toBeVisible();
  await expect(page.locator('.sample-transcripts')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('training-selected-recording.png'), fullPage: true });
});
