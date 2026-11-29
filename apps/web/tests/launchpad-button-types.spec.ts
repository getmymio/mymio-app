import {expect,test,type Page} from '@playwright/test';
import type {PadState,PadStep,PadTile} from '../src/components/launchpad-types';
import {mockHeart} from './heart-fixture';

const pause:PadStep={action:'queue_pause',value:true};
const resume:PadStep={action:'queue_pause',value:false};
const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const button=(tile:Partial<PadTile>&Pick<PadTile,'id'|'label'>):PadTile=>({icon:'play',color:'green',steps:[pause],...tile});
const defaults=[
  button({id:'hold',label:'Tap or hold mic',behavior:'hold',shortcut:'H',alternate_steps:[resume]}),
  button({id:'momentary',label:'Push to talk',behavior:'momentary',alternate_steps:[resume]}),
  button({id:'pair',label:'Room mic',behavior:'toggle',primary_option_label:'Mute room',toggle_options:[{label:'Unmute room',steps:[resume]}]}),
  button({id:'three',label:'Scene cycle',behavior:'toggle',primary_option_label:'Live',toggle_options:[{label:'Break',steps:[resume]},{label:'End',steps:[pause]}]}),
  button({id:'double',label:'Single or double',behavior:'double_tap',alternate_steps:[resume]}),
];

async function openBoard(page:Page,tiles=defaults,compact=false){
  const messages:{op:string;data:{tile_id?:string;gesture?:string;activation_id?:string;tiles?:PadTile[]}}[]=[];
  const board={id:'main',name:'Main',revision:1,tiles};
  const state:PadState={board,boards:[board],profiles:[],personas:[],sounds:[],toggle_positions:{},
    quick:{profile_id:null,persona_id:null,persona_enabled:false,sound_id:null},
    dashboard:{recent:[],totals:[],goals:[]},queue:{paused:false,counts:{},active:null,items:[]},
    obs:{status:'disconnected',scene:null}};
  await mockHeart(page,{automaticGuides:false});
  await page.route('**/api/launchpad/access',route=>route.fulfill({json:{remote:compact,paired:true}}));
  await page.routeWebSocket('**/ws/launchpad',socket=>{
    const publish=()=>socket.send(JSON.stringify({type:'state',state}));
    socket.onMessage(message=>{
      const {id,op,data}=JSON.parse(String(message));
      messages.push({op,data});
      if(op==='save_board'){board.tiles=data.tiles;board.revision++;}
      const tile=board.tiles.find(item=>item.id===data.tile_id);
      if(tile?.behavior==='toggle'){
        const positions=state.toggle_positions!;
        positions[tile.id]=((positions[tile.id]??0)+1)%((tile.toggle_options?.length??0)+1);
      }
      socket.send(JSON.stringify({type:'reply',id,ok:true,result:{message:'Action complete'}}));
      publish();
    });
    publish();
  });
  await page.goto(prefix+(compact?'/launchpad/?window=1':'/launchpad/board/'));
  const tile=(name:string)=>page.getByRole('region',{name:'Action board'}).getByRole('button',{name,exact:true});
  return {messages,tile};
}

test('tap or hold runs one branch per gesture using pointer and shortcuts',async({page})=>{
  const {messages,tile}=await openBoard(page);
  const control=tile('Tap or hold mic');
  await control.click();
  await expect.poll(()=>messages).toEqual([{op:'run_tile',data:{tile_id:'hold'}}]);
  await control.hover();
  await page.mouse.down();
  await expect(control).toHaveAttribute('data-gesture','holding');
  await expect.poll(()=>messages[1]?.data.gesture).toBe('hold');
  await page.mouse.up();
  await page.keyboard.down('h');
  await expect.poll(()=>messages[2]?.data.gesture).toBe('hold');
  await page.keyboard.up('h');
  expect(messages.map(({data})=>data.gesture??'press')).toEqual(['press','hold','hold']);
});

test('momentary releases the same activation when the compact board locks',async({page})=>{
  const {messages,tile}=await openBoard(page,defaults,true);
  const control=tile('Push to talk');
  await control.focus();
  await page.keyboard.down('Space');
  await expect(control).toHaveAttribute('data-gesture','held');
  await expect.poll(()=>messages[0]?.data.gesture).toBe('press');
  const activation=messages[0].data.activation_id;
  expect(activation).toBeTruthy();
  await page.getByRole('button',{name:'Lock controls',exact:true}).click();
  await expect(control).toBeDisabled();
  await page.keyboard.up('Space');
  await expect.poll(()=>messages.map(({data})=>data)).toEqual([
    {tile_id:'momentary',gesture:'press',activation_id:activation},
    {tile_id:'momentary',gesture:'release',activation_id:activation},
  ]);
});

test('toggle shows the next label for two options and cycles three indicators',async({page})=>{
  const {tile}=await openBoard(page);
  const duo=tile('Room mic');
  const cycle=tile('Scene cycle');
  await expect(duo.getByText('Mute room',{exact:true})).toBeVisible();
  await duo.click();
  await expect(duo.getByText('Unmute room',{exact:true})).toBeVisible();
  await duo.click();
  await expect(duo.getByText('Mute room',{exact:true})).toBeVisible();
  await expect(cycle.locator('.lp-tile-dots i')).toHaveCount(3);
  for(const name of ['Break','End','Live']){
    await cycle.click();
    await expect(cycle.locator('[data-next=true]')).toHaveAttribute('title',name);
    await expect(cycle).toHaveAttribute('aria-description',new RegExp(`Next option: ${name}`));
  }
});

test('a double tap runs just its own branch and a single tap still works',async({page})=>{
  const {messages,tile}=await openBoard(page);
  const control=tile('Single or double');
  await control.dblclick();
  await expect.poll(()=>messages.map(({data})=>data.gesture)).toEqual(['double_tap']);
  await control.click();
  await expect(control.getByText('Tap again',{exact:true})).toBeVisible();
  await expect.poll(()=>messages.map(({data})=>data.gesture??'press')).toEqual(['double_tap','press']);
});

test.describe('paired touch controls',()=>{
  test.use({hasTouch:true,viewport:{width:393,height:852}});

  test('a single tap selects the tap action on a hold button',async({page})=>{
    const {messages,tile}=await openBoard(page,defaults,true);
    await tile('Tap or hold mic').tap();
    await expect.poll(()=>messages).toEqual([{op:'run_tile',data:{tile_id:'hold'}}]);
    await expect(page.getByRole('button',{name:'Show Board',exact:true})).toHaveAttribute('aria-current','page');
  });
});

test('the editor saves separate action sequences for each toggle option',async({page})=>{
  const {messages,tile}=await openBoard(page,[]);
  await page.getByRole('button',{name:'Edit board',exact:true}).click();
  await page.getByRole('button',{name:'Add button',exact:true}).click();
  await page.getByRole('dialog',{name:'Add button',exact:true}).getByRole('button',{name:'Blank button',exact:true}).click();
  const editor=page.getByRole('dialog',{name:'New button'});
  await editor.getByLabel('Button name').fill('Scene switcher');
  await editor.getByLabel('Button type').selectOption('toggle');
  const labels=editor.getByRole('textbox',{name:'Option label'});
  const action=editor.getByRole('combobox',{name:'Action',exact:true});
  const scene=editor.getByLabel('OBS scene');
  await labels.fill('Go live');
  await action.selectOption('obs_scene');
  await scene.fill('Live');
  await editor.getByRole('button',{name:'Option 2',exact:true}).click();
  await labels.fill('Take a break');
  await action.selectOption('obs_scene');
  await scene.fill('BRB');
  await editor.getByRole('button',{name:'Save button',exact:true}).click();
  await expect(editor).toHaveCount(0);
  expect(messages.find(({op})=>op==='save_board')?.data.tiles?.[0]).toMatchObject({
    behavior:'toggle',primary_option_label:'Go live',steps:[{action:'obs_scene',scene:'Live'}],
    toggle_options:[{label:'Take a break',steps:[{action:'obs_scene',scene:'BRB'}]}],
  });
  await page.getByRole('button',{name:'Done editing',exact:true}).click();
  await expect(tile('Scene switcher').getByText('Go live',{exact:true})).toBeVisible();
});
