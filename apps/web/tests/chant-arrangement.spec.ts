import {expect, test} from '@playwright/test';
import {wavBlob} from '../src/lib/audio';
import {backingFileProblem, maxTakeBytes, maxTakeSeconds, mixChant, mixRate} from '../src/lib/chant-arrangement';
import {mockSpeechSandbox} from './speech-sandbox-fixture';

const tone = (length: number, level = 0.5) => Float32Array.from({length}, (_, i) => level * Math.cos(i * 0.2));
const pcm = (data: DataView, frame: number, channel = 0) => data.getInt16(44 + (2 * frame + channel) * 2, true);

test('repeats the entire lead on the beat and writes correctly sized 16-bit stereo PCM', async () => {
  const lead = tone(mixRate / 4);
  const {wav, duration} = mixChant(lead, [], 'repeat', 120);
  const data = new DataView(await wav.arrayBuffer());
  expect(duration).toBe(0.75);
  expect(data.getUint16(20, true)).toBe(1);
  expect(data.getUint16(22, true)).toBe(2);
  expect(data.getUint32(24, true)).toBe(mixRate);
  expect(data.getUint32(28, true)).toBe(4 * mixRate);
  expect(data.getUint16(32, true)).toBe(4);
  expect(data.getUint16(34, true)).toBe(16);
  expect(data.getUint32(40, true)).toBe(4 * duration * mixRate);
  expect(pcm(data, lead.length)).toBe(0);
  expect(pcm(data, mixRate / 2)).toBe(pcm(data, 0));
  expect(pcm(data, mixRate / 2, 1)).toBe(pcm(data, 0, 1));
});

test('response leaves room for the leader and unison spreads takes with sample peak headroom', async () => {
  const lead = tone(mixRate / 4, 1), backing = [lead, lead, lead];
  const response = new DataView(await mixChant(lead, backing, 'response', 120).wav.arrayBuffer());
  expect(pcm(response, lead.length)).toBe(0);
  expect(pcm(response, mixRate / 2 + Math.round(0.006 * mixRate))).not.toBe(0);
  const {wav, duration} = mixChant(lead, backing, 'unison', 0);
  const data = new DataView(await wav.arrayBuffer());
  expect(duration).toBeCloseTo(0.281);
  let peak = 0, stereo = false;
  for (let frame = 0; frame < data.getUint32(40, true) / 4; frame++) {
    const left = pcm(data, frame), right = pcm(data, frame, 1);
    if (left !== right) stereo = true;
    peak = Math.max(peak, Math.abs(left), Math.abs(right));
  }
  expect(stereo).toBe(true);
  expect(peak).toBeGreaterThan(20000);
  expect(peak).toBeLessThanOrEqual(0.88 * 32768 + 1);
});

test('keeps a one-voice double centred at the start and adds only quieter spatial copies', async () => {
  const lead = tone(mixRate / 4, 0.25);
  const {wav, duration} = mixChant(lead, [], 'double', 0);
  const data = new DataView(await wav.arrayBuffer());
  expect(pcm(data, 0)).toBe(pcm(data, 0, 1));
  expect(pcm(data, 0)).toBeCloseTo(0.25 * 32767, -1);
  expect(pcm(data, 1100)).not.toBe(pcm(data, 1100, 1));
  expect(duration).toBeGreaterThan(0.25);
  expect(duration).toBeLessThan(0.3);
  expect(() => mixChant(lead, [lead], 'double', 110)).toThrow();
});

test('rejects unusable takes, unsupported file sizes, excess layers and invalid tempo', () => {
  const lead = tone(24);
  for (const bpm of [49, 201, NaN, Infinity, 59.5]) expect(() => mixChant(lead, [], 'repeat', bpm)).toThrow(/BPM/);
  for (const samples of [new Float32Array(), new Float32Array(17), Float32Array.of(NaN), tone(mixRate * maxTakeSeconds + 1)]) {
    expect(() => mixChant(samples, [], 'repeat', 120)).toThrow();
  }
  expect(() => mixChant(lead, [], 'unison', 110)).toThrow();
  expect(() => mixChant(lead, Array(4).fill(lead), 'response', 110)).toThrow();
  expect(() => mixChant(lead, [lead], 'repeat', 110)).toThrow();
  const file = {name: 'part.MP3', size: maxTakeBytes};
  expect(backingFileProblem([file])).toBe('');
  expect(backingFileProblem(Array(4).fill(file))).toContain('three');
  expect(backingFileProblem([{...file, size: file.size + 1}])).toContain('8 MiB');
  expect(backingFileProblem([{name: 'unknown.txt', size: 1}])).toContain('WAV or MP3');
});

test('builds and reopens a private mix, exports the WAV and drops it when the source changes', async ({page}) => {
  const heart = await mockSpeechSandbox(page);
  const bytes = Buffer.from(await wavBlob(tone(mixRate / 4), mixRate).arrayBuffer());
  await page.route('**/api/audio/sandbox-audio.wav', route => route.fulfill({body: bytes, contentType: 'audio/wav', headers: {'Access-Control-Allow-Origin': '*'}}));
  await page.goto('/sandbox/?tab=tts');
  const arrange = page.getByRole('button', {name: 'Arrange a chant or crowd'});
  await expect(arrange).toHaveCount(0);
  await page.getByRole('button', {name: 'Generate preview', exact: true}).click();
  await arrange.click();
  const dialog = page.getByRole('dialog', {name: 'Arrange a chant or crowd'});
  const prepare = dialog.getByRole('button', {name: 'Prepare mix'});
  await dialog.getByLabel('Arrangement', {exact: true}).selectOption('response');
  await expect(prepare).toBeDisabled();
  await dialog.getByLabel('Backing voices').setInputFiles({name: 'answer.wav', mimeType: 'audio/wav', buffer: bytes});
  await prepare.click();
  const download = dialog.getByRole('link', {name: 'Download stereo WAV'});
  await expect(download).toBeVisible();
  const firstUrl = await download.getAttribute('href');
  const [file] = await Promise.all([page.waitForEvent('download'), download.click()]);
  expect(file.suggestedFilename()).toBe('mymio-response.wav');
  const stream = await file.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
  const contents = Buffer.concat(chunks);
  expect(contents.readUInt16LE(22)).toBe(2);
  expect(contents.readUInt32LE(40)).toBe(contents.length - 44);
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await arrange.click();
  await expect(download).toHaveAttribute('href', firstUrl!);
  await dialog.getByLabel('Pulse (BPM)').fill('20');
  await expect(download).toHaveCount(0);
  await expect(prepare).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.getByRole('textbox', {name: 'Sandbox message', exact: true}).fill('A fresh take');
  await expect(arrange).toHaveCount(0);
  expect(heart.requests.map(request => request.path)).toEqual(['/api/sandbox/prepare', '/api/sandbox/render']);
  expect(heart.liveRequests).toEqual([]);
});
