import { test, expect } from '@playwright/test';
import { mockHeart, appearance, HEART } from './heart-fixture';

const live=process.env.MYMIO_TEST_PACKAGED_LIVE==='1'?'/live':'';

test('offers Plocek and everyday people, previews motion, and reduces four large state images', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.goto(live+'/streamer/?tab=overlay');
  const browse = page.getByRole('button',{name:'Choose overlay avatar'});
  await browse.click();
  const gallery = page.getByRole('dialog',{name:'Choose an avatar'});
  await expect(gallery.locator('.overlay-avatar-card svg.reactive-avatar')).toHaveCount(36);
  await gallery.getByRole('button',{name:'Personas',exact:true}).click();
  await expect(gallery.locator('.overlay-avatar-card svg.reactive-avatar')).toHaveCount(19);
  await expect(gallery.getByRole('button',{name:'Bottom Flasher',exact:true})).toBeVisible();
  await expect(gallery.getByRole('button',{name:'PlocekPrime',exact:true})).toBeVisible();
  await gallery.getByRole('button',{name:'Bad Hair Foxy',exact:true}).click();
  await expect(page.locator('.overlay-stage .avatar-persona-bad-hair-foxy')).toBeVisible();
  await browse.click();
  const plocek = gallery.getByRole('button',{ name:'Plocek',exact:true });
  await plocek.hover();
  await expect(plocek.locator('.reactive-avatar')).toHaveAttribute('data-state','talking');
  await page.emulateMedia({ reducedMotion:'reduce' });
  await expect(plocek.locator('.reactive-avatar')).toHaveAttribute('data-state','idle');
  await expect(plocek.locator('.talking-head')).toHaveAttribute('data-reduced','true');
  await plocek.click();
  await expect(page.locator('.overlay-stage .avatar-plocek')).toBeVisible();
  await expect(browse).toBeFocused();
  await page.getByText('Upload your own avatar',{exact:true}).click();
  const images = await page.evaluate(() => ['#998877', '#bb8866', '#556677', '#886699'].map(color => {
    const canvas = document.createElement('canvas'); canvas.width = 1280; canvas.height = 960;
    const context = canvas.getContext('2d')!; context.fillStyle = color; context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png').split(',')[1];
  }));
  const upload = page.locator('.asset-dropzone input[type=file]');
  await upload.setInputFiles(images.map((image, index) => ({ name: `state-${index}.png`, mimeType: 'image/png', buffer: Buffer.from(image, 'base64') })));
  const thumbnails = page.locator('.asset-states img');
  await expect(thumbnails).toHaveCount(4);
  expect(await thumbnails.evaluateAll(elements => elements.every(element => (element as HTMLImageElement).naturalWidth <= 512 && (element as HTMLImageElement).naturalHeight <= 512))).toBe(true);
  await expect(page.locator('.asset-states')).toContainText('Emphatic');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect.poll(() => heart.requests.filter(item => item.path === '/api/live/appearance').length).toBeGreaterThan(0);
  const saved = heart.requests.filter(item => item.path === '/api/live/appearance').at(-1)!.body as { custom_assets: string[] };
  expect(saved.custom_assets).toHaveLength(4);
  expect(saved.custom_assets.every(asset => asset.length < 650000)).toBe(true);
  await upload.setInputFiles([...images, images[0]].map((image, index) => ({ name: `extra-${index}.png`, mimeType: 'image/png', buffer: Buffer.from(image, 'base64') })));
  await expect(page.locator('.toast[role=alert]')).toContainText('up to four');
  await expect(thumbnails).toHaveCount(4);
  await browse.click();
  await gallery.getByRole('button',{name:'Holographic Owl'}).click();
  await gallery.getByRole('button',{name:'Keep uploaded avatar'}).click();
  await page.keyboard.press('Escape');
  await expect(thumbnails).toHaveCount(4);
  await browse.click();
  await gallery.getByRole('button',{name:'Holographic Owl'}).click();
  await gallery.getByRole('button',{name:'Replace avatar'}).click();
  await expect(page.locator('.overlay-stage .avatar-owl')).toBeVisible();
  await expect(thumbnails).toHaveCount(0);
});

test('pinned visual AI replies type text, finish their exit, and obey queue pause', async ({ page }) => {
  const heart = await mockHeart(page);
  const pinnedAppearance = { ...appearance, height:420, position_x:50, position_y:50, background_color:'#141619', background_opacity:0, font_family:'serif', motion:'system', enter_animation:'fade', exit_animation:'fade', text_animation:'typewriter', enter_ms:100, exit_ms:500 };
  await page.route(`${HEART}/api/live/appearance`, route => route.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(pinnedAppearance) }));
  await page.goto(live+'/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected', 'true');
  // Observe the whole lifecycle: a 500ms exit can fall entirely between the
  // assertion runner's adaptive polls. The recorded history remains available.
  const lifecycle = await page.evaluateHandle(() => {
    const history:string[]=[];
    let shown=false,exited=false,removed=false;
    const root=document.querySelector('.obs-overlay')!;
    const observer=new MutationObserver(()=>{
      const stage=root.querySelector('.overlay-stage');
      if(stage)shown=true;
      if(stage?.classList.contains('is-exiting')&&!exited){history.push('exiting');exited=true;}
      if(!stage&&shown&&!removed){history.push('removed');removed=true;}
    });
    observer.observe(root,{subtree:true,childList:true,attributes:true,attributeFilter:['class']});
    return {history,disconnect:()=>observer.disconnect()};
  });
  try {
    const send = (event: unknown) => heart.sockets.at(-1)!.send(JSON.stringify(event));
    send({ type: 'queue_status', paused: true });
    await expect(page.locator('.obs-overlay')).toHaveAttribute('data-queue-paused','true');
    const now=Date.now();
    const first = { id: 'ai-visual', user: 'Mymio friend (AI)', amount: 0, kind: 'reply', text: 'Hello lovely chat, this is a visual AI reply.', profile_id: null, appearance:pinnedAppearance, created_at: new Date(now).toISOString(), delivered_at: new Date(now).toISOString(), display_seconds: 3, cooldown_seconds: 1, expires_at: new Date(now + 3500).toISOString() };
    send({ type: 'donation', donation: first });
    send({ type: 'donation_error', id: first.id, message: 'Visual alert delivered.' });
    await expect(page.locator('.overlay-stage')).toHaveCount(0);
    send({ type: 'queue_status', paused: false });
    await expect(page.locator('.overlay-donor')).toContainText('AI reply');
    await expect(page.locator('.overlay-donor')).not.toContainText('sent');
    await expect(page.locator('.typed-character')).not.toHaveCount(0);
    await expect.poll(() => page.locator('.typed-character').evaluateAll(elements => elements.filter(element => getComputedStyle(element).opacity === '0').length)).toBeGreaterThan(0);
    await expect.poll(()=>lifecycle.evaluate(state=>state.history.slice()),{timeout:4500}).toEqual(['exiting','removed']);
    await expect(page.locator('.overlay-stage')).toHaveCount(0, { timeout: 1500 });
  } finally {
    await lifecycle.evaluate(state=>state.disconnect());
    await lifecycle.dispose();
  }
});
