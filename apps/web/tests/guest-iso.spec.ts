import {expect,test} from '@playwright/test';
import path from 'node:path';

test.use({permissions:['microphone'],launchOptions:{args:[
  '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',
]}});

test('guest approves isolated capture, saves locally and resumes its upload',async({page})=>{
  const origin='http://127.0.0.1:8773';
  const invitation='q'.repeat(32);
  const guest='c'.repeat(32);
  const assets=path.resolve(__dirname,'../../../core/mymio_heart/guest_assets');
  let desired=false;
  let take='';
  let declared=0;
  let received=0;
  let begins=0;
  let firstChunk=false;
  const state=()=>({
    name:'Alex',stage:desired,ready:false,messages:[],call_url:'https://vdo.ninja/',
    iso:{slot:'studio-call-1',armed:true,desired},
  });
  await page.route('https://vdo.ninja/**',route=>route.fulfill({body:'<title>Private call test</title>',contentType:'text/html'}));
  await page.route(origin+'/guest/**',async route=>{
    const filename=new URL(route.request().url()).pathname.split('/').at(-1)||'guest.html';
    if(!/^(guest\.html|guest\.css|guest\.js|guest-iso\.js)$/.test(filename))return route.fulfill({status:404});
    const contentType=filename.endsWith('.js')?'text/javascript':filename.endsWith('.css')?'text/css':'text/html';
    return route.fulfill({path:path.join(assets,filename),contentType:`${contentType}; charset=utf-8`});
  });
  await page.route(origin+'/guest-api/**',async route=>{
    const action=new URL(route.request().url()).pathname.slice('/guest-api/'.length);
    const input=route.request().headers()['content-type']?.includes('application/json')?route.request().postDataJSON():null;
    if(action==='join')return route.fulfill({json:{...state(),ticket:guest}});
    expect(route.request().headers()['x-guest-ticket']).toBe(guest);
    if(action==='presence')return route.fulfill({json:state()});
    if(action==='iso/start'){
      take=input.take;
      begins++;
      expect(input.mode).toBe('audio');
      return route.fulfill({json:{accepted:true}});
    }
    if(action==='iso/status')return route.fulfill({json:{accepted:true}});
    if(action==='recording'){
      declared=input.size;
      expect(input.iso_take).toBe(take);
      return route.fulfill({json:{offset:received,chunk_size:512*1024}});
    }
    if(action.startsWith('recording/')){
      expect(Number(action.split('/')[1])).toBe(received);
      received+=route.request().postDataBuffer()!.length;
      if(!firstChunk){
        firstChunk=true;
        return route.abort('connectionreset');
      }
      return route.fulfill({json:{offset:received,complete:received===declared}});
    }
    return route.fulfill({status:404});
  });
  await page.goto(origin+'/guest/#'+invitation);
  await page.getByRole('button',{name:'Join backstage'}).click();
  await page.getByText('Separate recording',{exact:true}).click();
  await expect(page.getByRole('button',{name:'Check devices and storage'})).toBeDisabled();
  await page.getByLabel('Allow a separate recording for this show').check();
  await page.getByRole('combobox',{name:'Capture',exact:true}).selectOption('audio');
  await page.getByRole('button',{name:'Check devices and storage'}).click();
  await expect(page.getByText('Ready. Local capture starts', {exact:false})).toBeVisible();
  expect(begins).toBe(0);
  desired=true;
  await expect(page.getByText('Recording this device’s clean feed.')).toBeVisible({timeout:9000});
  desired=false;
  await expect(page.getByText('The host received your separate recording.')).toBeVisible({timeout:16000});
  expect(begins).toBe(1);
  expect(received).toBe(declared);
  expect(received).toBeGreaterThan(200);
  await expect(page.getByRole('button',{name:'Download copy'})).toBeVisible();
});

test('guest records a timecoded pickup privately and sends the selected take',async({page})=>{
  const origin='http://127.0.0.1:8773';
  const signed='p'.repeat(32);
  const assets=path.resolve(__dirname,'../../../core/mymio_heart/guest_assets');
  let received=0, begin=0, done=false, dropped=false, track='';
  await page.route(origin+'/record/**',route=>{
    const entry=new URL(route.request().url()).pathname.split('/').at(-1)||'episode-record.html';
    if(!/^episode-record\.(?:html|js|css)$/.test(entry))return route.fulfill({status:404});
    return route.fulfill({path:path.join(assets,entry),contentType:entry.endsWith('.js')?'text/javascript':
      entry.endsWith('.css')?'text/css':'text/html'});
  });
  await page.route(origin+'/record-api/**',route=>{
    const url=new URL(route.request().url());
    expect(route.request().headers()['x-mymio-episode-ticket']).toBe(signed);
    if(url.pathname.endsWith('/invitation'))return route.fulfill({json:{id:'a'.repeat(32),name:'Ada',title:'A new episode',
      mode:'pickup',prompt:'Repeat the introduction',start:12,end:16,ready:true,session_stopped:false,server_time:Date.now()/1000,maximum_seconds:600}});
    if(url.pathname.endsWith('/takes')){
      begin++;
      const input=route.request().postDataJSON();
      expect(input.tracks.map((item:{kind:string})=>item.kind)).toEqual(['audio']);
      track=input.tracks[0].id;
      return route.fulfill({json:{id:input.id,complete:false,chunk_size:512*1024,tracks:[{id:track,offset:received}]}});
    }
    if(url.pathname.endsWith('/complete')){
      expect(route.request().postDataJSON().tracks).toEqual([{id:track,bytes:received}]);
      done=true;
      return route.fulfill({json:{complete:true,tracks:[{id:track,offset:received}]}});
    }
    expect(Number(url.pathname.split('/').at(-1))).toBe(received);
    received+=route.request().postDataBuffer()!.length;
    if(!dropped){dropped=true;return route.abort('connectionreset');}
    return route.fulfill({json:{offset:received}});
  });
  await page.goto(origin+'/record/#'+signed);
  await expect(page.getByText(/Source passage 00:12–00:16/)).toBeVisible();
  await page.getByLabel('I agree to record the selected sources for this episode.').check();
  await page.getByLabel('Camera',{exact:true}).uncheck();
  await page.getByRole('button',{name:'Check devices'}).click();
  await page.getByRole('button',{name:'Record take'}).click();
  await expect(page.getByText('Recording locally. Finish to review and send the take.')).toBeVisible();
  await page.waitForTimeout(1800);
  await page.getByRole('button',{name:'Finish take'}).click();
  await expect(page.getByRole('button',{name:'Send take'})).toBeVisible();
  expect(begin).toBe(0);
  await page.getByRole('button',{name:'Send take'}).click();
  await expect(page.getByText('The host received this take. Your local copy is still available.'))
    .toBeVisible({timeout:15000});
  expect(done).toBe(true);
  expect(begin).toBeGreaterThan(1);
  expect(received).toBeGreaterThan(100);
  const downloading=page.waitForEvent('download');
  await page.getByRole('button',{name:'Save audio copy'}).click();
  const download=await downloading;
  expect(download.suggestedFilename()).toMatch(/^mymio-audio-[a-f0-9]{8}\.webm$/);
});
