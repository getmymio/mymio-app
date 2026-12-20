import {expect, test} from '@playwright/test';
import {HEART, mockHeart, silentWav} from './heart-fixture';

const id='a'.repeat(32);
const prepareId='b'.repeat(32);
const exportId='c'.repeat(32);
const root='/api/studio/video/sources';
const sourceUrl=root+'/'+id;
const entry=(process.env.MYMIO_STUDIO_TEST_ENTRY??((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/studio/'))+'?tool=video';
const source={id,name:'Tournament.mp4',duration:46,width:320,height:180,has_audio:true,media_url:sourceUrl+'/media'};

test('suggestions are reviewable after reload and export only the cuts the editor picks',async({page})=>{
  await mockHeart(page);
  await page.route(HEART+root,route=>route.fulfill({json:{sources:[source]}}));
  await page.route(HEART+sourceUrl,route=>route.fulfill({json:source}));
  await page.route(HEART+source.media_url,route=>route.fulfill({contentType:'audio/wav',body:silentWav(46)}));
  const cue={start:20.5,end:22,text:'Cześć widzowie.'};
  const clips=[{start:20,end:23,title:'The final call',reason:'Raised voice.'},
    {start:2,end:7,title:'Opening play',reason:'Picture change.'}];
  let writes:unknown[]=[];
  await page.route(HEART+sourceUrl+'/prepare',async route=>{
    writes.push(route.request().postDataJSON());
    await route.fulfill({json:{id:prepareId,status:'queued'}});
  });
  await page.route(HEART+'/api/jobs/'+prepareId,route=>route.fulfill({json:{id:prepareId,status:'complete',
    result:{start:0,end:46,mode:'highlights',audio_track:0,clips,methods:['Scene changes','Whisper'],notices:[],
      analyses:[{start:20,end:23,language:'pl',cues:[cue],suggestions:[]}]}}}));
  await page.route(HEART+sourceUrl+'/export',async route=>{
    writes.push(route.request().postDataJSON());
    await route.fulfill({json:{id:exportId,status:'queued'}});
  });
  const output='/api/studio/video/exports/'+exportId;
  await page.route(HEART+'/api/jobs/'+exportId,route=>route.fulfill({json:{id:exportId,status:'complete',
    result:{duration:3,video_url:output+'/video',vertical_url:output+'/vertical',srt_url:output+'/captions'}}}));
  await page.goto(entry);
  await page.getByRole('combobox',{name:'Recent recordings'}).selectOption(id);
  await page.getByText('Exact times',{exact:true}).click();
  await page.getByLabel('In point',{exact:true}).fill('0');
  await page.getByLabel('Out point',{exact:true}).fill('1');
  await page.getByRole('button',{name:'Add to edit',exact:true}).click();
  const cuts=page.getByRole('list',{name:'Cuts in export order'});
  await expect(cuts).toContainText('Cut 1');
  const tools=page.getByRole('tab',{name:'Tools',exact:true});
  const cut=page.getByRole('tab',{name:'Cut',exact:true});
  await tools.click();
  await page.getByRole('button',{name:'Make an edit draft',exact:true}).click();
  await page.getByRole('button',{name:'Prepare draft',exact:true}).click();
  await expect(page.getByRole('button',{name:'Review suggested cuts'})).toBeEnabled();
  await cut.click();
  await expect(cuts).toContainText('Cut 1');
  expect(writes).toHaveLength(1);
  await page.reload();
  await tools.click();
  await page.getByRole('button',{name:'Review suggested cuts'}).click();
  const review=page.getByRole('dialog',{name:'Suggested edit'});
  await expect(review.getByLabel('Current cuts')).toHaveValue('append');
  await review.getByLabel('Current cuts').selectOption('replace');
  await expect(review.getByRole('button',{name:'Use draft and export'})).toBeDisabled();
  await review.getByRole('checkbox',{name:/Opening play/}).uncheck();
  await review.getByRole('checkbox',{name:/Replace the current cuts/}).check();
  await review.getByLabel('Draft export framing').selectOption('channel_pair');
  await review.getByRole('button',{name:'Preview suggestion 1'}).click();
  await page.getByRole('button',{name:'Review suggested cuts'}).click();
  await expect(review.getByLabel('Draft export framing')).toHaveValue('channel_pair');
  await expect(review.getByRole('checkbox',{name:/Opening play/})).not.toBeChecked();
  await expect(review.getByRole('checkbox',{name:/Replace the current cuts/})).toBeChecked();
  await review.getByRole('button',{name:'Use draft and export'}).click();
  await expect(page.getByRole('link',{name:'Download vertical video'})).toHaveAttribute('href',new RegExp(output+'/vertical$'));
  await cut.click();
  await expect(cuts).toContainText('The final call');
  await expect(cuts.getByRole('listitem')).toHaveCount(1);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toMatchObject({ranges:[{start:20,end:23}],format:'channel_pair',captions:[cue]});
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(cuts).toContainText('Cut 1');
});
