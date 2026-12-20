import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import ts from 'typescript';
import {chooseDemoSteps,findSteps,frameAt} from '../src/lib/studio-demo-input';
import {videoTime} from '../src/lib/studio-video';

if(process.env.PLAYWRIGHT_CHANNEL)test.use({channel:process.env.PLAYWRIGHT_CHANNEL});

function block(x:number,y:number,w:number,h:number,channel=0) {
  const pixels = new Uint8ClampedArray(320*180*4);
  for (let row=y; row<y+h; row++) for (let col=x; col<x+w; col++) {
    pixels[(row*320+col)*4+channel] = 240;
  }
  return pixels;
}
const screen = block(0,0,0,0);
const button = block(160,80,24,9);
const modal = block(12,20,90,60);
const page = block(0,0,320,180);
const sequence = (...frames:Uint8ClampedArray[]) => frames.map((pixels,time) => ({pixels,time}));

test('local changes create ordered steps with a normalized focus even when most of the page stays still',()=>{
  const steps = chooseDemoSteps(sequence(screen,screen,button,button,screen,screen,modal,modal,modal), 8);
  expect(steps.map(step=>step.time)).toEqual([0,2,6]);
  expect(steps[0].focus).toBeUndefined();
  expect(steps[1].focus?.x).toBeCloseTo(172/320);
  expect(steps[1].focus?.y).toBeCloseTo(84.5/180);
  expect(steps[2].focus?.x).toBeCloseTo(57/320);
});

test('pointer motion, slight compression noise and a single-frame flash do not become slides',()=>{
  const noise = new Uint8ClampedArray(screen.length).fill(12);
  const pointer = block(151,50,4,4);
  const frames = sequence(screen,noise,pointer,screen,page,screen,screen);
  expect(chooseDemoSteps(frames,8).map(step=>step.time)).toEqual([0]);
});

test('a settled state wins over a transition, a page-wide change has no suggested zoom',()=>{
  const frames = sequence(screen,screen,modal,page,page,button,button);
  const steps = chooseDemoSteps(frames,2);
  expect(steps).toEqual([{time:0},{time:3}]);
  expect(chooseDemoSteps(frames,1)).toEqual([{time:0}]);
  expect(chooseDemoSteps([],3)).toEqual([]);
});

test('a button color change survives duplicate rejection',()=>{
  const blue = block(160,80,24,9,2);
  const frames = sequence(button,button,blue,blue,button,button);
  expect(chooseDemoSteps(frames,4).map(step=>step.time)).toEqual([0,2]);
});

test('invalid ranges and cancelled requests stop before any decoding',async()=>{
  const controller = new AbortController();
  const scan = (start:number,end:number,limit:number) =>
    findSteps('unused',start,end,limit,controller.signal,()=>{});
  await expect(scan(5,5,1)).rejects.toThrow(/two minutes/);
  await expect(scan(0,120.1,1)).rejects.toThrow(/two minutes/);
  await expect(scan(1,11,0)).rejects.toThrow(/steps/);
  controller.abort();
  await expect(scan(0,1,2)).rejects.toBe(controller.signal.reason);
  await expect(frameAt('unused',0,controller.signal)).rejects.toBe(controller.signal.reason);
});

test('Chrome finds settled steps and seeks a specific frame in a rendered product demo',async({page,browserName})=>{
  test.skip(browserName!=='chromium','Uses Chromium WebCodecs.');
  // Load the real input and export modules in an isolated browser page, with no service or user footage.
  const origin='http://127.0.0.1:18213';
  await page.route(origin+'/**',route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/')return route.fulfill({contentType:'text/html',body:
      '<script type="importmap">{"imports":{"mediabunny":"/encoder"}}</script>'+
      '<script type="module">import * as input from "./studio-demo-input";'+
      'import {renderDemo} from "./studio-demo-export"; window.demo={...input,renderDemo};</script>'});
    if(path==='/encoder')return route.fulfill({contentType:'text/javascript',
      path:resolve(dirname(require.resolve('mediabunny')),'mediabunny.min.mjs')});
    if(path==='/studio-video')return route.fulfill({contentType:'text/javascript',body:'export const videoTime='+videoTime.toString()});
    if(!['/studio-demo-input','/studio-demo-export','/studio-demo-click-audio','/studio-demo-mouse','/studio-demo'].includes(path))return route.abort();
    const source=readFileSync(resolve(__dirname,'../src/lib',path.slice(1)+'.ts'),'utf8');
    const script=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}});
    return route.fulfill({contentType:'text/javascript',body:script.outputText});
  });
  await page.goto(origin);
  test.skip(!await page.evaluate(async()=>typeof VideoEncoder!=='undefined' &&
    (await VideoEncoder.isConfigSupported({codec:'vp8',width:320,height:180,bitrate:3000000})).supported),
    'No WebCodecs VP8 encoder in this browser.');
  const result=await page.evaluate(async()=>{
    type Helpers=typeof import('../src/lib/studio-demo-input') & typeof import('../src/lib/studio-demo-export');
    const demo=(window as typeof window & {demo:Helpers}).demo;
    const {signal}=new AbortController();
    const clip=await demo.renderDemo({width:320,height:180,duration:4,signal,audio:null,volume:1,
      progress:()=>{},draw:(ctx,time)=>{
        ctx.fillStyle='#242424';ctx.fillRect(0,0,320,180);
        ctx.fillStyle='white';
        if(time>=1 && time<2)ctx.fillRect(160,80,24,9);
        if(time>=2 && time<3)ctx.fillRect(12,20,90,60);
      }});
    const url=URL.createObjectURL(clip);
    try {
      const progress:number[]=[];
      const steps=await demo.findSteps(url,0,4,8,signal,f=>progress.push(f));
      const still=await demo.frameAt(url,1.5,signal);
      const image=await createImageBitmap(still.image);
      const ctx=document.createElement('canvas').getContext('2d')!;
      ctx.drawImage(image,0,0);image.close();
      return {times:steps.map(step=>Math.floor(step.time!)),focus:steps[1]?.focus,
        progress:progress.at(-1),title:still.title,button:ctx.getImageData(170,84,1,1).data[0]};
    }finally{URL.revokeObjectURL(url);}
  });
  expect(result.times).toEqual([0,1,2]); // Returning to the first screen must not add a fourth slide.
  expect(result.focus?.x).toBeCloseTo(172/320,1);
  expect(result.focus?.y).toBeCloseTo(84.5/180,1);
  expect(result.progress).toBe(1);
  expect(result.title).toBe('0:01.5');
  expect(result.button).toBeGreaterThan(225);
});
