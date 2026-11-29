import { test, expect } from '@playwright/test';
import { mockHeart, appearance } from './heart-fixture';

test('edits and saves the same animated image and design shown in the preview', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.goto('/streamer/?tab=overlay');
  await page.getByText('Background, image and border', { exact: true }).click();
  await page.getByLabel('Background style', { exact: true }).selectOption('grid');
  await page.getByLabel('Overlay border', { exact: true }).selectOption('glow');
  await page.getByText('Text and alert animations', {exact:true}).click();
  await page.getByLabel('Alert entry animation', { exact: true }).selectOption('bounce');
  await page.getByLabel('Text reveal animation', { exact: true }).selectOption('rise');
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  await page.getByLabel('Background image or GIF', { exact: true }).setInputFiles({name:'background.gif', mimeType:'image/gif', buffer:gif});
  await expect(page.locator('.overlay-stage.background-grid.border-glow.enter-bounce')).toHaveAttribute('data-text-animation', 'rise');
  await expect(page.locator('.overlay-background-image')).toHaveCSS('background-image', `url("data:image/gif;base64,${gif.toString('base64')}")`);
  await page.getByRole('button', {name:'Save changes', exact:true}).click();
  await expect.poll(() => heart.requests.filter(item => item.path === '/api/live/appearance').length).toBeGreaterThan(0);
  const saved = heart.requests.filter(item => item.path === '/api/live/appearance').at(-1)!.body as Record<string, unknown>;
  expect(saved).toMatchObject({background_style:'grid',border_style:'glow',enter_animation:'bounce',text_animation:'rise',background_asset:`data:image/gif;base64,${gif.toString('base64')}`});
});

test('renders a saved design in the OBS browser source', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.goto('/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected', 'true');
  const now = Date.now();
  const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation',donation:{id:'design-test',user:'Viewer',amount:5,text:'Thank you for the stream',profile_id:null,appearance:{...appearance,background_style:'dots',border_style:'double',enter_animation:'flip',text_animation:'blur',background_asset:gif,motion:'full'},created_at:new Date(now).toISOString(),delivered_at:new Date(now).toISOString(),display_seconds:8,cooldown_seconds:0,expires_at:new Date(now+9000).toISOString()}}));
  await expect(page.locator('.overlay-stage.background-dots.border-double.enter-flip')).toHaveAttribute('data-text-animation','blur');
  await expect(page.locator('.overlay-background-image')).toHaveCSS('background-image',`url("${gif}")`);
});
