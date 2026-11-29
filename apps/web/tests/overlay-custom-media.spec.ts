import {expect,test,type Locator,type Page} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';

const live=process.env.MYMIO_TEST_PACKAGED_LIVE==='1'?'/live':'';
// Two differently colored frames, 100 ms each, looped indefinitely.
const gif='data:image/gif;base64,R0lGODlhBQAFAIEAAAJV/wAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAABQAFAAAICwABCBxIsKBBggEBACH5BAEKAAEALAAAAAAFAAUAgetkQAAAAAAAAAAAAAgLAAEIHEiwoEGCAQEAOw==';

type FileChoice={name:string;mimeType:string;buffer:Buffer};

function imageFile(name:string,source:string):FileChoice {
  return {name,mimeType:source.slice(5,source.indexOf(';')),buffer:Buffer.from(source.split(',')[1],'base64')};
}

async function chooseFiles(page:Page,button:Locator,files:FileChoice|FileChoice[]){
  const [chooser]=await Promise.all([page.waitForEvent('filechooser'),button.click()]);
  await chooser.setFiles(files);
}

async function picture(page:Page,color:string){
  return page.evaluate(fill=>{
    const canvas=document.createElement('canvas');
    canvas.width=12;canvas.height=12;
    const drawing=canvas.getContext('2d')!;
    drawing.fillStyle=fill;drawing.fillRect(0,0,12,12);
    return canvas.toDataURL('image/png');
  },color);
}

test('the visual block uploads image and GIF art and builds ordered poses that animate in OBS',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  await page.goto(live+'/streamer/?tab=overlay');
  const [closed,open]=await Promise.all([picture(page,'#192070'),picture(page,'#e8457f')]);
  await page.getByRole('button',{name:'Layout and blocks',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Layout and blocks'});
  await dialog.getByRole('button',{name:'Edit Talking head or visualizer',exact:true}).click();
  const block=dialog.getByRole('group',{name:'Settings for Talking head or visualizer'});
  const graphic=block.getByRole('combobox',{name:'Graphic',exact:true});
  const preview=dialog.getByRole('region',{name:'Live block layout preview'});
  const media=preview.getByRole('img',{name:'Custom reactive avatar'});

  await graphic.selectOption('bars');
  await chooseFiles(page,block.getByRole('button',{name:'Upload image',exact:true}),imageFile('portrait.png',closed));
  await expect(media).toHaveAttribute('src',closed);
  await expect(media).toHaveAttribute('data-asset-mode','single-image');
  await graphic.selectOption('circle');
  await expect(preview.locator('.overlay-visual canvas')).toBeVisible();
  await expect(media).toHaveCount(0);
  await graphic.selectOption('avatar');
  await expect(media).toHaveAttribute('src',closed);

  await chooseFiles(page,block.getByRole('button',{name:'Upload GIF',exact:true}),imageFile('motion.gif',gif));
  await expect(media).toHaveAttribute('src',gif);
  const openHead=block.getByRole('button',{name:'Create talking head',exact:true});
  await openHead.click();
  const head=page.getByRole('dialog',{name:'Create talking head',exact:true});
  const choosePoses=head.getByRole('button',{name:'Choose pose images',exact:true});
  const apply=head.getByRole('button',{name:'Apply head changes',exact:true});
  await chooseFiles(page,choosePoses,imageFile('one-pose.png',closed));
  await expect(head.getByRole('alert')).toContainText('Choose two to four pose images');
  await expect(apply).toBeDisabled();
  await head.getByRole('button',{name:'Cancel',exact:true}).click();
  await expect(media).toHaveAttribute('src',gif);
  await openHead.click();
  await chooseFiles(page,choosePoses,[
    imageFile('open.png',open),imageFile('closed.png',closed),
  ]);
  await expect(head.locator('.head-state-list li')).toHaveCount(2);
  await head.getByRole('button',{name:'Move Talking earlier',exact:true}).click();
  const pose=head.getByRole('img',{name:'Custom reactive avatar'});
  await head.getByRole('button',{name:'Idle',exact:true}).click();
  await expect(pose).toHaveAttribute('src',closed);
  await head.getByRole('button',{name:'Normal',exact:true}).click();
  await expect(pose).toHaveAttribute('src',open);
  await apply.click();
  await expect(media).toHaveAttribute('src',closed);
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  const saved=()=>heart.requests.find(row=>row.path==='/api/live/appearance')?.body;
  await expect.poll(saved).toMatchObject({custom_assets:[closed,open],visualizer:'avatar'});
  await page.reload();
  await expect(page.getByRole('region',{name:'Draft overlay preview'}).getByRole('img',{name:'Custom reactive avatar'})).toHaveAttribute('src',closed);

  const wav=silentWav(7);
  // Give OBS an idle period, then an audible sine wave to open the mouth.
  for(let offset=44+24000*2;offset<wav.length;offset+=2)
    wav.writeInt16LE(Math.round(7500*Math.sin((offset-44)*Math.PI*330/24000)),offset);
  await page.route(HEART+'/api/audio/pose-preview.wav',route=>route.fulfill({
    headers:{'Access-Control-Allow-Origin':'*'},contentType:'audio/wav',body:wav,
  }));
  await page.goto(live+'/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  await page.locator('body').click({position:{x:2,y:2},force:true});
  const id='custom-poses-on-air',now=new Date().toISOString();
  heart.sockets.at(-1)!.send(JSON.stringify({
    type:'live_delivery',artwork:[closed,open],
    donation:{id,user:'Ada',text:'Dzięki!',amount:5,currency:'PLN',created_at:now,delivered_at:now,display_seconds:12,
      appearance:{...saved(),custom_assets:['mymio-art:0','mymio-art:1']}},
    outcome:{id,type:'donation_audio',audio_url:'/api/audio/pose-preview.wav',duration:7},
  }));
  const onAir=page.getByRole('img',{name:'Custom reactive avatar'});
  await expect(onAir).toHaveAttribute('data-asset-mode','two-state');
  await expect(onAir).toHaveAttribute('src',closed);
  await expect(onAir).toHaveAttribute('src',open);
  await expect(onAir).toHaveAttribute('data-state','talking');
});
