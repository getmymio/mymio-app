import {expect,test,type Page} from '@playwright/test';
import type {PadLarynxState,PadState,PadTile} from '../src/components/launchpad-types';
import {mockHeart} from './heart-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const filter='Stream voice effects';

async function openEditor(page:Page,{compatible=true}={}){
  const board={id:'main',name:'Main',revision:1,tiles:[] as PadTile[]};
  const state:PadState={board,boards:[board],profiles:[],personas:[],sounds:[],toggle_positions:{},
    ...(compatible?{larynx_fx_controls:true as const}:{}),
    quick:{profile_id:null,persona_id:null,persona_enabled:false,sound_id:null},
    dashboard:{recent:[],totals:[],goals:[]},queue:{paused:false,counts:{},active:null,items:[]},
    obs:{status:'connected',scene:'Live'}};
  const runs:{tile_id:string;gesture?:string;activation_id?:string}[]=[];
  let publish=()=>{};
  await mockHeart(page,{interfaceMode:'simple'});
  await page.route('**/api/launchpad/access',route=>route.fulfill({json:{remote:false,paired:true,role:'operator'}}));
  await page.routeWebSocket('**/ws/launchpad',socket=>{
    publish=()=>socket.send(JSON.stringify({type:'state',state}));
    socket.onMessage(message=>{
      const {id,op,data}=JSON.parse(String(message));
      let result:Record<string,unknown>={message:'Action complete'};
      if(op==='obs_targets')result={scenes:['Live'],inputs:['Mic'],media:[],items:[]};
      if(op==='obs_larynx_filters')result={filters:[filter]};
      if(op==='save_board'){
        board.tiles=data.tiles;
        board.revision++;
        result={message:'Board saved.',board};
      }
      if(op==='run_tile')runs.push(data);
      socket.send(JSON.stringify({type:'reply',id,ok:true,result}));
      if(op==='save_board')publish();
    });
    publish();
  });
  await page.goto(prefix+'/launchpad/board/');
  await page.getByRole('button',{name:'Edit board',exact:true}).click();
  await page.getByRole('button',{name:'Add button',exact:true}).click();
  await page.getByRole('dialog',{name:'Add button',exact:true}).getByRole('button',{name:'Blank button',exact:true}).click();
  return {editor:page.getByRole('dialog',{name:'New button'}),board,runs,setEffect(effect:Pick<PadLarynxState,'preset'|'enabled'|'held'>){
    state.obs.larynx=[{source:'Mic',filter_name:filter,...effect}];publish();
  }};
}

test('a while-held effect saves automatic restoration and sends matched press and release',async({page})=>{
  const {editor,board,runs}=await openEditor(page);
  const action=editor.getByRole('combobox',{name:'Action',exact:true});
  await expect(action.locator('option[value="obs_larynx_temporary"]')).toHaveCount(0);
  await editor.getByText('Larynx-FX shortcuts',{exact:true}).click();
  await editor.getByRole('button',{name:'While-held effect',exact:true}).click();
  await expect(editor.getByLabel('Button type')).toHaveValue('momentary');
  await editor.getByLabel('Button name').fill('Hold to use dragon');
  await editor.getByLabel('Audio input').fill('Mic');
  await expect(editor.locator(`datalist option[value="${filter}"]`)).toHaveCount(1);
  await expect(editor.getByLabel('OBS filter name')).toHaveValue(filter);
  await expect(editor.getByLabel('Voice effect')).toHaveValue('');
  await editor.getByLabel('While held').selectOption('enable');
  await editor.getByLabel('Voice effect').selectOption('13');
  await editor.getByRole('button',{name:'Save button',exact:true}).click();
  await expect(editor).toHaveCount(0);
  expect(board.tiles).toHaveLength(1);
  expect(board.tiles[0]).toMatchObject({label:'Hold to use dragon',behavior:'momentary',
    steps:[{action:'obs_larynx_temporary',source:'Mic',filter_name:filter,preset:13,bypass:false}]});
  expect(board.tiles[0].alternate_steps??[]).toEqual([]);

  await page.getByRole('button',{name:'Done editing',exact:true}).click();
  const hold=page.getByRole('button',{name:'Hold to use dragon',exact:true});
  await hold.focus();
  await page.keyboard.down('Space');
  await expect.poll(()=>runs[0]?.gesture).toBe('press');
  expect(runs[0].activation_id).toBeTruthy();
  await page.keyboard.up('Space');
  await expect.poll(()=>runs).toEqual([
    {tile_id:board.tiles[0].id,gesture:'press',activation_id:runs[0].activation_id},
    {tile_id:board.tiles[0].id,gesture:'release',activation_id:runs[0].activation_id},
  ]);
});

test('an effect cycle keeps its order and previews the next press from live OBS state',async({page})=>{
  const {editor,board,runs,setEffect}=await openEditor(page);
  await editor.getByText('Larynx-FX shortcuts',{exact:true}).click();
  await editor.getByRole('button',{name:'Cycle effects',exact:true}).click();
  await editor.getByLabel('Button name').fill('Previous voice effect');
  await editor.getByLabel('Audio input').fill('Mic');
  await editor.getByLabel('OBS filter name').fill(filter);
  await editor.getByLabel('Direction').selectOption('previous');
  await expect(editor.getByLabel('Effect order')).toHaveValue('all');
  await editor.getByLabel('Effect order').selectOption('custom');
  await editor.getByRole('combobox',{name:'Effect 1',exact:true}).selectOption('1');
  await editor.getByRole('combobox',{name:'Effect 2',exact:true}).selectOption('13');
  await editor.getByRole('button',{name:'Add effect',exact:true}).click();
  await editor.getByRole('combobox',{name:'Effect 3',exact:true}).selectOption('25');
  await editor.getByRole('button',{name:'Move effect 3 earlier',exact:true}).click();
  await editor.getByRole('button',{name:'Save button',exact:true}).click();
  await expect(editor).toHaveCount(0);
  expect(board.tiles[0].steps).toEqual([
    {action:'obs_larynx_cycle',source:'Mic',filter_name:filter,direction:'previous',presets:[1,25,13]},
  ]);

  const tile=page.getByRole('button',{name:'Previous voice effect',exact:true});
  await tile.click();
  const reopened=page.getByRole('dialog',{name:'Edit button'});
  await expect(reopened.getByLabel('Effect order')).toHaveValue('custom');
  await expect(reopened.getByLabel('Direction')).toHaveValue('previous');
  await expect(reopened.getByRole('combobox',{name:'Effect 2',exact:true})).toHaveValue('25');
  await reopened.getByRole('button',{name:'Close dialog',exact:true}).click();
  await page.getByRole('button',{name:'Done editing',exact:true}).click();
  setEffect({preset:13,enabled:false,held:false});
  await expect(tile.getByText('Bypassed',{exact:true})).toBeVisible();
  await expect(tile.getByText('Previous: Chipmunk / Helium',{exact:true})).toBeVisible();
  setEffect({preset:1,enabled:true,held:false});
  await expect(tile.getByText('Classic Robot',{exact:true})).toBeVisible();
  await expect(tile.getByText('Previous: Dragon',{exact:true})).toBeVisible();
  await tile.click();
  await expect.poll(()=>runs).toEqual([{tile_id:board.tiles[0].id}]);
});

test('an older engine keeps the existing Larynx-FX actions available',async({page})=>{
  const {editor}=await openEditor(page,{compatible:false});
  await expect(editor.getByText('Larynx-FX shortcuts',{exact:true})).toHaveCount(0);
  const action=editor.getByRole('combobox',{name:'Action',exact:true});
  await expect(action.locator('option[value="obs_larynx_preset"]')).toHaveText('Select Larynx-FX preset');
  await expect(action.locator('option[value="obs_larynx_bypass"]')).toHaveText('Bypass Larynx-FX');
  await expect(action.locator('option[value="obs_larynx_cycle"]')).toHaveCount(0);
});
