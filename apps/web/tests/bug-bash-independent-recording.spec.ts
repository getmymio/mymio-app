import {test,expect} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import {createServer,type Server} from 'node:http';
import {readFile} from 'node:fs/promises';
import path from 'node:path';

let server:Server,origin:string;
test.beforeAll(async()=>{
  server=createServer(async(request,response)=>{
    const pathname=new URL(request.url!,'http://localhost').pathname,match=pathname.match(/^\/(studio|live)\/(.*)$/);
    if(!match){response.writeHead(404);response.end();return;}
    const root=path.resolve(`../${match[1]}/out`),filename=path.resolve(root,match[2]+(pathname.endsWith('/')?'index.html':''));
    if(!filename.startsWith(root+path.sep)){response.writeHead(404);response.end();return;}
    try{const bytes=await readFile(filename);response.setHeader('Content-Type',filename.endsWith('.js')?'text/javascript':filename.endsWith('.css')?'text/css':filename.endsWith('.html')?'text/html':'application/octet-stream');response.end(bytes);}catch{response.writeHead(404);response.end();}
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));origin=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
});
test.afterAll(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});

for(const app of ['studio','live'])test(`microphone recording works in ${app} without the compatibility app's assets`,async({page})=>{
  await mockHeart(page);
  // A real isolated static server is needed: AudioWorklet fetches bypass some
  // browser request interception. It has no compatibility app at its root.
  await page.addInitScript(()=>{
    navigator.mediaDevices.getUserMedia=async()=>{
      const ctx=new AudioContext();await ctx.resume();const source=ctx.createOscillator(),gain=ctx.createGain(),destination=ctx.createMediaStreamDestination();
      gain.gain.value=.1;source.connect(gain).connect(destination);source.start();
      for(const track of destination.stream.getTracks()){const stop=track.stop.bind(track);track.stop=()=>{stop();source.stop();void ctx.close();};}
      return destination.stream;
    };
  });
  await page.goto(`${origin}/${app}/voices/?section=create`);
  const capture=page.getByRole('region',{name:'Record or upload a voice',exact:true});
  await capture.getByRole('button',{name:'Record your voice',exact:true}).click();
  await expect(capture.getByRole('button',{name:'Stop recording',exact:true})).toBeVisible();await page.waitForTimeout(650);
  await capture.getByRole('button',{name:'Stop recording',exact:true}).click();
  await expect(capture.locator('.pending-reference-player')).toHaveAttribute('src',/^blob:/);
  expect(await capture.locator('.pending-reference-player').evaluate(async element=>{
    const ctx=new AudioContext();try{return(await ctx.decodeAudioData(await(await fetch((element as HTMLAudioElement).src)).arrayBuffer())).duration;}finally{await ctx.close();}
  })).toBeGreaterThan(.3);
});
