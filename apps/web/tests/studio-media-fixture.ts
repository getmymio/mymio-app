import type {Page} from '@playwright/test';
import {HEART,silentWav} from './heart-fixture';

export async function mockSeekableStudioAudio(page:Page,mediaPath:string,duration:number){
  const audio=silentWav(duration);
  await page.route(HEART+mediaPath,route=>{
    const bytes=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range??'');
    if(!bytes)return route.fulfill({contentType:'audio/wav',headers:{'Accept-Ranges':'bytes'},body:audio});
    const start=Number(bytes[1]);
    const end=bytes[2]?Math.min(Number(bytes[2]),audio.length-1):audio.length-1;
    if(start>end)return route.fulfill({status:416,headers:{'Content-Range':`bytes */${audio.length}`}});
    return route.fulfill({status:206,contentType:'audio/wav',headers:{'Accept-Ranges':'bytes','Content-Range':`bytes ${start}-${end}/${audio.length}`},
      body:audio.subarray(start,end+1)});
  });
}
