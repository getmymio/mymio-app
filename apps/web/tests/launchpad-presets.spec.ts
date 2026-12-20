import {expect,test,type Page} from '@playwright/test';
import type {PadBoard,PadState,PadTile} from '../src/components/launchpad-types';
import {mockHeart} from './heart-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const welcome:PadTile={id:'existing-welcome',label:'Existing welcome',color:'violet',icon:'megaphone',steps:[{action:'alert',text:'Welcome!'}]};

async function openBoard(page:Page,{compact=false,legacy=false,liveState=false,cueCards=false,existing=1,larynxFilters=['Stage FX']}:{
  compact?:boolean;legacy?:boolean;liveState?:boolean;cueCards?:boolean;existing?:number;larynxFilters?:string[];
}={}){
  const board:PadBoard={id:'main',name:'Main',revision:1,tiles:[welcome,...Array.from({length:existing-1},(_,index)=>({...welcome,id:'tile-'+index,label:'Button '+index}))]};
  const state:PadState={board,profiles:[],personas:[],sounds:[],
    ...(legacy?{}:{boards:[board],toggle_positions:{},larynx_fx_controls:true as const}),
    ...(liveState?{live_state_buttons:true as const,obs_mute_restore:true as const}:{}),
    ...(cueCards?{cue_cards_controls:true}:{}),
    quick:{profile_id:null,persona_id:null,persona_enabled:false,sound_id:null},
    dashboard:{recent:[],totals:[],goals:[]},queue:{paused:false,counts:{},active:null,items:[]},
    obs:{status:'connected',scene:'Live',...(legacy?{}:{studio_replay:null})}};
  const saves:{board_id?:string;revision:number;tiles:PadTile[]}[]=[];
  const runs:string[]=[];
  await mockHeart(page,{interfaceMode:'simple'});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.route('**/api/launchpad/access',route=>route.fulfill({json:{remote:compact,paired:true,role:'operator'}}));
  await page.routeWebSocket('**/ws/launchpad',socket=>{
    const publish=()=>socket.send(JSON.stringify({type:'state',state}));
    socket.onMessage(message=>{
      const {id,op,data}=JSON.parse(String(message));
      let result:Record<string,unknown>={message:'Action complete'};
      if(op==='obs_targets')result={scenes:['Live','BRB'],inputs:['Mic'],media:[],items:[]};
      if(op==='obs_larynx_filters')result={filters:larynxFilters};
      if(op==='save_board'){
        saves.push(data);
        board.tiles=data.tiles;
        board.revision++;
        result={message:'Board saved.',board};
      }
      if(op==='run_tile'){
        runs.push(data.tile_id);
        if(board.tiles.find(tile=>tile.id===data.tile_id)?.steps[0]?.action==='obs_replay_capture'){
          state.obs.studio_replay={status:'saving',message:'Saving replay…'};publish();
          setTimeout(()=>{state.obs.studio_replay={status:'ready',message:'Ready in Studio.'};publish();},350);
        }
      }
      socket.send(JSON.stringify({type:'reply',id,ok:true,result}));
      if(op==='save_board')publish();
    });
    publish();
  });
  await page.goto(prefix+(compact?'/launchpad/?window=1':'/launchpad/board/'));
  if(compact)await page.getByRole('button',{name:'More options',exact:true}).click();
  await page.getByRole('button',{name:'Edit board',exact:true}).click();
  await page.getByRole('button',{name:'Add button',exact:true}).click();
  const library=page.getByRole('dialog',{name:'Add button',exact:true});
  const tile=(name:string)=>page.getByRole('region',{name:'Action board'}).getByRole('button',{name,exact:true});
  return {library,tile,saves,runs};
}

test('browse and add a ready-made button, then edit the copy without running it',async({page})=>{
  const {library,tile,saves,runs}=await openBoard(page);
  const search=library.getByRole('searchbox',{name:'Search presets'});
  const categories=library.getByRole('group',{name:'Preset categories'});
  await expect(library.getByRole('button',{name:'Blank button',exact:true})).toBeVisible();
  await categories.getByRole('button',{name:'OBS',exact:true}).click();
  await expect(library.getByRole('button',{name:'Set up Switch OBS scene',exact:true})).toBeVisible();
  await expect(library.getByRole('button',{name:'Add Pause alerts',exact:true})).toHaveCount(0);
  await categories.getByRole('button',{name:'Alerts',exact:true}).click();
  await search.fill('pause');
  await expect(library.getByRole('button',{name:'Add Pause alerts',exact:true})).toBeVisible();
  await expect(library.getByRole('button',{name:'Add Mute alerts',exact:true})).toHaveCount(0);
  await library.getByRole('button',{name:'Add Pause alerts',exact:true}).click();
  await expect(library).toHaveCount(0);
  const added=tile('Pause alerts');
  await expect(added).toBeVisible();
  expect(saves).toHaveLength(1);
  expect(saves[0]).toMatchObject({board_id:'main',revision:1,tiles:[welcome,{label:'Pause alerts',steps:[{action:'queue_pause',value:true}]}]});
  expect(runs).toEqual([]);

  await added.click();
  const edit=page.getByRole('dialog',{name:'Edit button',exact:true});
  await edit.getByLabel('Button name').fill('Hold the donations');
  await edit.getByRole('button',{name:'Save button',exact:true}).click();
  await expect(tile('Hold the donations')).toBeVisible();
  expect(saves[1].tiles[1].id).toBe(saves[0].tiles[1].id);
  expect(saves[1].tiles[1].steps).toEqual(saves[0].tiles[1].steps);
  expect(runs).toEqual([]);
});

test('adds Clip to Studio without target setup and receives its async capture receipt',async({page})=>{
  const {library,tile,saves,runs}=await openBoard(page);
  await library.getByRole('searchbox',{name:'Search presets'}).fill('shorts');
  await library.getByRole('button',{name:'Add Clip to Studio',exact:true}).click();
  expect(saves[0].tiles.at(-1)?.steps).toEqual([{action:'obs_replay_capture'}]);
  expect(runs).toEqual([]);
  await page.getByRole('button',{name:'Done editing',exact:true}).click();
  const clip=tile('Clip to Studio');
  await clip.click();
  await expect(clip).toContainText('Saving replay');
  await expect(clip).toBeDisabled();
  await expect(clip).toContainText('Saved to Studio');
  await expect(clip).toBeEnabled();
  expect(runs).toEqual([saves[0].tiles.at(-1)!.id]);
});

test('Cue Cards presets save and run the show controls without copying private notes',async({page})=>{
  const {library,tile,saves,runs}=await openBoard(page,{cueCards:true});
  await library.getByRole('searchbox',{name:'Search presets'}).fill('cue cards');
  await expect(library.getByRole('button',{name:'Add Previous cue',exact:true})).toBeVisible();
  await library.getByRole('button',{name:'Add Next cue',exact:true}).click();
  await expect(tile('Next cue')).toBeVisible();
  await tile('Next cue').click();
  const editor=page.getByRole('dialog',{name:'Edit button',exact:true});
  await expect(editor.getByRole('combobox',{name:'Cue direction',exact:true})).toHaveValue('next');
  await editor.getByRole('combobox',{name:'Cue direction',exact:true}).selectOption('previous');
  await editor.getByLabel('Button name').fill('Previous cue');
  await editor.getByRole('button',{name:'Save button',exact:true}).click();
  await expect(tile('Previous cue')).toBeVisible();
  expect(saves[0].tiles[1].steps).toEqual([{action:'cue_step',direction:'next'}]);
  expect(saves[1].tiles[1].steps).toEqual([{action:'cue_step',direction:'previous'}]);
  await page.getByRole('button',{name:'Done editing',exact:true}).click();
  await tile('Previous cue').click();
  await expect.poll(()=>runs).toEqual([saves[1].tiles[1].id]);
});

test('a ready-to-configure OBS button keeps its action and waits for a scene',async({page})=>{
  const {library,tile,saves,runs}=await openBoard(page);
  await library.getByRole('searchbox',{name:'Search presets'}).fill('switch OBS scene');
  await library.getByRole('button',{name:'Set up Switch OBS scene',exact:true}).click();
  const editor=page.getByRole('dialog',{name:'New button',exact:true});
  await expect(editor.getByLabel('Button name')).toHaveValue('Switch OBS scene');
  await expect(editor.getByRole('combobox',{name:'Action',exact:true})).toHaveValue('obs_scene');
  await expect(editor.getByLabel('OBS scene')).toHaveValue('');
  expect(saves).toEqual([]);

  await editor.getByLabel('OBS scene').fill('BRB');
  await editor.getByRole('button',{name:'Save button',exact:true}).click();
  await expect(tile('Switch OBS scene')).toBeVisible();
  expect(saves[0].tiles[1].steps).toEqual([{action:'obs_scene',scene:'BRB'}]);
  expect(runs).toEqual([]);
  await page.getByRole('button',{name:'Done editing',exact:true}).click();
  await tile('Switch OBS scene').click();
  await expect.poll(()=>runs).toEqual([saves[0].tiles[1].id]);
});

test('the push-to-talk preset uses the chosen microphone for both actions',async({page})=>{
  const {library,tile,saves}=await openBoard(page);
  await library.getByRole('searchbox',{name:'Search presets'}).fill('PTT');
  await library.getByRole('button',{name:'Set up OBS push to talk',exact:true}).click();
  const editor=page.getByRole('dialog',{name:'New button',exact:true});
  await editor.getByLabel('Audio input').fill('Mic');
  await editor.getByRole('button',{name:'On release',exact:true}).click();
  await expect(editor.getByLabel('Audio input')).toHaveValue('Mic');
  await editor.getByRole('button',{name:'Save button',exact:true}).click();
  await expect(tile('OBS push to talk')).toBeVisible();
  expect(saves[0].tiles[1]).toMatchObject({behavior:'momentary',steps:[{action:'obs_mute',source:'Mic',value:false}],
    alternate_steps:[{action:'obs_mute',source:'Mic',value:true}]});
});

test('the upgraded push-to-mute preset restores the original mute state',async({page})=>{
  const {library,tile,saves}=await openBoard(page,{liveState:true});
  await library.getByRole('searchbox',{name:'Search presets'}).fill('cough button');
  await library.getByRole('button',{name:'Set up OBS push to mute',exact:true}).click();
  const editor=page.getByRole('dialog',{name:'New button',exact:true});
  await editor.getByLabel('Audio input').fill('Mic');
  await editor.getByRole('button',{name:'On release',exact:true}).click();
  await expect(editor.getByRole('button',{name:'Add release action',exact:true})).toBeVisible();
  await editor.getByRole('button',{name:'Save button',exact:true}).click();
  await expect(tile('OBS push to mute')).toBeVisible();
  expect(saves[0].tiles[1]).toMatchObject({behavior:'momentary',steps:[{action:'obs_mute_temporary',source:'Mic',value:true}]});
  expect(saves[0].tiles[1].alternate_steps).toBeUndefined();
});

test('a compact board can still add a blank button from the same picker',async({page})=>{
  await page.setViewportSize({width:760,height:620});
  const {library,tile,saves}=await openBoard(page,{compact:true});
  await library.getByRole('button',{name:'Blank button',exact:true}).click();
  const editor=page.getByRole('dialog',{name:'New button',exact:true});
  await expect(editor.getByLabel('Button name')).toHaveValue('');
  await editor.getByLabel('Button name').fill('My message');
  await editor.getByLabel('Spoken message').fill('Good evening!');
  await editor.getByRole('button',{name:'Save button',exact:true}).click();
  await expect(tile('My message')).toBeVisible();
  expect(saves[0].tiles[1].steps).toEqual([{action:'alert',text:'Good evening!'}]);
});

test('a ready-made button also saves on an older board without a board ID',async({page})=>{
  const {library,tile,saves}=await openBoard(page,{legacy:true});
  await library.getByRole('searchbox',{name:'Search presets'}).fill('pause alerts');
  await library.getByRole('button',{name:'Add Pause alerts',exact:true}).click();
  await expect(tile('Pause alerts')).toBeVisible();
  expect(saves[0].board_id).toBeUndefined();
  expect(saves[0].tiles[0]).toEqual(welcome);
});

test('a Larynx-FX kit saves a shared rotation and a momentary control in one board update',async({page})=>{
  const {library,tile,saves,runs}=await openBoard(page);
  await library.getByRole('searchbox',{name:'Search presets'}).fill('larynxfx');
  await library.getByRole('button',{name:'Set up Larynx-FX control kit',exact:true}).click();
  const kit=page.getByRole('dialog',{name:'Larynx-FX control kit',exact:true});
  await expect(kit.getByRole('button',{name:'Add 4 buttons',exact:true})).toBeDisabled();
  await kit.getByLabel('Audio input').selectOption('Mic');
  await expect(kit.getByLabel('OBS filter name')).toHaveValue('Stage FX');
  await kit.getByLabel('Effect order').selectOption('custom');
  await kit.getByRole('combobox',{name:'Effect 2',exact:true}).selectOption('13');
  await kit.getByRole('checkbox',{name:/Bypass effects while held/}).check();
  await kit.getByRole('button',{name:'Add 5 buttons',exact:true}).click();
  await expect(tile('Previous effect')).toBeVisible();
  await expect(kit).toHaveCount(0);
  expect(saves).toHaveLength(1);
  const target={source:'Mic',filter_name:'Stage FX'};
  expect(saves[0]).toMatchObject({board_id:'main',revision:1,tiles:[
    welcome,
    {label:'Next effect',steps:[{action:'obs_larynx_cycle',...target,presets:[1,13],direction:'next'}]},
    {label:'Previous effect',steps:[{action:'obs_larynx_cycle',...target,presets:[1,13],direction:'previous'}]},
    {label:'Enable Larynx-FX',steps:[{action:'obs_larynx_bypass',...target,value:false}]},
    {label:'Bypass Larynx-FX',steps:[{action:'obs_larynx_bypass',...target,value:true}]},
    {label:'Bypass effects while held',behavior:'momentary',steps:[{action:'obs_larynx_temporary',...target,preset:null,bypass:true}]},
  ]});
  expect(new Set(saves[0].tiles.map(button=>button.id)).size).toBe(6);
  expect(runs).toEqual([]);
});

test('a Larynx-FX kit respects the last board slot and reports a missing filter',async({page})=>{
  const {library,saves}=await openBoard(page,{existing:11,larynxFilters:[]});
  await library.getByRole('button',{name:'Set up Larynx-FX control kit',exact:true}).click();
  const kit=page.getByRole('dialog',{name:'Larynx-FX control kit',exact:true});
  await expect(kit.getByText('1 selected, 1 open slot',{exact:true})).toBeVisible();
  await expect(kit.getByRole('checkbox',{name:/Previous effect/})).toBeDisabled();
  await kit.getByLabel('Audio input').selectOption('Mic');
  await expect(kit.getByText(/add a Larynx-FX filter/i)).toBeVisible();
  await expect(kit.getByRole('button',{name:'Add 1 button',exact:true})).toBeDisabled();
  expect(saves).toEqual([]);
});

test('a state-aware toggle preset saves a live switch without a separate cycle',async({page})=>{
  const {library,tile,saves,runs}=await openBoard(page,{liveState:true});
  await library.getByRole('searchbox',{name:'Search presets'}).fill('toggle alert delivery');
  await library.getByRole('button',{name:'Add Toggle alert delivery',exact:true}).click();
  await expect(tile('Toggle alert delivery')).toBeVisible();
  expect(saves[0].tiles[1].steps).toEqual([{action:'queue_pause',value:'toggle'}]);
  expect(saves[0].tiles[1].behavior).toBeUndefined();
  expect(saves[0].tiles[1].toggle_options).toBeUndefined();
  expect(runs).toEqual([]);
});
