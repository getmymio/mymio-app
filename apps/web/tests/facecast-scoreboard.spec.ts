import {expect,test,type Page,type WebSocketRoute} from '@playwright/test';
import {mockHeart} from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX;
test.skip(!livePrefix,'The Facecast scoreboard is configured from Mymio Live.');

test('the OBS scoreboard uses the saved mode and updates across browser profiles',async({page,browser,baseURL})=>{
  await mockHeart(page,{interfaceMode:'simple'});
  let settings={enabled:false,mode:'frags'};
  let players=[{id:'viewer-1',user:'NightBloom',platform:'twitch',rank:1,frags:3,level:2,hits_in_level:0,hits_for_next_level:4}];
  const sockets:WebSocketRoute[]=[];
  async function mockGame(target:Page){
    await target.route('**/api/facecast/game/leaderboard?limit=8',route=>route.fulfill({json:{...settings,players,total_players:players.length}}));
    await target.route('**/api/facecast/game/settings',route=>{
      expect(route.request().method()).toBe('PUT');
      expect(route.request().headers()['x-mymio-launchpad']).toBe('1');
      settings=route.request().postDataJSON();
      for(const socket of sockets)socket.send(JSON.stringify({type:'facecast_game_changed'}));
      return route.fulfill({json:settings});
    });
    await target.routeWebSocket(/\/ws\/events\?delivery=2$/,socket=>{
      sockets.push(socket);
      socket.onClose(()=>{sockets.splice(sockets.indexOf(socket),1);});
    });
  }
  await mockGame(page);
  const obs=await browser.newContext({baseURL});
  try{
    const output=await obs.newPage();
    await mockGame(output);
    await output.goto(`${livePrefix}/facecast-scoreboard/`);
    await expect(output.locator('body')).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
    await expect(output.getByRole('region',{name:'Facecast leaderboard'})).toHaveCount(0);

    await page.goto(`${livePrefix}/streamer/?tab=facecast`);
    await page.getByText('Facecast game and scoreboard',{exact:true}).click();
    await page.getByRole('checkbox',{name:'Enable the Facecast game'}).check();
    await page.getByRole('combobox',{name:'Scoreboard type'}).selectOption('level');
    await page.getByRole('button',{name:'Save scoreboard settings'}).click();
    await expect(page.getByText('Scoreboard settings saved.')).toBeVisible();
    const board=output.getByRole('region',{name:'Facecast leaderboard'});
    await expect(board).toHaveAttribute('data-score-mode','level');
    await expect(board.getByText('Lv. 2',{exact:true})).toBeVisible();
    await expect(board.getByRole('progressbar')).toHaveAttribute('aria-valuetext','0 / 4 hits');

    players=[{...players[0],frags:4,hits_in_level:1}];
    for(const socket of sockets)socket.send(JSON.stringify({type:'facecast_game_changed'}));
    await expect(board.getByRole('progressbar')).toHaveAttribute('aria-valuetext','1 / 4 hits');

    await page.getByRole('combobox',{name:'Scoreboard type'}).selectOption('frags');
    await page.getByRole('button',{name:'Save scoreboard settings'}).click();
    await expect(board).toHaveAttribute('data-score-mode','frags');
    await expect(board.getByText('4',{exact:true})).toBeVisible();
    await page.getByText('Add scoreboard to OBS',{exact:true}).click();
    const source=await page.getByRole('textbox',{name:'Scoreboard Browser Source URL'}).inputValue();
    expect(new URL(source).pathname).toBe(`${livePrefix}/facecast-scoreboard/`);
    expect(new URL(source).search).toBe('');

    await page.getByText('Read scores from a bot',{exact:true}).click();
    const address=page.getByRole('textbox',{name:'Leaderboard API URL'});
    const endpoint=new URL(await address.inputValue());
    expect(endpoint.pathname).toBe('/api/facecast/game/leaderboard');
    expect(Object.fromEntries(endpoint.searchParams)).toEqual({limit:'10'});
    const count=page.getByRole('spinbutton',{name:'Scores to include'});
    const copy=page.getByRole('button',{name:'Copy API URL'});
    for(const invalid of ['0','101','7.5']){
      await count.fill(invalid);
      await expect(page.getByText('Enter a whole number from 1 to 100 to get a link.')).toBeVisible();
      await expect(copy).toHaveCount(0);
    }
    await count.fill('17');
    const username=page.getByRole('textbox',{name:'Username (optional)'});
    await username.fill(' Żółty & Fox ');
    expect(Object.fromEntries(new URL(await address.inputValue()).searchParams)).toEqual({limit:'17',user:'Żółty & Fox'});
    await page.context().grantPermissions(['clipboard-read','clipboard-write']);
    await copy.click();
    await expect(page.getByText('Copied.',{exact:true})).toBeVisible();
    await username.fill('NightBloom');
    await expect(page.getByText('Copied.',{exact:true})).toHaveCount(0);
    await copy.click();
    await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toBe(await address.inputValue());
  } finally {await obs.close();}
});
