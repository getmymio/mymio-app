import {test,expect} from '@playwright/test';
import {HEART,liveSettings,mockHeart} from './heart-fixture';
import {createTemplateDesign,originalVariation,overlayTemplates,palettes,templateFormats,type Variation} from '../src/lib/overlay-templates';
import {defaultAppearance} from '../src/lib/streamer-defaults';
import {validOverlayBlocks} from '../src/lib/overlay-blocks';
import {createStockSound,stockSounds} from '../src/lib/overlay-stock-audio';

const editor=(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/streamer/?tab=overlay';

test('built-in intro sounds and looping backgrounds produce repeatable, unclipped WAV audio',async()=>{
  for(const cue of stockSounds){
    const first=Buffer.from(await createStockSound(cue).arrayBuffer());
    expect(Buffer.from(await createStockSound(cue).arrayBuffer()).equals(first)).toBe(true);
    expect(first.toString('ascii',0,4)).toBe('RIFF');
    expect(first.readUInt16LE(22)).toBe(1);
    expect(first.readUInt32LE(24)).toBe(24000);
    expect(first.length).toBe(44+Math.round(24000*cue.seconds)*2);
    let peak=0;
    for(let i=44;i<first.length;i+=2)peak=Math.max(peak,Math.abs(first.readInt16LE(i)));
    expect(peak).toBeGreaterThan(2048);
    expect(peak).toBeLessThan(29490);
    expect(Math.abs(first.readInt16LE(first.length-2)-first.readInt16LE(44))).toBeLessThan(1000);
  }
});

test('template gallery is private, searchable and reversible at phone width',async({page})=>{
  const heart=await mockHeart(page);
  await page.addInitScript(()=>localStorage.setItem('mymio-interface-mode','simple'));
  await page.setViewportSize({width:360,height:800});
  await page.goto(editor);
  const preview=page.getByRole('region',{name:'Draft overlay preview'});
  await expect(preview.getByText('Connected',{exact:true})).toBeVisible();
  const start=await preview.locator('.overlay-stage').getAttribute('class');
  await page.getByRole('button',{name:'Browse templates'}).click();
  const library=page.getByRole('dialog');
  await expect(library.getByRole('button',{name:/^Preview /})).toHaveCount(20);
  await library.getByRole('button',{name:'Character cards',exact:true}).click();
  await expect(library.getByRole('button',{name:/^Preview /})).toHaveCount(8);
  await library.getByRole('searchbox').fill('unknown name');
  await library.getByRole('button',{name:'Show all templates'}).click();
  await library.getByRole('searchbox').fill('from plock');
  await library.getByRole('button',{name:'Preview From Płock'}).click();
  await expect(library.locator('.avatar-plocek')).toBeVisible();
  await library.getByRole('button',{name:'Sample message'}).click();
  await library.getByLabel('Preview message').fill('Dzięki za pomoc!');
  await expect(library.locator('.overlay-message')).toHaveAttribute('aria-label','Dzięki za pomoc!');
  await library.getByRole('button',{name:'Replay motion'}).click();
  expect(heart.requests).toEqual([]);
  expect(await library.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await library.getByRole('button',{name:'Use this design'}).click();
  await expect(preview.locator('.avatar-plocek')).toBeVisible();
  await page.getByRole('button',{name:'Undo design'}).click();
  await expect(preview.locator('.overlay-stage')).toHaveAttribute('class',start!);
  expect(heart.requests).toEqual([]);
});

test('build from a draft and save a new named preset without overwriting the base',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto(editor);
  await expect(page.getByRole('region',{name:'Draft overlay preview'}).getByText('Connected',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Remix this design',exact:true}).click();
  const builder=page.getByRole('dialog');
  await expect(builder.getByRole('combobox',{name:'Starting template',exact:true})).toHaveValue('draft');
  await builder.getByRole('combobox',{name:'Starting template',exact:true}).selectOption('cat-cafe');
  await builder.getByRole('combobox',{name:'Layout',exact:true}).selectOption('Captions');
  await builder.getByRole('combobox',{name:'Color palette',exact:true}).selectOption('lagoon');
  await builder.getByRole('combobox',{name:'Graphic',exact:true}).selectOption('text');
  await builder.getByRole('combobox',{name:'Motion style',exact:true}).selectOption('still');
  await builder.getByRole('combobox',{name:'Apply design to',exact:true}).selectOption('new');
  await builder.getByRole('textbox',{name:'New preset name',exact:true}).fill('My quiet captions');
  await builder.getByRole('button',{name:'Create preset'}).click();
  await expect(page.getByLabel('Edit overlay style')).toContainText('My quiet captions');
  expect(heart.requests).toEqual([]);
  await page.getByRole('button',{name:/Save changes/i}).first().click();
  await expect.poll(()=>heart.requests.find(r=>r.path==='/api/live/settings')?.body.appearances).toEqual([
    expect.objectContaining({name:'My quiet captions',appearance:expect.objectContaining({accent:'#56e1cd',block_order:['supporter','message'],motion:'reduced'})})
  ]);
  expect(heart.requests.some(r=>r.path==='/api/live/appearance')).toBe(false);
  await page.reload();
  await page.getByLabel('Edit overlay style').selectOption({label:'My quiet captions'});
  await expect(page.getByRole('region',{name:'Draft overlay preview'}).locator('.overlay-stage')).toHaveAttribute('data-motion','reduced');
});

test('compares two private template previews and restores or resets each variation',async({page})=>{
  const heart=await mockHeart(page);
  await page.setViewportSize({width:360,height:740});
  await page.goto(editor);
  await page.getByRole('button',{name:'Browse templates',exact:true}).click();
  const library=page.getByRole('dialog');
  const open=async(name:string)=>library.getByRole('button',{name:'Preview '+name,exact:true}).click();
  const customize=()=>library.getByRole('button',{name:'Customize',exact:true}).click();
  const back=()=>library.getByRole('button',{name:'All templates',exact:true}).click();
  await open('Night Frequency');
  await customize();
  const controls=library.getByRole('combobox',{name:'Color palette',exact:true});
  const preview=library.getByRole('region',{name:'Private template preview'});
  const stage=preview.locator('.overlay-stage');
  const original=await stage.evaluate(node=>getComputedStyle(node).getPropertyValue('--accent').trim());
  expect(await preview.evaluate(el=>el.compareDocumentPosition(document.querySelector('.variation-controls')!)&Node.DOCUMENT_POSITION_FOLLOWING)).toBeTruthy();
  await controls.selectOption('orchid');
  await expect(stage).toHaveCSS('--accent',palettes.orchid.accent);
  await library.getByRole('button',{name:'View full preview'}).click();
  await expect(library.getByRole('heading',{name:'Night Frequency'})).toBeVisible();
  await expect(stage).toHaveCSS('--accent',palettes.orchid.accent);
  await back();
  await open('Arcade Ticket');
  await customize();
  await expect(controls).toHaveValue('original');
  await back();
  await open('Night Frequency');
  await expect(stage).toHaveCSS('--accent',palettes.orchid.accent);
  await customize();
  await library.getByRole('button',{name:'Reset adjustments'}).click();
  await expect(controls).toHaveValue('original');
  await expect(stage).toHaveCSS('--accent',original);
  await expect(library.getByRole('button',{name:'Reset adjustments'})).toBeDisabled();
  await expect(library.getByRole('button',{name:'Use this design in draft'})).toHaveAccessibleDescription(/Save changes/);
  expect(await library.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  expect(heart.requests).toEqual([]);
});

test('every template and generated layout has valid blocks and preserves the sound mix and artwork choices',()=>{
  const single={...defaultAppearance,block_order:['visual' as const]};
  const bareDraft={id:'draft',format:'Captions' as const,name:'My draft',description:'',design:single};
  expect(createTemplateDesign(bareDraft,{...originalVariation,graphic:'text'},single,true).block_order).toEqual(['message']);
  expect(createTemplateDesign(bareDraft,{...originalVariation,format:'Captions'},single,true).block_order).toEqual(['supporter','message']);
  const decorated={...defaultAppearance,font_family:'mono' as const,font_size:55,head_frame:'square' as const,block_order:['headline','visual','sticker','divider','message','note'] as typeof defaultAppearance.block_order};
  const draft={...bareDraft,design:decorated};
  for(const format of templateFormats){
    const layout=createTemplateDesign(draft,{...originalVariation,format},decorated,true);
    expect(validOverlayBlocks(layout)).toBe(true);
    expect(layout).toMatchObject({font_family:'mono',font_size:55,head_frame:'square'});
    expect(layout.block_order.filter(block=>block!=='visual')).toEqual(['headline','sticker','divider','message','note']);
  }
  const swap=createTemplateDesign(draft,{...originalVariation,graphic:'circle'},decorated,true);
  expect(swap.block_order).toEqual(decorated.block_order);
  expect(new Set(overlayTemplates.map(t=>t.id)).size).toBe(40);
  expect(new Set(overlayTemplates.map(t=>t.name)).size).toBe(40);
  for(const format of templateFormats)expect(overlayTemplates.filter(t=>t.format===format)).toHaveLength(8);
  const art='data:image/gif;base64,R0lGODlhAQABAIAAAAUEBA==';
  const current={...defaultAppearance,custom_assets:[art],sticker_asset:art,background_asset:art,soundtrack:{intro_mode:'inherit' as const,background_id:'saved-track',background_volume:.17}};
  for(const template of overlayTemplates){
    const normal=createTemplateDesign(template,originalVariation,current,true);
    expect(normal.soundtrack).toEqual(current.soundtrack);
    expect(normal.background_asset).toBe(art);
    expect(normal.sticker_asset).toBe(art);
    expect(normal.custom_assets).toEqual([art]);
    expect(validOverlayBlocks(normal)).toBe(true);
    for(const format of templateFormats){
      for(const graphic of ['text','avatar','waveform'] as const){
        const variation:Variation={...originalVariation,format,graphic,palette:'ice'};
        const custom=createTemplateDesign(template,variation,current,false);
        expect(validOverlayBlocks(custom)).toBe(true);
        expect(custom.accent).toBe(palettes.ice.accent);
        expect(custom.background_asset).toBeNull();
        expect(custom.sticker_asset).toBeNull();
        expect(custom.custom_assets).toEqual([]);
        expect(custom.block_order.includes('visual')).toBe(graphic!=='text');
      }
    }
  }
});

test('finds new designs by block or avatar and saves their live layout only when published',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto(editor);
  await page.getByRole('button',{name:'Browse templates'}).click();
  const library=page.getByRole('dialog');
  await library.getByRole('searchbox').fill('Shiba Inu');
  const shiba=library.getByRole('button',{name:'Preview Shiba Mail'});
  await expect(shiba.locator('.avatar-shiba')).toBeVisible();
  await shiba.click();
  await expect(library.locator('.overlay-stage [data-overlay-block=event]')).toHaveText('Special delivery');
  await library.getByRole('button',{name:'All templates'}).click();
  await expect(shiba).toBeFocused();
  await library.getByRole('searchbox').fill('');
  await library.getByRole('button',{name:'See all 8 broadcast templates'}).click();
  await expect(library.getByRole('button',{name:'Broadcast',exact:true})).toBeFocused();
  await library.getByRole('searchbox').fill('playback progress');
  await library.getByRole('button',{name:'Preview Flight Deck'}).click();
  await expect(library.locator('[data-overlay-block=channel]')).toHaveText('Flight deck');
  await expect(library.locator('[data-overlay-block=progress]')).toBeVisible();
  await library.getByRole('button',{name:'Use this design'}).click();
  expect(heart.requests).toEqual([]);
  await page.getByRole('button',{name:/Save changes/i}).first().click();
  await expect.poll(()=>heart.requests.find(r=>r.path==='/api/live/appearance')?.body).toMatchObject({
    block_order:['visual','channel','supporter','message','progress'],progress_style:'segments',channel_text:'Flight deck'
  });
});

test('a captions-only template can add and remove a talking head directly in the editor',async({page})=>{
  await mockHeart(page);
  await page.goto(editor);
  const preview=page.getByRole('region',{name:'Draft overlay preview'});
  await expect(preview.getByText('Connected',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Browse templates'}).click();
  const library=page.getByRole('dialog');
  await library.getByRole('button',{name:'Preview Open Subtitles'}).click();
  await library.getByRole('button',{name:'Use this design'}).click();
  const options=page.getByRole('group',{name:'Alert visualizer'});
  await expect(options.getByRole('button',{name:'No visualizer'})).toHaveAttribute('aria-pressed','true');
  await expect(preview.locator('.overlay-visual')).toHaveCount(0);
  await options.getByRole('button',{name:'Avatar',exact:true}).click();
  await expect(preview.locator('.overlay-visual')).toBeVisible();
  await expect(page.getByRole('button',{name:'Edit talking head'})).toBeVisible();
  await options.getByRole('button',{name:'No visualizer'}).click();
  await expect(preview.locator('.overlay-visual')).toHaveCount(0);
  await expect(preview.locator('.overlay-message')).toBeVisible();
});

test('template rehearsal plays its exit and restores the draft for another replay',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto(editor);
  await page.getByRole('button',{name:'Browse templates'}).click();
  const library=page.getByRole('dialog');
  await library.getByRole('button',{name:'Preview Golden Hour'}).click();
  const stage=library.locator('.overlay-stage');
  await page.clock.install();
  await library.getByRole('button',{name:'Replay motion'}).click();
  await page.clock.fastForward(3050);
  await expect(stage).toHaveClass(/is-exiting/);
  await page.clock.fastForward(1000);
  await expect(stage).not.toHaveClass(/is-exiting/);
  expect(heart.requests).toEqual([]);
});

test('redesigning an existing overlay keeps its custom copy, sticker and calibrated mouth images',async({page})=>{
  const heart=await mockHeart(page);
  const art='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAYAAABWKLW/AAAAFElEQVR4nGO8virxPwMUMMEYGBwAaZkC56wX0rgAAAAASUVORK5CYII=';
  const saved={...defaultAppearance,block_order:['headline','visual','sticker','message','divider','note'],custom_assets:[art,art],
    headline_text:'Hi {{name}}',note_text:'See you soon!',font_family:'mono',font_size:47,sticker_asset:art,head_pan_x:15,head_pan_y:-6,head_zoom:1.3,head_rotation:10,head_flip:true,head_hue:23,head_sensitivity:1.5};
  await page.route(HEART+'/api/live/appearance',route=>route.request().method()==='GET'?route.fulfill({json:saved}):route.fallback());
  await page.goto(editor);
  const preview=page.getByRole('region',{name:'Draft overlay preview'});
  await expect(preview.locator('.overlay-block-note')).toHaveText('See you soon!');
  await page.getByRole('button',{name:'Browse templates'}).click();
  const library=page.getByRole('dialog');
  await library.getByRole('button',{name:'Remix this design'}).click();
  await expect(library.getByRole('combobox',{name:'Starting template'})).toHaveValue('draft');
  await library.getByRole('combobox',{name:'Layout',exact:true}).selectOption('Broadcast');
  await expect(library.locator('.overlay-stage')).toHaveCSS('--overlay-font-size','47px');
  await library.getByRole('combobox',{name:'Graphic',exact:true}).selectOption('bars');
  await expect(library.locator('.overlay-block-note')).toHaveText('See you soon!');
  await expect(library.locator('.overlay-block-sticker img')).toHaveAttribute('src',art);
  await expect(library.locator('.overlay-block-headline')).toHaveText('Hi Nova');
  await library.getByRole('button',{name:'Close design library'}).click();
  await expect(preview.locator('.talking-head')).toBeVisible();
  expect(heart.requests).toEqual([]);
  await page.getByRole('button',{name:'Browse templates'}).click();
  await library.getByRole('button',{name:'Preview From Płock'}).click();
  await expect(library.locator('.head-framing')).toHaveAttribute('style',/scale\(-1\.3, 1\.3\)/);
  await library.getByRole('checkbox',{name:'Keep my uploaded artwork'}).uncheck();
  await expect(library.locator('.head-framing')).toHaveAttribute('style',/scale\(1, 1\)/);
  await library.getByRole('checkbox',{name:'Keep my uploaded artwork'}).check();
  await library.getByRole('button',{name:'Use this design'}).click();
  await page.getByRole('button',{name:/Save changes/i}).first().click();
  await expect.poll(()=>heart.requests.find(r=>r.path==='/api/live/appearance')?.body).toMatchObject({
    custom_assets:[art,art],head_motion:'sway',head_pan_x:15,head_pan_y:-6,head_zoom:1.3,head_rotation:10,head_flip:true,head_hue:23,head_sensitivity:1.5
  });
});

test('named overlay variations get distinct suggestions and keep the typed name while browsing',async({page})=>{
  const heart=await mockHeart(page);
  const preset={id:'evening',name:'Golden Hour',appearance:defaultAppearance};
  await page.route(HEART+'/api/live/settings',route=>route.request().method()==='GET'?route.fulfill({json:{...liveSettings,appearances:[preset]}}):route.fallback());
  await page.goto(editor);
  await expect(page.getByLabel('Edit overlay style')).toContainText('Golden Hour');
  await page.getByRole('button',{name:'Browse templates'}).click();
  const library=page.getByRole('dialog');
  await library.getByRole('button',{name:'Preview Golden Hour'}).click();
  await library.getByRole('combobox',{name:'Apply design to'}).selectOption('new');
  const field=library.getByRole('textbox',{name:'New preset name'});
  await expect(field).toHaveValue('Golden Hour (2)');
  await field.fill('  GOLDEN HOUR ');
  await expect(field).toHaveAttribute('aria-invalid','true');
  await expect(library.getByRole('button',{name:'Create preset'})).toBeDisabled();
  await field.fill('My end-of-stream alert');
  await library.getByRole('button',{name:'Customize'}).click();
  await library.getByRole('combobox',{name:'Starting template'}).selectOption('cat-cafe');
  await library.getByRole('button',{name:'All templates'}).click();
  await library.getByRole('button',{name:'Preview Night Frequency'}).click();
  await expect(field).toHaveValue('My end-of-stream alert');
  await library.getByRole('button',{name:'Create preset'}).click();
  await page.getByRole('button',{name:/Save changes/i}).first().click();
  await expect.poll(()=>heart.requests.find(r=>r.path==='/api/live/settings')?.body.appearances).toEqual([
    expect.objectContaining({id:'evening',name:'Golden Hour'}),expect.objectContaining({name:'My end-of-stream alert'})
  ]);
});

test('discarding the overlay draft also retires Undo for its replaced design',async({page})=>{
  const heart=await mockHeart(page);
  page.on('dialog',dialog=>dialog.accept());
  await page.goto(editor);
  const preview=page.getByRole('region',{name:'Draft overlay preview'});
  await expect(preview.getByText('Connected',{exact:true})).toBeVisible();
  const savedClass=await preview.locator('.overlay-stage').getAttribute('class');
  await page.getByRole('button',{name:'Voice bar',exact:true}).click();
  await page.getByRole('button',{name:'Browse templates'}).click();
  const library=page.getByRole('dialog');
  await library.getByRole('button',{name:'Preview From Płock'}).click();
  await library.getByRole('button',{name:'Use this design'}).click();
  await expect(page.getByRole('button',{name:'Undo design'})).toBeVisible();
  await page.getByRole('button',{name:'Discard draft',exact:true}).click();
  await page.getByRole('dialog',{name:'Discard Streamer draft?'}).getByRole('button',{name:'Discard unsaved changes'}).click();
  await expect(preview.locator('.overlay-stage')).toHaveAttribute('class',savedClass!);
  await expect(page.getByRole('button',{name:'Undo design'})).toHaveCount(0);
  expect(heart.requests).toEqual([]);
});
