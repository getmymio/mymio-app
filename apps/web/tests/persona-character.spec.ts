import {expect,test} from '@playwright/test';
import {openPersona} from './chat-dialog-helpers';
import {mockLiveExtras} from './live-extras-fixture';
import {HEART} from './heart-fixture';

const live=process.env.MYMIO_LIVE_TEST_PREFIX??'';

test('Live keeps questionnaire influence and grid changes in the draft until save',async({page})=>{
  const heart=await mockLiveExtras(page,{interfaceMode:'advanced'});
  await page.goto(live+'/streamer/?tab=chat');
  let editor=await openPersona(page);
  await editor.getByLabel('Persona name',{exact:true}).fill('Dry chess host');
  await editor.getByLabel('Persona question 1',{exact:true}).fill('Warm to new players, with dry chess jokes.');
  await editor.getByText('Character controls',{exact:true}).click();
  const influence=editor.getByRole('slider',{name:'Questionnaire influence'});
  const grid=editor.getByRole('group',{name:'Personality grid'});
  await expect(influence).toHaveValue('65');
  const box=await grid.boundingBox();
  expect(box).not.toBeNull();
  await grid.click({position:{x:Math.floor(box!.width*.75),y:Math.floor(box!.height*.75)}});
  const attitude=editor.getByRole('slider',{name:'Attitude & truthfulness'});
  const energy=editor.getByRole('slider',{name:'Energy & theatricality'});
  expect(Number(await attitude.inputValue())).toBeGreaterThan(40);
  expect(Number(await energy.inputValue())).toBeLessThan(-40);
  await grid.press('Home');
  await grid.press('ArrowRight');
  await grid.press('Shift+ArrowUp');
  await influence.press('End');
  await expect(attitude).toHaveValue('5');
  await expect(energy).toHaveValue('1');
  await expect(influence).toHaveValue('100');
  expect(heart.personas).toHaveLength(0);

  await page.reload();
  editor=await openPersona(page);
  await editor.getByText('Character controls',{exact:true}).click();
  await expect(editor.getByRole('slider',{name:'Attitude & truthfulness'})).toHaveValue('5');
  await expect(editor.getByRole('slider',{name:'Energy & theatricality'})).toHaveValue('1');
  await expect(editor.getByRole('slider',{name:'Questionnaire influence'})).toHaveValue('100');
  await editor.getByRole('button',{name:'Save AI persona',exact:true}).click();
  await expect(editor).toBeHidden();
  expect(heart.personas).toHaveLength(1);
  expect(heart.personas[0]).toMatchObject({name:'Dry chess host',answers:{q1:'Warm to new players, with dry chess jokes.'},
    character_controls:{fidelity:100,attitude:5,energy:1}});
});

test('a saved persona created before character controls can use and reset the defaults',async({page})=>{
  const heart=await mockLiveExtras(page,{interfaceMode:'advanced'});
  const date='2026-11-04T12:00:00Z';
  heart.personas.push({id:'returning',name:'Returning host',language:'en',answers:{q1:'Thoughtful and calm.'},
    created_at:date,updated_at:date,personalization:'prompt',is_ai:true});
  heart.chatSettings.persona_id='returning';
  let finishLoading!:()=>void;
  const loading=new Promise<void>(resolve=>{finishLoading=resolve;});
  await page.route(HEART+'/api/chat/personas',async route=>{
    if(route.request().method()==='GET')await loading;
    await route.fallback();
  });
  await page.goto(live+'/streamer/?tab=chat');
  try{await expect(page.getByRole('button',{name:'Create persona',exact:true})).toBeDisabled();}
  finally{finishLoading();}
  const editor=await openPersona(page);
  await editor.getByText('Character controls',{exact:true}).click();
  const influence=editor.getByRole('slider',{name:'Questionnaire influence'});
  await expect(influence).toHaveValue('65');
  await influence.press('Home');
  await expect(influence).toHaveValue('0');
  await editor.getByRole('button',{name:'Reset controls',exact:true}).click();
  await expect(influence).toHaveValue('65');
  await editor.getByRole('slider',{name:'Energy & theatricality'}).press('End');
  await editor.getByRole('button',{name:'Save AI persona',exact:true}).click();
  await expect(editor).toBeHidden();
  expect(heart.personas).toHaveLength(1);
  expect(heart.personas[0]).toMatchObject({id:'returning',answers:{q1:'Thoughtful and calm.'},
    character_controls:{fidelity:65,attitude:0,energy:100}});
});
