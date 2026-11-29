import {test,expect,type Page} from '@playwright/test';
import {mockHeart} from './heart-fixture';
import {defaultAppearance} from '../src/lib/streamer-defaults';
import {tokenizeEmotes} from '../src/lib/emotes';

const id='01FCY771D800007PQ2DF3GDTN6';
const emote={id,name:'KEKW',url:`https://cdn.7tv.app/emote/${id}/2x.webp`,static_url:`https://cdn.7tv.app/emote/${id}/2x_static.webp`,animated:true};
const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJ1sAAAAASUVORK5CYII=','base64');

async function setup(page:Page){
  const heart=await mockHeart(page),images:string[]=[];
  await page.route('https://cdn.7tv.app/**',async route=>{images.push(route.request().url());await route.fulfill({contentType:'image/png',body:image});});
  await page.goto('/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  const send=(value:unknown)=>heart.sockets.at(-1)!.send(JSON.stringify(value));
  return {...heart,images,send};
}

const donation=(value:string,extra:object={})=>({id:value,user:value,amount:5,text:'Wow KEKW! KEKWers KEKW',profile_id:null,created_at:'2026-11-05T18:00:00Z',emotes:[emote],...extra});

const literalText='https://example.test/KEKW www.example.test/KEKW @KEKW [literal KEKW text] [laughter] KEKW!';
const literalEmotes=[emote,{...emote,name:'laughter'}];

test('tokenizes emotes outside URLs, mentions and bracketed text without changing source offsets',()=>{
  expect(tokenizeEmotes(literalText,literalEmotes)).toEqual([
    {text:literalText.slice(0,-5),start:0},
    {text:'KEKW',start:literalText.lastIndexOf('KEKW'),emote},
    {text:'!',start:literalText.length-1},
  ]);
});

test('keeps protected text visible when overlay animation splits it into words',async({page})=>{
  const heart=await setup(page);
  heart.send({type:'appearance',appearance:{...defaultAppearance,motion:'full',text_animation:'typewriter',enter_animation:'none'}});
  heart.send({type:'donation',donation:donation('literal',{text:literalText,emotes:literalEmotes})});
  const message=page.locator('.overlay-message');
  await expect(message).toHaveAttribute('aria-label',literalText);
  await expect(message.locator('.mymio-emote')).toHaveCount(1);
  await expect(message.locator('.overlay-word[data-text="KEKW!"] .mymio-emote')).toHaveAttribute('alt','KEKW');
  await expect(message.locator('.overlay-word[data-text="KEKW"]')).toHaveText('KEKW ');
  expect(heart.requests).toEqual([]);
});

test('shows only exact snapshotted 7TV emote names across all typography and text animations',async({page})=>{
  await page.emulateMedia({reducedMotion:'no-preference'});
  const heart=await setup(page);
  for(const [index,typography] of ['neon','comic','kinetic','matrix'].entries()){
    heart.send({type:'appearance',appearance:{...defaultAppearance,typography,motion:'full',text_animation:index%2?'typewriter':'none',enter_animation:'none',exit_animation:'none'}});
    heart.send({type:'donation',donation:donation(`emote-${index}`)});
    await expect(page.locator('.overlay-stage')).toHaveClass(new RegExp(`text-${typography}`));
    await expect(page.locator('.overlay-message .mymio-emote')).toHaveCount(2);
    await expect(page.locator('.overlay-message')).toHaveAttribute('aria-label','Wow KEKW! KEKWers KEKW');
    await expect(page.locator('.overlay-message')).toContainText('KEKWers');
    await expect(page.locator('.overlay-message .mymio-emote').first()).toHaveAttribute('alt','KEKW');
    await expect(page.locator('.overlay-message .mymio-emote').first()).toHaveAttribute('src',emote.url);
  }
  expect(heart.images.every(url=>url===emote.url)).toBe(true);
  expect(heart.requests).toEqual([]);
});

test('uses still 7TV frames for reduced motion and keeps original text when no still is available',async({page})=>{
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.setViewportSize({width:320,height:900});
  const heart=await setup(page);
  heart.send({type:'appearance',appearance:{...defaultAppearance,motion:'system',text_animation:'none',enter_animation:'none'}});
  heart.send({type:'donation',donation:donation('still')});
  await expect(page.locator('.overlay-stage')).toHaveAttribute('data-motion','reduced');
  await expect(page.locator('.overlay-message .mymio-emote')).toHaveCount(2);
  await expect(page.locator('.overlay-message .mymio-emote').first()).toHaveAttribute('src',emote.static_url);
  expect(heart.images.every(url=>url===emote.static_url)).toBe(true);
  await page.reload();await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  heart.send({type:'appearance',appearance:{...defaultAppearance,motion:'system',text_animation:'none',enter_animation:'none'}});
  heart.send({type:'donation',donation:donation('no-still',{emotes:[{...emote,static_url:null}]})});
  await expect(page.locator('.overlay-donor')).toContainText('no-still');
  await expect(page.locator('.overlay-message .mymio-emote')).toHaveCount(0);
  await expect(page.locator('.overlay-message')).toContainText('KEKW!');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('rejects arbitrary image sources and falls back to emote names after CDN errors',async({page})=>{
  const heart=await setup(page),unsafe:string[]=[];
  await page.route('https://evil.test/**',async route=>{unsafe.push(route.request().url());await route.abort();});
  heart.send({type:'appearance',appearance:{...defaultAppearance,motion:'full',text_animation:'none',enter_animation:'none'}});
  heart.send({type:'donation',donation:donation('unsafe',{emotes:[{...emote,url:'https://evil.test/track.svg'}]})});
  await expect(page.locator('.overlay-message')).toContainText('KEKW!');
  await expect(page.locator('.overlay-message .mymio-emote')).toHaveCount(0);
  expect(unsafe).toEqual([]);
  await page.reload();await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  heart.send({type:'appearance',appearance:{...defaultAppearance,motion:'full',text_animation:'none',enter_animation:'none'}});
  await page.route('https://cdn.7tv.app/**',route=>route.abort());
  heart.send({type:'donation',donation:donation('broken')});
  await expect(page.locator('.overlay-donor')).toContainText('broken');
  await expect(page.locator('.overlay-message')).toContainText('KEKW!');
  await expect(page.locator('.overlay-message .mymio-emote')).toHaveCount(0);
  expect(heart.requests).toEqual([]);
});
