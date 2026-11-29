import {openModels,openPersona,closeChatDialog} from './chat-dialog-helpers';
import {test,expect} from '@playwright/test';
import type {ChatModel} from '../src/lib/live-chat';
import {HEART} from './heart-fixture';
import {mockLanguageChat} from './live-language-fixture';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'POST,OPTIONS'};
const importedModel=(id:string,status:'ready'|'available'):ChatModel=>({id,name:'My community model',parameters:'Custom',quantization:'GGUF',size_bytes:250000000,license:'User supplied',languages:['English','Polish'],language_codes:['en','pl'],language_focus:'multilingual',source_url:'https://huggingface.co/example/community-model',status,speed_hint:'User-imported model. Verify its language support and behavior before using it.',recommended:false,chat_format:'auto',user_import:true,verification:'user-import',source_kind:id==='custom-local'?'file':'huggingface',downloadable:id!=='custom-local'});

test('adds pinned Hugging Face metadata with declared languages and waits for an explicit model download',async({page})=>{
  const heart=await mockLanguageChat(page);let body:Record<string,unknown>|null=null;
  await page.route(`${HEART}/api/chat/imports/huggingface`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    body=route.request().postDataJSON();const model=importedModel('custom-hf','available');heart.models.push(model);await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(model)});
  });
  await page.goto('/streamer/?tab=chat');await openModels(page);const panel=page.getByRole('region',{name:'Import a custom chat model',exact:true});await panel.getByText('Add your own GGUF model',{exact:false}).click();
  await panel.getByRole('textbox',{name:'Custom chat model name',exact:true}).fill('My community model');await panel.getByRole('textbox',{name:'Hugging Face repository',exact:true}).fill('example/community-model');await panel.getByRole('textbox',{name:'GGUF filename',exact:true}).fill('weights/model-Q4_K_M.gguf');await panel.getByRole('checkbox',{name:'Custom model supports Polish',exact:true}).check();await panel.getByRole('combobox',{name:'Custom model reply format',exact:true}).selectOption('chatml');await panel.getByRole('button',{name:'Add custom chat model',exact:true}).click();
  await expect(panel).toContainText('was added to your model list.');expect(body).toMatchObject({name:'My community model',repo:'example/community-model',filename:'weights/model-Q4_K_M.gguf',language_codes:['en','pl'],chat_format:'chatml'});
  const card=page.getByRole('article',{name:'Chat model My community model',exact:true});await expect(page.getByRole('button',{name:'Download selected model',exact:true})).toHaveCount(0);await card.getByRole('button',{name:'Select model',exact:true}).click();await expect(page.getByRole('button',{name:'Download selected model',exact:true})).toBeVisible();await expect(card).toContainText('language and reply format are user-declared');expect(heart.requests.filter(item=>item.path.endsWith('/download'))).toHaveLength(0);expect(heart.chatSettings.model_by_language?.en).toBe('english-small');
});

test('uploads a local GGUF with format and language fields and preserves the selected file after a server rejection',async({page})=>{
  const heart=await mockLanguageChat(page);let attempt=0;const uploads:string[]=[];
  await page.route(`${HEART}/api/chat/imports/file`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    uploads.push(route.request().postDataBuffer()!.toString('latin1'));attempt++;
    if(attempt===1){await route.fulfill({headers,status:422,contentType:'application/json',body:JSON.stringify({detail:'The selected GGUF metadata could not be checked. Please choose a supported file.'})});return;}
    const model=importedModel('custom-local','ready');heart.models.push(model);await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(model)});
  });
  await page.goto('/streamer/?tab=chat');await openModels(page);const panel=page.getByRole('region',{name:'Import a custom chat model',exact:true});await panel.getByText('Add your own GGUF model',{exact:false}).click();await panel.getByRole('combobox',{name:'Chat model import source',exact:true}).selectOption('file');await panel.getByRole('textbox',{name:'Custom chat model name',exact:true}).fill('My community model');await panel.getByRole('checkbox',{name:'Custom model supports Polish',exact:true}).check();await panel.getByRole('combobox',{name:'Custom model reply format',exact:true}).selectOption('llama-3');
  await panel.getByLabel('Local GGUF file',{exact:true}).setInputFiles({name:'local-model.gguf',mimeType:'application/octet-stream',buffer:Buffer.from('GGUF\x03\x00\x00\x00fixture-metadata')});
  await panel.getByRole('button',{name:'Add custom chat model',exact:true}).click();await expect(panel.getByRole('alert')).toContainText('metadata could not be checked');await expect(panel.getByRole('textbox',{name:'Custom chat model name',exact:true})).toHaveValue('My community model');await expect(panel.getByLabel('Local GGUF file',{exact:true})).toHaveValue(/local-model\.gguf$/);await expect(panel.getByRole('combobox',{name:'Custom model reply format',exact:true})).toHaveValue('llama-3');
  await panel.getByRole('button',{name:'Add custom chat model',exact:true}).click();await expect(panel).toContainText('was imported on this computer.');expect(uploads).toHaveLength(2);expect(uploads[1]).toContain('filename="local-model.gguf"');expect(uploads[1]).toContain('GGUF');expect(uploads[1]).toContain('en,pl');expect(uploads[1]).toContain('llama-3');
  const card=page.getByRole('article',{name:'Chat model My community model',exact:true});await expect(card).toContainText('Downloaded');await expect(card.getByRole('button',{name:'Download chat model',exact:true})).toHaveCount(0);await expect(panel.getByLabel('Local GGUF file',{exact:true})).toHaveValue('');expect(heart.chatSettings.model_by_language?.en).toBe('english-small');
  heart.models.find(model=>model.id==='custom-local')!.status='available';await closeChatDialog(page);await page.getByRole('button',{name:'Refresh local AI settings',exact:true}).click();await openModels(page);await expect(card).toContainText('Missing local file');await expect(card).toContainText('Re-import the original GGUF if the file is missing.');await expect(card.getByRole('button',{name:'Download chat model',exact:true})).toHaveCount(0);
});
