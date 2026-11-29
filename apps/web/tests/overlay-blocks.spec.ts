import {test,expect,type Locator} from '@playwright/test';
import {appearance,mockHeart} from './heart-fixture';
import {overlayFrameReader} from '../src/lib/overlay-artwork';

const live=process.env.MYMIO_TEST_PACKAGED_LIVE==='1'?'/live':'';
// Two differently colored frames, 100 ms each, looped indefinitely.
const gif='data:image/gif;base64,R0lGODlhBQAFAIEAAAJV/wAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAABQAFAAAICwABCBxIsKBBggEBACH5BAEKAAEALAAAAAAFAAUAgetkQAAAAAAAAAAAAAgLAAEIHEiwoEGCAQEAOw==';

async function addBlock(dialog:Locator,name:string){
  await dialog.getByRole('button',{name:'Add a block',exact:true}).click();
  await dialog.getByRole('button',{name:'Add '+name,exact:true}).click();
}

test('the layout editor adds, reorders and saves custom blocks and a GIF',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto(live+'/streamer/?tab=overlay');
  await page.getByRole('button',{name:'Layout and blocks',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Layout and blocks'});
  await dialog.getByRole('button',{name:'Graphic on right',exact:true}).click();
  await addBlock(dialog,'Headline');
  await dialog.getByLabel('Headline text',{exact:true}).fill('Cheers, {{name}}!');
  await expect(dialog.getByRole('region',{name:'Live block layout preview'}).locator('.overlay-block-headline')).toHaveText('Cheers, Nova!');
  await dialog.getByRole('button',{name:'Move Headline up'}).click();
  await addBlock(dialog,'Sticker or GIF');
  await dialog.getByLabel('Upload sticker image or GIF').setInputFiles({name:'sticker.gif',mimeType:'image/gif',buffer:Buffer.from(gif.split(',')[1],'base64')});
  await expect(dialog.getByRole('img',{name:'Your sticker'})).toHaveAttribute('src',gif);
  await dialog.getByRole('button',{name:'Edit Supporter and amount',exact:true}).click();
  await dialog.getByRole('button',{name:'Remove Supporter and amount'}).click();
  await expect(dialog.getByRole('list',{name:'Overlay block order'}).getByRole('listitem')).toHaveCount(4);
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.find(row=>row.path==='/api/live/appearance')?.body).toMatchObject({
    headline_text:'Cheers, {{name}}!',block_layout:'media-right',block_order:['visual','headline','message','sticker'],sticker_asset:gif,
  });
  await page.reload();
  const preview=page.getByRole('region',{name:'Draft overlay preview'});
  await expect(preview.locator('.overlay-block-headline')).toContainText('Cheers,');
  await expect(preview.locator('.overlay-block-sticker img')).toHaveAttribute('src',gif);
  await expect(preview.locator('.overlay-donor')).toHaveCount(0);
});

test('a fixed OBS wrapper arranges the live content, substitutes tokens and respects reduced motion',async({page,baseURL})=>{
  const heart=await mockHeart(page);
  const sourceURL=new URL(live+'/overlay/',baseURL);
  await page.setViewportSize({width:1920,height:1080});
  await page.setContent(`<iframe id="source" title="Stream alert" style="position:fixed;inset:0;border:0;width:100%;height:100%" src="${sourceURL.href}"></iframe>`);
  const frame=page.frameLocator('#source');
  const source=frame.locator('.obs-overlay');
  await expect(source).toHaveAttribute('data-connected','true');
  const style={...appearance,block_layout:'media-left',block_order:['headline','visual','message','sticker','divider','note'],
    headline_text:'Welcome {{name}}',note_text:'Thank you for {{amount}}',sticker_asset:gif,motion:'system',block_gap:10,panel_padding:18};
  const send=(design:unknown)=>page.evaluate(data=>{
    (document.querySelector('iframe') as HTMLIFrameElement).contentWindow!.postMessage({type:'mymio:overlay-design',appearance:data.design},data.origin);
  },{design,origin:sourceURL.origin});
  await send({...style,block_order:['sticker','unknown']});
  await expect(source).toHaveAttribute('data-wrapper-design','false');
  await send(style);
  await expect(source).toHaveAttribute('data-wrapper-design','true');
  const id='blocks-on-air',now=new Date().toISOString();
  heart.sockets.at(-1)!.send(JSON.stringify({type:'live_delivery',donation:{id,user:'Ada',text:'Dzięki!',amount:5,currency:'PLN',appearance,created_at:now,delivered_at:now,display_seconds:35},outcome:{id,type:'donation_audio',audio_url:null}}));
  await expect(frame.locator('.overlay-block-headline')).toHaveText('Welcome Ada');
  await expect(frame.locator('.overlay-block-note')).toContainText('5.00');
  await expect(frame.locator('.overlay-message')).toHaveText('Dzięki!');
  await expect(frame.locator('.overlay-block-sticker img')).toBeVisible();
  await expect(frame.locator('.overlay-stage')).toHaveCSS('padding-top','18px');
  await expect(frame.locator('.overlay-block-column')).toHaveCSS('row-gap','10px');
  const visual=await frame.locator('.overlay-visual').boundingBox(),caption=await frame.locator('.overlay-message').boundingBox();
  expect(visual!.x+visual!.width).toBeLessThanOrEqual(caption!.x);
  const stickerDesign={...style,block_order:['headline','sticker','message','note'],caption_color:'#172332'};
  await send(stickerDesign);
  await expect(frame.locator('.overlay-block-split > .overlay-block-sticker')).toBeVisible();
  await expect(frame.locator('.overlay-block-note')).toHaveCSS('color','rgb(23, 35, 50)');
  const sticker=await frame.locator('.overlay-block-sticker img').boundingBox(), nextCaption=await frame.locator('.overlay-message').boundingBox();
  expect(sticker!.x+sticker!.width).toBeLessThanOrEqual(nextCaption!.x);
  await send({...stickerDesign,width:320});
  await expect(frame.locator('.overlay-block-split')).toHaveCount(0);
  await expect(frame.locator('.overlay-stage > [data-overlay-block]').first()).toHaveAttribute('data-overlay-block','headline');
  await page.emulateMedia({reducedMotion:'reduce'});
  await expect(frame.locator('.overlay-block-sticker img')).toHaveCount(0);
  await expect(frame.locator('.overlay-block-sticker svg')).toBeVisible();
});

test('the OBS source renders supporter blocks from the delivered alert and tracks silent playback',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto(live+'/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  const at=new Date().toISOString(),id='supporter-details',design={...appearance,
    block_order:['channel','event','initials','amount','timestamp','progress'],event_donation_text:'Wsparcie',
    event_reply_text:'Głos czatu',channel_text:'@Miło',amount_style:'ticket',progress_style:'segments',
    timestamp_format:'12h',initials_shape:'rounded'};
  heart.sockets.at(-1)!.send(JSON.stringify({type:'live_delivery',donation:{id,user:'Łucja Żuk',text:'Hej!',
    amount:25,currency:'PLN',appearance:design,created_at:at,delivered_at:at,display_seconds:30},
    outcome:{id,type:'donation_audio',audio_url:null}}));
  await expect(page.locator('[data-overlay-block="initials"]')).toHaveText('ŁŻ');
  await expect(page.locator('.overlay-block-amount.amount-ticket')).toContainText('25');
  await expect(page.locator('.overlay-block-event')).toHaveText('Wsparcie');
  await expect(page.locator('.overlay-block-channel')).toHaveText('@Miło');
  await expect(page.locator('.overlay-block-time time')).toHaveAttribute('datetime',at);
  const fill=page.locator('.overlay-block-progress.meter-segments span');
  await expect.poll(()=>fill.evaluate(el=>el.getAnimations().some(animation=>Number(animation.currentTime)>100))).toBe(true);
});

test('the block editor switches its example from a donation to a reply and can pin the supporter initials',async({page})=>{
  await mockHeart(page);
  await page.goto(live+'/streamer/?tab=overlay');
  await page.getByRole('button',{name:'Layout and blocks',exact:true}).click();
  const editor=page.getByRole('dialog',{name:'Layout and blocks'}), preview=editor.getByRole('region',{name:'Live block layout preview'});
  await editor.getByRole('button',{name:'Edit Talking head or visualizer',exact:true}).click();
  await editor.getByRole('button',{name:'Remove Talking head or visualizer'}).click();
  await editor.getByRole('button',{name:'Graphic on left'}).click();
  await addBlock(editor,'Supporter initials');
  await expect(preview.locator('.overlay-block-split > [data-overlay-block="initials"]')).toHaveText('N');
  await addBlock(editor,'Amount badge');
  await expect(preview.locator('.overlay-block-amount')).toContainText('15');
  await addBlock(editor,'Alert label');
  await editor.getByRole('textbox',{name:'Reply label'}).fill('Głos czatu');
  await editor.getByRole('button',{name:'Preview AI reply'}).click();
  await expect(preview.locator('.overlay-block-amount')).toHaveText('Głos czatu');
  await expect(preview.locator('.overlay-block-event')).toHaveText('Głos czatu');
  await editor.getByRole('button',{name:'Preview donation'}).click();
  await expect(preview.locator('.overlay-block-event')).toHaveText('Donation');
});

test('Open Mic pins its microphone beside the caption in the gallery and layout editor',async({page})=>{
  await mockHeart(page);
  await page.goto(live+'/streamer/?tab=overlay');
  await page.getByRole('button',{name:'Browse templates'}).click();
  await page.getByRole('button',{name:'Preview Open Mic',exact:true}).click();
  const gallery=page.getByRole('dialog',{name:'Open Mic',exact:true});
  const mic=gallery.locator('.overlay-block-sticker svg'), caption=gallery.locator('.overlay-message');
  await expect(mic).toBeVisible();
  const left=await mic.boundingBox(),leftText=await caption.boundingBox();
  expect(left!.x+left!.width).toBeLessThanOrEqual(leftText!.x);
  await gallery.getByRole('button',{name:'Customize'}).click();
  const builder=page.getByRole('dialog',{name:'Remix this design'});
  await builder.getByLabel('Color palette').selectOption('paper');
  await builder.getByRole('button',{name:'Use this design'}).click();
  await page.getByRole('button',{name:'Layout and blocks'}).click();
  const editor=page.getByRole('dialog',{name:'Layout and blocks'});
  await editor.getByRole('button',{name:'Edit Sticker or GIF',exact:true}).click();
  await expect(editor.getByRole('button',{name:'Move Sticker or GIF down'})).toBeDisabled();
  await editor.getByRole('button',{name:'Graphic on right'}).click();
  await addBlock(editor,'Footer text');
  const preview=editor.getByRole('region',{name:'Live block layout preview'});
  await expect(preview.locator('.overlay-block-note')).toHaveCSS('color','rgb(23, 35, 50)');
  const right=await preview.locator('.overlay-block-sticker svg').boundingBox(),rightText=await preview.locator('.overlay-message').boundingBox();
  expect(rightText!.x+rightText!.width).toBeLessThanOrEqual(right!.x);
});

test('a repeated sticker reference resolves to the original GIF on each socket',()=>{
  const read=overlayFrameReader();
  const frame={type:'live_delivery',donation:{appearance:{sticker_asset:'mymio-art:0'}}};
  expect(read(JSON.stringify({...frame,artwork:[gif]})).donation.appearance.sticker_asset).toBe(gif);
  expect(read(JSON.stringify(frame)).donation.appearance.sticker_asset).toBe(gif);
  expect(overlayFrameReader()(JSON.stringify(frame)).donation.appearance.sticker_asset).toBeNull();
});

test('on a phone the live block preview and edit controls fit the modal',async({page})=>{
  await mockHeart(page);
  await page.setViewportSize({width:320,height:680});
  await page.goto(live+'/streamer/?tab=overlay');
  await page.getByRole('button',{name:'Layout and blocks',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Layout and blocks'});
  const preview=dialog.getByRole('region',{name:'Live block layout preview'});
  await expect(preview).toBeInViewport();
  expect((await preview.boundingBox())!.height).toBeLessThan(165);
  await addBlock(dialog,'Footer text');
  await dialog.getByLabel('Footer text',{exact:true}).fill('Thank you, {{name}}');
  await expect(preview.locator('.overlay-block-note')).toHaveText('Thank you, Nova');
  expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await expect(dialog).toBeHidden();
});

test('edits an avatar in its row and restores a removed block without losing its wording',async({page})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  await page.setViewportSize({width:390,height:824});
  await page.goto(live+'/streamer/?tab=overlay');
  await page.getByRole('button',{name:'Layout and blocks',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Layout and blocks'}), preview=dialog.getByRole('region',{name:'Live block layout preview'});
  const add=dialog.getByRole('button',{name:'Add a block',exact:true});
  await expect(dialog.getByRole('slider',{name:'Panel padding',exact:true})).toBeHidden();
  await expect(dialog.getByRole('group',{name:'Available blocks'})).toBeHidden();
  await dialog.getByRole('button',{name:'Preview AI reply'}).click();
  await expect(preview.locator('.overlay-donor')).toContainText('AI reply');
  await add.click();
  await dialog.getByRole('button',{name:'Add Headline',exact:true}).focus();
  await page.keyboard.press('Escape');
  await expect(add).toBeFocused();
  await addBlock(dialog,'Headline');
  const headline=dialog.getByRole('button',{name:'Edit Headline',exact:true});
  await expect(headline).toBeFocused();
  await dialog.getByLabel('Headline text',{exact:true}).fill('Hello, {{name}}!');
  await dialog.getByRole('button',{name:'Remove Headline',exact:true}).click();
  await expect(headline).toBeHidden();
  await dialog.getByRole('button',{name:'Restore Headline',exact:true}).click();
  await expect(dialog.getByLabel('Headline text',{exact:true})).toHaveValue('Hello, {{name}}!');
  const blocks=dialog.getByRole('list',{name:'Overlay block order'}), order=await blocks.locator('[data-edit-block]').evaluateAll(buttons=>buttons.map(button=>button.getAttribute('data-edit-block')));
  await dialog.getByRole('button',{name:'Start with just a message'}).click();
  await expect(blocks.getByRole('listitem')).toHaveCount(1);
  await expect(dialog.getByRole('button',{name:'Remove Spoken message'})).toBeDisabled();
  await dialog.getByRole('button',{name:'Restore previous blocks'}).click();
  expect(await blocks.locator('[data-edit-block]').evaluateAll(buttons=>buttons.map(button=>button.getAttribute('data-edit-block')))).toEqual(order);
  await expect(preview.locator('.overlay-block-headline')).toContainText('Hello, ');
  await dialog.getByRole('button',{name:'Edit Talking head or visualizer',exact:true}).click();
  await dialog.getByRole('combobox',{name:'Graphic',exact:true}).selectOption('bars');
  await expect(preview.locator('.overlay-visual .talking-head')).toHaveCount(0);
  await dialog.getByRole('combobox',{name:'Graphic',exact:true}).selectOption('avatar');
  await dialog.getByRole('button',{name:'Choose block avatar'}).click();
  await page.getByRole('dialog',{name:'Choose an avatar'}).getByRole('button',{name:'Plocek',exact:true}).click();
  await expect(preview.locator('.avatar-plocek')).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Choose block avatar'})).toBeFocused();
});

test('removing a sticker during a slow upload cancels its pending draft change',async({page})=>{
  await mockHeart(page);
  await page.addInitScript(()=>{
    const read=FileReader.prototype.readAsDataURL;
    FileReader.prototype.readAsDataURL=function(file){
      if(file instanceof File && file.name==='delayed.gif'){
        Object.assign(window,{finishStickerRead:()=>read.call(this,file)});
      }else read.call(this,file);
    };
  });
  await page.goto(live+'/streamer/?tab=overlay');
  await page.getByRole('button',{name:'Layout and blocks',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Layout and blocks'});
  await addBlock(dialog,'Sticker or GIF');
  await dialog.getByLabel('Upload sticker image or GIF').setInputFiles({name:'delayed.gif',mimeType:'image/gif',buffer:Buffer.from(gif.split(',')[1],'base64')});
  await expect(dialog.getByRole('button',{name:'Done',exact:true})).toBeDisabled();
  await dialog.getByRole('button',{name:'Remove Sticker or GIF'}).click();
  await expect(dialog.getByRole('button',{name:'Done',exact:true})).toBeEnabled();
  await page.evaluate(()=>(window as unknown as {finishStickerRead:()=>void}).finishStickerRead());
  await addBlock(dialog,'Sticker or GIF');
  await expect(dialog.getByRole('region',{name:'Live block layout preview'}).locator('.overlay-block-sticker svg')).toBeVisible();
  await expect(dialog.getByRole('img',{name:'Your sticker'})).toHaveCount(0);
});
