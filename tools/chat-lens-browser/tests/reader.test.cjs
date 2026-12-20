const assert = require('node:assert/strict');
const {existsSync} = require('node:fs');
const path = require('node:path');
const {after, before, test} = require('node:test');
const {chromium} = require('playwright');

const addon = path.resolve(__dirname, '..');
let browser;
const installed = process.platform === 'win32' && ['chrome','msedge'].find(name=>existsSync(name === 'chrome'
  ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'));
before(async ()=>{browser=await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL || installed || undefined});});
after(async ()=>{await browser?.close();});

async function fixture(t, url, html, frames = {}) {
  const context = await browser.newContext();
  t.after(()=>context.close());
  await context.route('**/*', async route => {
    const requested = route.request().url();
    if (requested === url) return route.fulfill({contentType:'text/html',body:html});
    if (Object.hasOwn(frames,requested)) return route.fulfill({contentType:'text/html',body:frames[requested]});
    await route.abort();
  });
  await context.addInitScript(()=>{
    window.readerCalls = [];
    let listener;
    Object.defineProperty(window,'chrome',{configurable:true,value:{runtime:{
      id:'fixture', onMessage:{addListener(callback){listener=callback;}},
      async sendMessage(value){window.readerCalls.push(value);return {ok:true};},
    }}});
    window.startReader = source => new Promise(resolve=>listener({type:'chat-lens-start-reader',sessionId:'fixture',source},{id:'fixture'},resolve));
    window.stopReader = () => new Promise(resolve=>listener({type:'chat-lens-stop-reader',sessionId:'fixture'},{id:'fixture'},resolve));
  });
  const page = await context.newPage();
  await page.goto(url);
  for (const script of ['sources.js','reader.js']) await page.addScriptTag({path:path.join(addon,script)});
  return page;
}

const messages = page => page.evaluate(()=>window.readerCalls.flatMap(call=>call.messages??[]));

test('Twitch batches only chat rows, assigns known badges and stops on an SPA channel change', async t=>{
  const page = await fixture(t,'https://www.twitch.tv/sample',`<p>Unrelated page text</p>
    <div id="chat" class="chat-scrollable-area__message-container">
      <div class="chat-line__message" data-message-id="t-1"><img class="chat-badge" alt="Moderator">
        <span data-a-target="chat-message-username">Ash</span><span data-a-target="chat-line-message-body">Next map is Icebox<img alt="Pog"><script type="text/plain">secret</script></span>
      </div>
    </div>`);
  assert.deepEqual(await page.evaluate(()=>window.startReader({platform:'twitch',channel:'sample'})),{started:true});
  await page.waitForFunction(()=>window.readerCalls.some(call=>call.messages?.length));
  const [first] = await messages(page);
  assert.deepEqual({user:first.user,text:first.text,role:first.role},{user:'Ash',text:'Next map is Icebox Pog',role:'moderator'});
  await page.locator('#chat').evaluate(root=>{
    root.append(root.firstElementChild.cloneNode(true));
    root.insertAdjacentHTML('beforeend','<div class="chat-line__message"><span data-a-target="chat-message-username">Mo</span><span class="text-fragment">Use !join for the next round.</span></div>');
  });
  await page.waitForFunction(()=>window.readerCalls.some(call=>call.messages?.some(message=>message.user==='Mo')));
  assert.equal((await messages(page)).length,2);
  await page.evaluate(()=>history.pushState({},'','/somebodyelse'));
  await page.waitForFunction(()=>window.readerCalls.some(call=>call.type==='chat-lens-tab-ended'));
});

test('YouTube reads only its same-video live chat frame and maps owner badges', async t=>{
  const video = 'mJzD0uGA1XY';
  const frame = `https://www.youtube.com/live_chat?v=${video}`;
  const page = await fixture(t,`https://www.youtube.com/watch?v=${video}`,`<p>Ignore page title</p><iframe id="chatframe" src="${frame}"></iframe>`,{
    [frame]:'<yt-live-chat-item-list-renderer><div id="items"><yt-live-chat-text-message-renderer id="y-1" author-type="owner"><span id="author-name">Host</span><span id="message">First test</span></yt-live-chat-text-message-renderer></div></yt-live-chat-item-list-renderer>',
  });
  await page.evaluate(channel=>window.startReader({platform:'youtube',channel}),video);
  await page.waitForFunction(()=>window.readerCalls.some(call=>call.messages?.length));
  assert.equal((await messages(page))[0].role,'streamer');
  await page.evaluate(()=>window.stopReader());
  await page.frameLocator('#chatframe').locator('#message').evaluate(node=>{node.textContent='After pressing Stop';});
  const [only] = await messages(page);
  assert.equal(only.text,'First test');
});

test('Kick reads chat from a re-used virtual row without using its index as an ID', async t=>{
  const page = await fixture(t,'https://kick.com/popout/sample/chat',`<div id="chatroom-messages"><div data-index="299">
    <div data-chat-entry="true"><button title="Ava">Ava</button><span class="break-all">First message</span></div>
  </div></div>`);
  await page.evaluate(()=>window.startReader({platform:'kick',channel:'sample'}));
  await page.waitForFunction(()=>window.readerCalls.some(call=>call.messages?.length));
  assert.equal((await messages(page)).length,1);
  await page.locator('.break-all').evaluate(node=>{node.textContent='The next message';});
  await page.waitForFunction(()=>window.readerCalls.some(call=>call.messages?.some(message=>message.text==='The next message')));
  assert.deepEqual((await messages(page)).map(item=>item.text),['First message','The next message']);
});

test('Unsupported and replay pages are rejected, and a closed panel stays in waiting state', async t=>{
  const page = await fixture(t,'https://www.youtube.com/watch?v=mJzD0uGA1XY','<p>A page with no live chat</p>');
  const known = href => page.evaluate(url=>window.MymioChatLensSources.identify(url),href);
  assert.equal(await known('https://notkick.com/somebody'),null);
  assert.equal(await known('https://www.youtube.com/live_chat_replay?v=mJzD0uGA1XY'),null);
  assert.deepEqual(await page.evaluate(()=>window.startReader({platform:'youtube',channel:'wrong-video'})),{started:false});
  await page.evaluate(()=>window.startReader({platform:'youtube',channel:'mJzD0uGA1XY'}));
  await page.waitForFunction(()=>window.readerCalls.length);
  const [waiting] = await page.evaluate(()=>window.readerCalls);
  assert.equal(waiting.reading,false);
  assert.deepEqual(waiting.messages,[]);
});
