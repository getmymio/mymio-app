import{test,expect}from'@playwright/test';
import{mockModelCatalog}from'./model-hub-fixture';
import{HEART,mockHeart}from'./heart-fixture';
const mode=(page:import('@playwright/test').Page)=>page.getByRole('group',{name:'Interface view',exact:true});

test('Simple shows usable models while preserving the Advanced search and review filter',async({page})=>{
 const heart=await mockModelCatalog(page);await page.goto('/models/?language=French');
 const hub=page.getByRole('region',{name:'Language and model catalog',exact:true});
 const query=hub.getByRole('searchbox',{name:'Search models and repositories',exact:true});await query.fill('community/fr-voice');
 const filters=hub.getByRole('group',{name:'Model availability',exact:true});await filters.getByRole('button',{name:/^Needs review/}).click();
 await expect(hub.getByRole('article')).toHaveCount(1);await expect(hub.getByRole('article')).toContainText('French legacy weights');
 await mode(page).getByRole('button',{name:'Simple',exact:true}).click();
 await expect(hub.getByRole('article')).toHaveCount(1);await expect(hub.getByRole('article')).toContainText('French base weights');
 await expect(page.getByLabel('Hugging Face link',{exact:true})).toBeHidden();
 await mode(page).getByRole('button',{name:'Advanced',exact:true}).click();
 await expect(query).toHaveValue('community/fr-voice');await expect(filters.getByRole('button',{name:/^Needs review/})).toHaveAttribute('aria-pressed','true');
 await expect(hub.getByRole('article')).toContainText('French legacy weights');expect(heart.downloads).toEqual([]);
});

test('Simple connection setup preserves an alternate token type chosen in Advanced',async({page})=>{
 await mockHeart(page,{interfaceMode:null});let submitted:Record<string,unknown>|null=null;
 const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
 const initial={provider:'streamelements',status:'disconnected',message:'Ready',token_configured:false,dependencies_available:true};
 await page.route(`${HEART}/api/integrations**`,async route=>{
  if(route.request().method()==='OPTIONS'){await route.fulfill({status:204,headers});return;}
  const isConnect=route.request().url().endsWith('/connect');if(isConnect)submitted=route.request().postDataJSON();
  await route.fulfill({headers,contentType:'application/json',body:JSON.stringify(isConnect?{...initial,status:'connecting'}:[initial])});
 });
 await page.goto('/connections/');await mode(page).getByRole('button',{name:'Advanced',exact:true}).click();
 const provider=page.locator('#connect-streamelements');await provider.getByRole('combobox',{name:'Token type',exact:true}).selectOption('apikey');
 await mode(page).getByRole('button',{name:'Simple',exact:true}).click();
 await expect(provider).toContainText('Using your selected API key connection type.');
 await provider.getByLabel('Channel ID',{exact:true}).fill('channel-draft');await provider.getByLabel('Connection token',{exact:true}).fill('test-local-token');
 await provider.getByRole('button',{name:'Connect StreamElements',exact:true}).click();
 await expect.poll(()=>submitted).toEqual({token:'test-local-token',channel_id:'channel-draft',token_type:'apikey'});
});
