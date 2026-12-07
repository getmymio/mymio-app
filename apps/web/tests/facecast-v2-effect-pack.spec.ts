import {expect, test, type BrowserContext, type WebSocketRoute} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import ts from 'typescript';

const prefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '/live';
const styles = ['ANIME_LIVE2D', 'KAWAII_JAPANESE', 'KAWAII_KOREAN', 'MANGA_INK', 'MANHWA_WEBTOON',
  'CARTOON_EMOTE', 'SEMI_REALISTIC', 'MASCOT_BADGE', 'STYLIZED_3D', 'CHIBI_PIXEL'] as const;
type Style = typeof styles[number];
type TestSprite = {image: ImageBitmap; x: number; y: number; width: number; height: number};

declare global {
  interface Window {
    facecastAtlasDraws: number;
    facecastAtlasTestCache: {
      get(id: string): TestSprite | undefined;
      setStyle(style: string): Promise<void>;
    };
  }
}

test('all included effects styles play in a separate OBS profile', async ({page, context, browser}) => {
  test.skip(!process.env.MYMIO_TEST_PACKAGED_LIVE, 'Requires the packaged Live static assets.');
  let style: Style = styles[0];
  let missingKoreanStyle = false;
  let previewCount = 0;
  const imageRequests: string[] = [];
  const sockets = new Set<WebSocketRoute>();
  const broadcast = (event: object) => {
    for (const socket of sockets) socket.send(JSON.stringify(event));
  };
  async function mockHeart(profile: BrowserContext) {
    await profile.route('**/api/facecast/v2/effects-style', async route => {
      const request = route.request();
      if (request.method() === 'PUT') {
        expect(request.headers()['x-mymio-launchpad']).toBe('1');
        const requested: Style = request.postDataJSON().style;
        if (missingKoreanStyle && requested === 'KAWAII_KOREAN') {
          return route.fulfill({status: 422, json: {detail: [{type: 'literal_error', loc: ['style']}] }});
        }
        style = requested;
        broadcast({type: 'facecast_effect_style_changed', style});
      }
      return route.fulfill({json: {style}});
    });
    await profile.route('**/api/facecast/v2/effect-assets/*', route => route.fulfill({json: {assets: [], revisions: {}}}));
    await profile.route('**/api/facecast/v2/images**', route => {
      imageRequests.push(route.request().method());
      return route.fulfill({status: 404});
    });
    await profile.route('**/api/avatar-interactions/settings', route => route.fulfill({json: {
      enabled: false, donation_enabled: false, donation_min_amount: 0, twitch_rewards: {},
      cooldown_seconds: 3, outfit_seconds: 60,
    }}));
    await profile.route(/\/api\/avatar-interactions\/obs-preview\?facecast_version=2$/, async route => {
      const {effect, text} = route.request().postDataJSON();
      const interaction = {id: 'effect-probe-' + String.fromCharCode(65 + previewCount++ * 2), effect, text, source: 'test'};
      broadcast({type: 'avatar_interaction_preview', facecast_version: 2, interaction});
      await route.fulfill({json: interaction});
    });
    await profile.routeWebSocket(/\/ws\/events(?:\?|$)/, socket => {
      sockets.add(socket);
      socket.onClose(() => sockets.delete(socket));
      socket.send(JSON.stringify({type: 'connected', version: 2, avatar_interactions_enabled: false}));
    });
    await profile.routeWebSocket(/\/ws\/facecast\/v2\/tracking\?role=output$/, socket => socket.send(JSON.stringify({
      type: 'tracking_status', active: false,
    })));
  }

  await mockHeart(context);
  const selector = page.getByLabel('Effect art style');
  const choices = selector.locator('option');
  const choiceValues = () => choices.evaluateAll(options => options.map(option => (option as HTMLOptionElement).value));
  await page.goto(prefix + '/facecast-v2/index.html?workspace=avatar&tab=interactions');
  await expect(choices).toHaveCount(styles.length);
  expect(await choiceValues()).toEqual([...styles]);
  await expect(page.getByLabel('Preview effect', {exact: true}).locator('option')).toHaveCount(43);
  await expect(page.getByText(/API key|image quality|generate.*PNG|OpenAI/i)).toHaveCount(0);
  await page.goto(prefix + '/facecast-v2/index.html?workspace=effects&tab=interactions');
  await expect(choices).toHaveCount(styles.length);
  expect(await choiceValues()).toEqual([...styles]);
  await expect(page.getByLabel('Preview effect', {exact: true}).locator('option')).toHaveCount(31);
  await page.getByLabel('Preview effect', {exact: true}).selectOption('tomato');
  await page.getByRole('button', {name: 'Play preview', exact: true}).click();
  await expect(page.locator('#interaction-preview-status')).toContainText('Private preview queued');

  const obsProfile = await browser.newContext();
  try {
    await mockHeart(obsProfile);
    const obs = await obsProfile.newPage();
    await obs.addInitScript(() => {
      const draw = CanvasRenderingContext2D.prototype.drawImage;
      window.facecastAtlasDraws = 0;
      CanvasRenderingContext2D.prototype.drawImage = function (image: CanvasImageSource, ...coordinates: number[]) {
        if (this.canvas.id === 'facecast-canvas' && image instanceof ImageBitmap && coordinates.length === 8) {
          window.facecastAtlasDraws++;
        }
        Reflect.apply(draw, this, [image, ...coordinates]);
      };
    });
    const receivedPacks = new Set<string>();
    obs.on('response', response => {
      const path = new URL(response.url()).pathname;
      if (response.ok() && path.includes('/facecast-v2/art/effects/') && path.endsWith('.png')) {
        receivedPacks.add(path.split('/').at(-1)!);
      }
    });
    const now = Date.now();
    await obs.clock.install({time: now});
    await obs.clock.pauseAt(now + 1000);
    await obs.goto(new URL(prefix + '/facecast-v2/index.html?view=interactions', page.url()).href);
    await expect(obs.locator('html')).toHaveAttribute('data-effect-style', styles[0]);
    await expect(obs.getByRole('heading', {name: 'Effects appearance'})).toHaveCount(0);
    await expect.poll(() => sockets.size).toBe(2);

    const images = new Set<string>();
    for (const effectStyle of styles) {
      await test.step(effectStyle, async () => {
        await selector.selectOption(effectStyle);
        await expect(page.locator('html')).toHaveAttribute('data-effect-style', effectStyle);
        await expect(obs.locator('html')).toHaveAttribute('data-effect-style', effectStyle);
        await expect.poll(() => receivedPacks.has(`${effectStyle}.png`)).toBe(true);
        await obs.evaluate(() => { window.facecastAtlasDraws = 0; });
        await page.getByRole('button', {name: 'Preview in OBS', exact: true}).click();
        await expect(page.locator('#interaction-preview-status')).toContainText('Preview sent');
        await obs.clock.runFor(840);
        await expect.poll(async () => {
          await obs.clock.runFor(16);
          return obs.evaluate(() => window.facecastAtlasDraws);
        }).toBeGreaterThan(0);
        const frame = await obs.locator('#facecast-canvas').evaluate(element => {
          const source = element as HTMLCanvasElement;
          const crop = document.createElement('canvas');
          crop.width = source.width;
          crop.height = 275;
          const paint = crop.getContext('2d')!;
          // Sample the effect without its status label or landed props.
          paint.drawImage(source, 0, 145, crop.width, crop.height, 0, 0, crop.width, crop.height);
          const painted = paint.getImageData(0, 0, crop.width, crop.height).data
            .some((value, index) => index % 4 === 3 && value > 0);
          return painted ? crop.toDataURL() : '';
        });
        expect(frame, effectStyle).not.toBe('');
        images.add(frame);
        await obs.clock.runFor(1400);
      });
    }
    expect(images.size).toBe(styles.length);
    expect(previewCount).toBe(styles.length);
  } finally {
    await obsProfile.close();
  }

  missingKoreanStyle = true;
  await selector.selectOption('KAWAII_KOREAN');
  await expect(page.locator('html')).toHaveAttribute('data-effect-style', 'KAWAII_KOREAN');
  await expect(page.getByText('Style applied here. Restart Mymio and select it again to share it with OBS.')).toBeVisible();

  await page.goto(prefix + '/facecast/index.html?workspace=effects&tab=interactions');
  await expect(page.getByRole('heading', {name: 'Effects appearance'})).toHaveCount(0);
  expect(imageRequests).toEqual([]);
});

test('bundled wardrobe covers the shoulders and keeps its costume props in every style', async ({page}) => {
  test.skip(!process.env.MYMIO_TEST_PACKAGED_LIVE, 'Requires the packaged Live static assets.');
  let activeStyle: Style = styles[0];
  await page.route('**/api/facecast/v2/effects-style', route => {
    if (route.request().method() === 'PUT') activeStyle = route.request().postDataJSON().style;
    return route.fulfill({json: {style: activeStyle}});
  });
  await page.route('**/api/facecast/v2/effect-assets/*', route => route.fulfill({json: {assets: [], revisions: {}}}));
  await page.goto(prefix + '/facecast-v2/index.html?workspace=avatar&tab=interactions');
  const selector = page.getByLabel('Effect art style');
  for (const style of styles) {
    await selector.selectOption(style);
    await expect(page.locator('html')).toHaveAttribute('data-effect-style', style);
    await page.waitForFunction(() => window.eval('Boolean(effectRenderer?.spriteSource("dinosaur"))'));
    const art = await page.evaluate(() => window.eval(`
      (() => {
        const canvas=document.createElement('canvas');
        canvas.width=1000;
        canvas.height=360;
        const brush=canvas.getContext('2d');
        brush.translate(500,0);
        function render(id, actionAt) {
          brush.clearRect(-500,0,1000,360);
          paintFacecastOutfitBody(brush,{id,actionAt},1850);
          return brush.getImageData(0,0,1000,360).data;
        }
        const opacity=(pixels,x,y)=>pixels[(y*1000+x)*4+3];
        const shoulders=['trucker','maid','rockstar','business','nerd','dinosaur'].map(id=>{
          const image=render(id);
          return Math.min(opacity(image,290,237),opacity(image,710,237));
        });
        const dinosaur=render('dinosaur');
        let tail=0;
        for(let y=155;y<312;y++) for(let x=785;x<880;x++) if(opacity(dinosaur,x,y)>=200) tail++;
        const idle=render('business');
        const signed=render('business',1600);
        let changedClipboard=0;
        for(let y=268;y<298;y++) for(let x=641;x<695;x++) {
          const offset=(y*1000+x)*4;
          if(Math.abs(signed[offset]-idle[offset])+Math.abs(signed[offset+1]-idle[offset+1])+Math.abs(signed[offset+2]-idle[offset+2])>50) changedClipboard++;
        }
        brush.clearRect(-500,0,1000,360);
        brush.translate(0,190);
        const previous=context;
        context=brush;
        try { paintFacecastGlasses({progress:1},{cyclops:true,eyeX:0,earX:153}); }
        finally { context=previous; }
        const eyewear=brush.getImageData(0,0,1000,360).data;
        return {shoulders,tail,changedClipboard,monocle:[opacity(eyewear,500,122),opacity(eyewear,500,150)]};
      })()
    `) as {shoulders: number[]; tail: number; changedClipboard: number; monocle: number[]});
    expect(Math.min(...art.shoulders), style).toBeGreaterThan(200);
    expect(art.tail, style).toBeGreaterThan(100);
    expect(art.changedClipboard, style).toBeGreaterThan(30);
    expect(art.monocle[0], style).toBeGreaterThan(200);
    expect(art.monocle[1], style).toBeLessThan(100);
  }
});

test('effect atlases crop their own frames and locally saved sprites override the matching artwork', async ({page}) => {
  const fixture = 'http://facecast-effect-pack.test';
  const modules = resolve(__dirname, '../../live/facecast-v2');
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1024;
    const paint = canvas.getContext('2d')!;
    paint.fillStyle = '#ed7c34';
    paint.fillRect(205, 280, 614, 430);
    return canvas.toDataURL('image/png');
  });
  const atlas = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 32;
    const paint = canvas.getContext('2d')!;
    paint.fillStyle = '#902e4b';
    paint.fillRect(4, 4, 24, 24);
    paint.fillStyle = '#19a38a';
    paint.fillRect(36, 4, 24, 24);
    return canvas.toDataURL('image/png');
  });
  const requests: string[] = [];
  await page.route(fixture + '/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({contentType: 'text/html', body:
      '<script type="module">import {EffectAssetCacheV2} from "./EffectAssetCacheV2.js";' +
      'window.facecastAtlasTestCache = new EffectAssetCacheV2(); ' +
      'void window.facecastAtlasTestCache.setStyle("ANIME_LIVE2D");</script>'});
    if (path.endsWith('.js')) {
      const source = readFileSync(resolve(modules, path.slice(1).replace(/\.js$/, '.ts')), 'utf8');
      const js = ts.transpileModule(source, {compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022,
      }}).outputText;
      return route.fulfill({contentType: 'text/javascript', body: js});
    }
    if (path.startsWith('/art/effects/')) {
      return path.endsWith('.json')
        ? route.fulfill({json: {sprites: {tomato: [0, 0, 32, 32], heart: [32, 0, 32, 32], fireworks: [62, 0, 32, 32]}}})
        : route.fulfill({contentType: 'image/png', body: Buffer.from(atlas.split(',')[1], 'base64')});
    }
    requests.push(path);
    if (path.endsWith('/ANIME_LIVE2D')) return route.fulfill({json: {assets: ['tomato'], revisions: {tomato: 'initial'}}});
    if (path.endsWith('/ANIME_LIVE2D/tomato')) return route.fulfill({
      contentType: 'image/png', body: Buffer.from(png.split(',')[1], 'base64'),
      headers: {'X-Mymio-Asset-Revision': 'initial'},
    });
    return route.fulfill({json: {assets: [], revisions: {}}});
  });
  await page.goto(fixture);
  const spriteWidth = () => page.evaluate(() => window.facecastAtlasTestCache?.get('tomato')?.width ?? 0);
  await expect.poll(spriteWidth).toBe(384);
  for (let read = 0; read < 8; read++) expect(await spriteWidth()).toBe(384);
  await page.evaluate(() => window.facecastAtlasTestCache.setStyle('CHIBI_PIXEL'));
  expect(await spriteWidth()).toBe(32);
  const pixels = await page.evaluate(() => {
    const cache = window.facecastAtlasTestCache;
    const paint = document.createElement('canvas').getContext('2d')!;
    const sample = (id: string) => {
      const sprite = cache.get(id);
      if (!sprite) return null;
      paint.drawImage(sprite.image, sprite.x, sprite.y, sprite.width, sprite.height, 0, 0, 32, 32);
      return [...paint.getImageData(15, 15, 1, 1).data];
    };
    return {tomato: sample('tomato'), heart: sample('heart'), rejected: sample('fireworks')};
  });
  expect(pixels).toEqual({tomato: [144, 46, 75, 255], heart: [25, 163, 138, 255], rejected: null});
  expect(requests).toEqual([
    '/api/facecast/v2/effect-assets/ANIME_LIVE2D',
    '/api/facecast/v2/effect-assets/ANIME_LIVE2D/tomato',
    '/api/facecast/v2/effect-assets/CHIBI_PIXEL',
  ]);
});
