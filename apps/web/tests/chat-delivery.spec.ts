import {test,expect,type WebSocketRoute} from '@playwright/test';
import {HEART} from './heart-fixture';
import {mockLanguageChat} from './live-language-fixture';
import {NATIVE_GENERATION_DEFAULTS} from '../src/components/omnivoice-controls';
import type {DeliveryPlan} from '../src/lib/speech-expression';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,PUT,OPTIONS'};

test('retries a private render and carries the custom language and spoken words into audio review',async({page})=>{
  const heart=await mockLanguageChat(page),requests:Record<string,unknown>[]=[];
  const audioId='c'.repeat(32),spoken='Вітаю на каналі.';
  let socket:WebSocketRoute|undefined,release=()=>{};
  const gate=new Promise<void>(resolve=>{release=resolve;});
  await page.routeWebSocket('ws://127.0.0.1:8765/api/observability/ws**',connected=>{socket=connected;});
  await page.route(`${HEART}/api/chat/reply`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    heart.requests.push({path:'/api/chat/reply',body:route.request().postDataJSON()});
    await route.fulfill({headers,json:{id:'custom-language-reply',text:'Вітаю!',is_ai:true,language:'en',
      custom_reply_language:'Ukrainian',persona_id:'language-host',model_id:'english-small',
      moderation:{decision:'unreviewed',available:false,reason:'Private reply.'},
      delivery_plan:{language:'uk',source:'off',available:false,reason:null,model_id:null,text_sha256:'a'.repeat(64),segments:[]}}});
  });
  await page.route(`${HEART}/api/speech-expression/render?**`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    requests.push(route.request().postDataJSON());
    if(requests.length===1){await gate;await route.fulfill({headers,status:503,json:{detail:'Lost acknowledgement.'}});return;}
    await route.fulfill({headers,json:{id:audioId,duration:2.5,audio_url:`/api/audio/${audioId}.wav`,
      pronunciation:{changed:true,spoken_text:spoken,warnings:[]},delivery_plan:{generation:{...NATIVE_GENERATION_DEFAULTS,seed:37},speed:1}}});
  });
  await page.goto('/streamer/?tab=chat');
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const chat=page.getByRole('region',{name:'Try your AI persona',exact:true});
  await chat.getByRole('textbox',{name:'Message for AI persona'}).fill('Test private pronunciation.');
  await chat.getByRole('button',{name:'Generate AI reply'}).click();
  const take=chat.locator('details').filter({has:page.getByText('Listen privately',{exact:true})});
  await take.locator('summary').click();
  await take.getByRole('combobox',{name:'Preview voice'}).selectOption('voice-live');
  await take.getByRole('button',{name:'Prepare private audio'}).click();
  try{
    await expect.poll(()=>Boolean(requests[0]&&socket)).toBe(true);
    const operation={kind:'speech',label:'Voice preview',status:'running',stage:'Synthesizing speech',progress:25,eta_seconds:12,progress_basis:'steps'};
    socket!.send(JSON.stringify({type:'operation',data:{...operation,id:'another-operation',stage:'Unrelated queued alert'}}));
    socket!.send(JSON.stringify({type:'operation',data:{...operation,id:'persona-audition:'+requests[0].audition_id}}));
    await expect(take.getByRole('progressbar')).toHaveAttribute('value','25');
    await expect(take).toContainText('75% remaining');
    await expect(take).not.toContainText('Unrelated queued alert');
  }finally{release();}
  await expect(take.getByRole('alert')).toContainText('Lost acknowledgement');
  await take.getByRole('button',{name:'Prepare private audio'}).click();
  await expect(take).toContainText(spoken);
  expect(requests[0]).toMatchObject({text:'Вітаю!',language:'uk'});
  expect(requests[0].audition_id).toBe(requests[1].audition_id);
  expect(requests[0].comparison_seed).toBe(requests[1].comparison_seed);
  await take.getByRole('link',{name:'Review this take'}).click();
  await expect(page).toHaveURL(/\/voices\/\?section=review&preview=c{32}/);
  await expect(page.getByText('Your private persona recording and its spoken wording are ready to review.')).toBeVisible();
  expect(await page.locator('textarea').evaluateAll(nodes=>nodes.map(node=>(node as HTMLTextAreaElement).value))).toContain(spoken);
  expect(heart.requests.filter(item=>item.path==='/api/chat/reply')).toHaveLength(1);
});

test('keeps the reply and its delivery intact for an on-demand private audition',async({page})=>{
  const heart=await mockLanguageChat(page),synthesisRequests:string[]=[];
  heart.profiles.find(profile=>profile.id==='voice-live')!.generation={...NATIVE_GENERATION_DEFAULTS,num_step:32};
  const first='Thanks for joining! ',second='We can take this one step at a time.',replyText=first+second;
  const previews:Record<string,unknown>[]=[];
  await page.route(`${HEART}/api/speech-expression/render?cancel_on_disconnect=true`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    previews.push(route.request().postDataJSON());
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({id:'audition',audio_url:'/api/audio/audition.wav'})});
  });
  const fallbackText='A plain fallback reply stays unchanged.';
  const fallbackReason='Local delivery analysis was unavailable. Neutral delivery is used; the message is unchanged.';
  let replies=0;
  page.on('request',request=>{if(request.method()==='POST'&&new URL(request.url()).pathname==='/api/synthesize')synthesisRequests.push(request.url());});
  await page.route(`${HEART}/api/chat/reply`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    const body=route.request().postDataJSON() as Record<string,unknown>;
    heart.requests.push({path:'/api/chat/reply',body});
    replies++;
    const text=replies===1?replyText:fallbackText;
    const delivery:DeliveryPlan=replies===1?{
      source:'llm',available:true,reason:null,model_id:'english-small',language:'en',text_sha256:'a'.repeat(64),timings:{analysis_seconds:.4},
      segments:[{index:0,start_char:0,end_char:first.length,text:first,emotion:'happy',speech_type:'conversation',pace:'brisk'},
                {index:1,start_char:first.length,end_char:text.length,text:second,emotion:'calm',speech_type:'narration',pace:'slow'}],
    }:{
      source:'neutral',available:false,reason:fallbackReason,model_id:null,language:'en',text_sha256:'b'.repeat(64),timings:{analysis_seconds:0},
      segments:[{index:0,start_char:0,end_char:text.length,text,emotion:'neutral',speech_type:'normal',pace:'normal'}],
    };
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({id:`delivery-${replies}`,text,is_ai:true,language:'en',persona_id:'language-host',model_id:'english-small',
      moderation:{decision:'unreviewed',available:false,reason:'Private open mode: automated content review was not run.'},
      timings:{inference_seconds:1.2,expression_seconds:delivery.timings!.analysis_seconds},delivery_plan:delivery})});
  });
  await page.goto('/streamer/?tab=chat');await page.getByRole('button',{name:'Test persona',exact:true}).click();
  const chat=page.getByRole('region',{name:'Try your AI persona',exact:true});
  await chat.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('Give a warm welcome and then some reassurance.');
  await chat.getByRole('button',{name:'Generate AI reply',exact:true}).click();
  const bubble=chat.locator('.live-chat-bubble.is-ai').first();
  await expect(bubble.locator('.live-chat-response-text')).toHaveText(replyText);
  expect(previews).toHaveLength(0);
  await bubble.getByText('Listen privately',{exact:true}).click();
  await bubble.getByRole('combobox',{name:'Preview voice'}).selectOption('voice-live');
  await bubble.getByRole('button',{name:'Prepare private audio'}).click();
  await expect(bubble.getByLabel('Private persona reply audio')).toHaveAttribute('src',/audition\.wav$/);
  await bubble.getByText('Listen privately',{exact:true}).click();
  await bubble.getByText('Listen privately',{exact:true}).click();
  expect(previews).toHaveLength(1);
  expect(previews[0]).toMatchObject({text:replyText,language:'en',profile_id:'voice-live',mode:'manual',quality:'profile',align_words:false,use_live_pronunciations:true,
    segments:[{text:first,emotion:'happy',pace:'brisk'},{text:second,emotion:'calm',pace:'slow'}]});
  expect(replies).toBe(1);
  await bubble.getByRole('checkbox',{name:'Quick preview (16 steps)'}).check();
  await bubble.getByRole('button',{name:'Prepare private audio'}).click();
  await expect.poll(()=>previews.length).toBe(2);
  expect(previews[1]).toMatchObject({text:replyText,quality:'fast',align_words:false});
  expect(previews[0].audition_id).toMatch(/^[0-9a-f]{32}$/);
  expect(previews[1].audition_id).not.toBe(previews[0].audition_id);
  expect(previews[1].comparison_seed).toBe(previews[0].comparison_seed);
  await bubble.getByRole('checkbox',{name:'Quick preview (16 steps)'}).uncheck();
  await expect(bubble.getByLabel('Private persona reply audio')).toBeVisible();
  await page.getByRole('button',{name:'Close persona test'}).click();
  await page.getByRole('button',{name:'Test persona',exact:true}).click();
  await bubble.getByText('Listen privately',{exact:true}).click();
  await expect(bubble.getByLabel('Private persona reply audio')).toBeVisible();
  expect(previews).toHaveLength(2);
  const suggested=bubble.locator('details[aria-label="AI reply delivery plan"]');
  await suggested.getByText('Suggested vocal delivery',{exact:true}).click();
  await expect(suggested).toHaveAttribute('open','');
  await expect(suggested.getByRole('listitem')).toHaveCount(2);
  await expect(suggested.getByRole('listitem').nth(0)).toContainText('Happy · Conversation · Brisk pace');
  await expect(suggested.getByRole('listitem').nth(0).locator('p')).toHaveText(first.trim());
  await expect(suggested.getByRole('listitem').nth(1)).toContainText('Calm · Narration · Slower pace');
  await expect(suggested.getByRole('listitem').nth(1).locator('p')).toHaveText(second);
  await expect(suggested).toContainText('Matching voice recordings are selected when this reply enters the speech queue.');

  await chat.getByRole('textbox',{name:'Message for AI persona',exact:true}).fill('Keep this reply even if delivery analysis is unavailable.');
  await chat.getByRole('button',{name:'Generate AI reply',exact:true}).click();
  const fallback=chat.locator('.live-chat-bubble.is-ai').last();
  await expect(fallback.locator('.live-chat-response-text')).toHaveText(fallbackText);
  const neutral=fallback.locator('details[aria-label="AI reply delivery plan"]');
  await neutral.getByText('Neutral vocal delivery fallback',{exact:true}).click();
  await expect(neutral).toContainText(fallbackReason);
  await expect(neutral).not.toContainText('The local model suggested these delivery styles.');
  await expect(neutral.getByRole('listitem')).toHaveCount(0);
  expect(replies).toBe(2);
  expect(synthesisRequests).toEqual([]);
  expect(heart.requests.filter(request=>request.path==='/api/chat/reply').every(request=>request.body.speak===false)).toBe(true);
  await suggested.getByRole('link',{name:'Try this reply privately',exact:true}).click();
  await expect(page).toHaveURL(/\/settings\/\?preview=reply#expression-private-preview$/);
  const privatePreview=page.getByRole('region',{name:'Private speaking style preview',exact:true});
  await expect(privatePreview.getByRole('textbox',{name:'Delivery preview message',exact:true})).toHaveValue(replyText);
  await privatePreview.getByRole('combobox',{name:'Delivery preview voice',exact:true}).selectOption('voice-live');
  await expect(privatePreview.getByRole('combobox',{name:'Emotion for section 1',exact:true})).toHaveValue('happy');
  await expect(privatePreview.getByRole('combobox',{name:'Pace for section 2',exact:true})).toHaveValue('slow');
  await expect(privatePreview).toContainText('This does not send an alert');
  expect(synthesisRequests).toEqual([]);
});
