import {expect,test} from '@playwright/test';
import type {PadState,PadTile} from '../src/components/launchpad-types';

test('compact navigation slides between sections while named boards switch separately',async({page})=>{
  const messages:{op:string;data:object}[]=[];
  const button=(id:string,label:string,shortcut?:string):PadTile=>({
    id,label,icon:'play',color:'green',shortcut,steps:[{action:'queue_pause',value:true}],
  });
  const main={id:'main',name:'Main',revision:1,tiles:Array.from({length:12},(_,index)=>({
    ...button(`pad-${index+1}`,`Pad ${index+1}`,index===0?'P':undefined),
    sticky:index===0,
  }))};
  const breaks={id:'breaks',name:'Breaks',revision:0,tiles:[button('break-1','Break pad','K')]};
  const state:PadState={
    board:main,boards:[main,breaks],
    profiles:[],personas:[],sounds:[],dashboard:{recent:[],totals:[],goals:[]},
    queue:{paused:false,counts:{held:1},active:null,items:[
      {id:'held-1',user:'Viewer',amount:1,currency:'USD',text:'Hello',status:'held',is_test:true},
    ]},
    quick:{profile_id:null,persona_id:null,persona_enabled:false,sound_id:null},
    obs:{status:'disconnected',scene:null},
  };
  await page.setViewportSize({width:393,height:852});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.route('**/api/launchpad/access',route=>route.fulfill({json:{remote:true,paired:true}}));
  await page.routeWebSocket('**/ws/launchpad',socket=>{
    socket.onMessage(message=>{
      const command=JSON.parse(String(message));
      messages.push({op:command.op,data:command.data});
      socket.send(JSON.stringify({type:'reply',id:command.id,ok:true,result:{message:'Done'}}));
    });
    socket.send(JSON.stringify({type:'state',state}));
  });
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/launchpad/');
  const lock=page.getByRole('button',{name:'Lock controls',exact:true});
  const pager=page.getByRole('navigation',{name:'Launchpad sections'});
  const show=(name:string)=>pager.getByRole('button',{name:`Show ${name}`,exact:true});
  const board=page.getByRole('combobox',{name:'Active board'});
  const breakPad=page.getByRole('button',{name:'Break pad',exact:true});
  const boardFits=()=>page.locator('[data-lp-slide="board"]').evaluate(element=>element.scrollHeight<=element.clientHeight+1);
  await expect(lock).toBeVisible();
  const pads=page.getByRole('region',{name:'Action board'}).locator('.lp-tile');
  await expect(pads).toHaveCount(8);
  await expect(page.getByText('4 more on tablet')).toBeVisible();
  await page.setViewportSize({width:320,height:480});
  await expect.poll(boardFits).toBe(true);
  await page.setViewportSize({width:768,height:1024});
  await expect(pads).toHaveCount(12);
  await expect(page.getByText('4 more on tablet')).toHaveCount(0);
  await expect.poll(boardFits).toBe(true);
  await page.setViewportSize({width:393,height:852});
  await show('Dashboard').click();
  await expect(show('Dashboard')).toHaveAttribute('aria-current','page');
  await expect(page.getByRole('region',{name:'Stream dashboard'})).toBeVisible();
  await show('Board').click();
  await board.selectOption('breaks');
  await expect(breakPad).toBeEnabled();
  await expect(pads).toHaveCount(2);
  await expect(page.getByRole('button',{name:'Pad 1',exact:true})).toHaveAttribute('aria-description','Shown on every board');

  await lock.click();
  await expect(breakPad).toBeDisabled();
  await page.keyboard.press('k');
  await page.getByRole('button',{name:/^Donation queue/}).click();
  await expect(show('Queue')).toHaveAttribute('aria-current','page');
  await expect(page.getByRole('button',{name:'Approve',exact:true})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Reject',exact:true})).toBeDisabled();
  await show('Board').click();
  await expect(breakPad).toBeDisabled();
  await page.setViewportSize({width:768,height:1024});
  await expect(show('Board')).toHaveAttribute('aria-current','page');
  await expect(board).toHaveValue('breaks');

  await page.reload();
  await expect(lock).toHaveAttribute('aria-pressed','true');
  await expect(board).toHaveValue('breaks');
  expect(messages).toEqual([]);
  await lock.click();
  await breakPad.click();
  await expect.poll(()=>messages).toEqual([{op:'run_tile',data:{tile_id:'break-1'}}]);
});
