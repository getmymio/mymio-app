import { expect, test, type Page } from '@playwright/test';
import { HEART, mockHeart } from './heart-fixture';

const base = HEART + '/api/studio/video';
const id = 'a'.repeat(32);
const version = 'b'.repeat(32);
const source = base + '/sources/' + id;
const video = { name: 'VOD.part01.TS', mimeType: 'video/mp2t', buffer: Buffer.alloc(188, 0x47) };
const entries = [
  { time: 11.75, author: 'Ala', text: 'Świetnie!', platform: 'twitch' },
  { time: 12.15, author: 'Emil', text: 'KEKW', platform: 'twitch' },
];
const chat = {
  name: 'VOD.part01.chat.json',
  mimeType: 'application/json',
  buffer: Buffer.from(JSON.stringify({ comments: entries })),
};

async function open(page: Page, failChat = false) {
  await mockHeart(page);
  const uploads: string[] = [];
  const imports: unknown[] = [];
  await page.route(HEART + '/api/voice-import/config', route => route.fulfill({
    json: { runtime: { ready: true, models: ['whisper-base', 'silero-vad', 'distilhubert-ser', 'yamnet']
      .map(id => ({ id, ready: true })) } },
  }));
  await page.route(base + '/sources', route => route.fulfill({ json: { sources: [] } }));
  await page.route(base + '/clip-recordings*', route => {
    const name = new URL(route.request().url()).searchParams.get('name')!;
    uploads.push(name);
    return route.fulfill({ status: 201, json: {
      id, name, duration: 300, width: 640, height: 360, has_audio: true,
      media_url: '/api/studio/video/sources/' + id + '/media',
    } });
  });
  await page.route(source + '/clip-farm', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { batch: null, history: [], last: null } })
    : route.fulfill({ status: 400, json: { detail: 'Scan received' } }));
  await page.route(source + '/clip-chat*', route => {
    if (route.request().method() === 'POST') {
      imports.push(route.request().postDataJSON());
      if (failChat && imports.length === 1)
        return route.fulfill({ status: 400, json: { detail: 'No timed Twitch messages found.' } });
    }
    const attached = imports.length > (failChat ? 1 : 0);
    return route.fulfill({ json: {
      version: attached ? version : '', entries: attached ? entries : [], skipped: 0, notice: '', recent_count: 0,
    } });
  });
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/') + '?tool=video');
  await page.getByRole('button', { name: 'Clip Farm', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Clip Farm', exact: true });
  async function drop(files: typeof chat[]) {
    const payload = files.map(f => ({ name: f.name, data: f.buffer.toString('base64') }));
    await dialog.locator('.cf-start').evaluate((el, payload) => {
      const dataTransfer = new DataTransfer();
      for (const f of payload) {
        const data = Uint8Array.from(atob(f.data), c => c.charCodeAt(0));
        dataTransfer.items.add(new File([data], f.name));
      }
      el.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    }, payload);
  }
  return { dialog, uploads, imports, drop };
}

for (const chatFirst of [true, false]) {
  test('paired drop sends the matching Twitch replay, ' + (chatFirst ? 'chat first' : 'recording first'), async ({ page }) => {
    const { dialog, uploads, imports, drop } = await open(page);
    const media = chatFirst ? { ...video, name: 'VOD.part01.mp4' } : video;
    await drop(chatFirst ? [chat, media] : [media, chat]);
    await expect(dialog.getByText('2 Twitch messages', { exact: true })).toBeVisible({ timeout: 4000 });
    expect(uploads).toEqual([media.name]);
    expect(imports).toEqual([expect.objectContaining({
      platform: 'twitch', twitch_only: true, kind: 'file', content: chat.buffer.toString(), offset: 0,
    })]);
    await expect(dialog.getByRole('button', { name: 'Recording + Twitch' })).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog.getByLabel('Show Twitch chat in clips')).not.toBeChecked();
    const posted = page.waitForRequest(r => r.url() === source + '/clip-farm' && r.method() === 'POST');
    await dialog.getByRole('button', { name: 'Find clips', exact: true }).click();
    const body = (await posted).postDataJSON();
    expect(body.chat_scan).toMatchObject({ version, mode: 'combined', offset: 0 });
    expect(body.chat).toBeFalsy();
  });
}

test('a mismatched pair or two recordings never start uploading', async ({ page }) => {
  const { dialog, uploads, drop } = await open(page);
  await drop([video, { ...chat, name: 'VOD.part02.chat.json' }]);
  await expect(dialog.getByRole('alert')).toContainText('VOD.part01.chat.json', { timeout: 3000 });
  await drop([video, { ...video, name: 'second.ts' }]);
  await expect(dialog.getByRole('alert')).toContainText('one recording');
  expect(uploads).toEqual([]);
});

test('picker keeps the VOD available when the user has to retry chat alone', async ({ page }) => {
  const { dialog, uploads, imports } = await open(page, true);
  await dialog.getByLabel('Upload stream recording').setInputFiles([video, chat]);
  await expect(dialog.getByTitle(video.name)).toBeVisible();
  await expect(dialog.getByRole('alert')).toContainText('No timed Twitch messages found.');
  await dialog.getByLabel('Twitch chat file').setInputFiles(chat);
  await dialog.getByRole('button', { name: 'Import Twitch chat' }).click();
  await expect(dialog.getByText('2 Twitch messages', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  expect(uploads).toEqual([video.name]);
  expect(imports).toHaveLength(2);
});
