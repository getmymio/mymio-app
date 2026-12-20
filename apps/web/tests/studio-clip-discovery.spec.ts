import {test,expect} from '@playwright/test';
import {mockHeart,HEART,silentWav} from './heart-fixture';

test('a silent clip can be discovered, framed, and given its own channel copy',async({page})=>{
  const id='2'.repeat(32),job='3'.repeat(32),base=HEART+'/api/studio/video',path='/api/studio/video/sources/'+id;
  const source={id,name:'Silent round.mp4',duration:40,width:320,height:180,has_audio:false,media_url:path+'/media',origin:'obs_replay'};
  await mockHeart(page);
  await page.route(base+'/sources',route=>route.fulfill({json:{sources:[source]}}));
  await page.route(HEART+path,route=>route.fulfill({json:source}));
  await page.route(HEART+source.media_url,route=>route.fulfill({contentType:'audio/wav',body:silentWav(40)}));
  await page.route(HEART+path+'/scout',route=>route.fulfill({json:{id:job,status:'queued'}}));
  await page.route(HEART+'/api/jobs/'+job,route=>route.fulfill({json:{id:job,status:'complete',result:{
    start:0,end:40,methods:['Scene changes'],notice:'',moments:[{time:23,evidence:['Picture change']}]}}}));
  let sent:Record<string,unknown>|null=null;
  await page.route(base+'/channel-copy',route=>{
    sent=route.request().postDataJSON();
    return route.fulfill({json:{clip_title:'The final second',short_title:'One second left',description:'The buzzer goes.'}});
  });
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/')+'?tool=video');
  await page.getByLabel('Recent recordings',{exact:true}).selectOption(id);
  const panel=(name:string)=>page.getByRole('tab',{name,exact:true});
  const cuts=page.getByRole('list',{name:'Cuts in export order'}).getByRole('listitem');
  await expect(cuts).toHaveText([/Full replay/]);
  await panel('Tools').click();
  const finder=page.getByRole('region',{name:'Find clip moments'});
  await finder.getByRole('button',{name:'Scan for moments'}).click();
  await expect(finder.getByText('0:23 · Picture change')).toBeVisible();
  await finder.getByLabel('Clip length').selectOption('10');
  await expect(finder.getByText('Clip 0:17–0:27')).toBeVisible();
  await finder.getByRole('button',{name:'Add cut',exact:true}).click();
  await expect(finder.getByRole('button',{name:'Added'})).toBeDisabled();
  await panel('Cut').click();
  await expect(cuts).toHaveText([/Picture change/]);
  await panel('Export').click();
  await page.getByText('Prepare titles and description',{exact:true}).click();
  await expect(page.getByRole('button',{name:'Draft channel copy'})).toBeDisabled();
  await page.getByLabel('Editor note').fill('The buzzer goes.');
  await page.getByRole('button',{name:'Draft channel copy'}).click();
  await expect(page.getByRole('textbox',{name:'Shorts title',exact:true})).toHaveValue('One second left');
  expect(sent).toEqual({transcript:'',notes:'The buzzer goes.',language:'auto'});
  await page.getByRole('textbox',{name:'Landscape clip title',exact:true}).fill('Photo finish');
  await page.reload();
  await panel('Tools').click();
  await expect(finder.getByText('0:23 · Picture change')).toBeVisible();
  await panel('Export').click();
  await page.getByText('Prepare titles and description',{exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Landscape clip title',exact:true})).toHaveValue('Photo finish');
});
