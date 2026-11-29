import {test,expect} from '@playwright/test';
import {mockModelCatalog} from './model-hub-fixture';
import {HEART,mockHeart} from './heart-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

for(const width of [1440,1024,390]){
  test(`model browsing keeps imports on demand and language search stays usable at ${width}px`,async({page})=>{
    const heart=await mockModelCatalog(page);
    await page.setViewportSize({width,height:982});
    await page.goto(livePrefix+'/models/');
    const hub=page.getByRole('region',{name:'Language and model catalog',exact:true});
    const browse=hub.getByRole('button',{name:'Browse languages',exact:true});
    await browse.click();
    const picker=page.getByRole('dialog',{name:'Browse languages',exact:true}),languages=picker.getByRole('complementary',{name:'Choose a language',exact:true});
    await expect(languages.getByRole('button',{name:/^Polish/})).toBeVisible();
    await expect(languages.getByRole('button',{name:/^Japanese/})).toBeHidden();
    await languages.getByRole('searchbox',{name:'Search languages',exact:true}).fill('jap');
    await languages.getByRole('button',{name:/^Japanese/}).click();
    await expect(picker).toBeHidden();
    await expect(hub.getByRole('article')).toHaveCount(1);
    await expect(hub.getByRole('article')).toContainText('Japanese different architecture');
    await hub.getByRole('combobox',{name:'Browse models by language',exact:true}).selectOption('all');
    await expect(hub.locator('.catalog-variant').first()).toBeVisible();
    const importer=page.getByRole('dialog',{name:'Add a model from a link',exact:true});
    await expect(importer).toBeHidden();
    await hub.getByRole('button',{name:'Add model',exact:true}).click();
    await expect(importer).toBeVisible();
    await importer.getByRole('button',{name:'Close dialog',exact:true}).click();
    await browse.click();
    await languages.getByRole('searchbox',{name:'Search languages',exact:true}).fill('');
    await languages.getByRole('button',{name:'Browse all languages',exact:true}).click();
    await expect(languages.getByRole('button',{name:/^Japanese/})).toBeVisible();
    await expect(languages.getByRole('button',{name:'Hide language index',exact:true})).toHaveAttribute('aria-expanded','true');
    expect(heart.downloads).toEqual([]);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  });

  test(`provider setup follows its jump navigation and retains credentials at ${width}px`,async({page})=>{
    await mockHeart(page);
    await page.route(`${HEART}/api/integrations`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},contentType:'application/json',body:'[]'}));
    await page.setViewportSize({width,height:982});
    await page.goto(livePrefix+'/connections/');
    const se=page.locator('#connect-streamelements'),sl=page.locator('#connect-streamlabs');
    await se.getByLabel('Channel ID').fill('retained-channel');
    await se.getByLabel('Connection token').fill('retained-local-draft');
    const seBox=await se.boundingBox(),slBox=await sl.boundingBox();
    expect(slBox!.y).toBeGreaterThanOrEqual(seBox!.y+seBox!.height);
    const nav=page.getByRole('navigation',{name:'Choose a streaming provider',exact:true});
    await nav.getByRole('link',{name:/Streamlabs/}).focus();
    await page.keyboard.press('Enter');
    await expect(sl).toBeFocused();
    await expect(se.getByLabel('Connection token')).toHaveValue('retained-local-draft');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  });
}

test('renders the official package single-paragraph evidence without crashing the hub',async({page})=>{
  const heart=await mockModelCatalog(page);
  heart.catalog.models[0].source_evidence='All bundled files have verified hashes.';
  heart.catalog.models.splice(1);
  heart.catalog.verification_job={id:'previous-check',kind:'catalog:verify',status:'complete',progress:100,eta_seconds:null,message:'A previous source check is kept in history.',result:null};
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(livePrefix+'/models/');
  const model=page.getByRole('article',{name:'Weight OmniVoice',exact:true});
  await model.getByRole('button',{name:'Model details',exact:true}).click();
  const details=page.getByRole('dialog',{name:'Model details · OmniVoice',exact:true});
  await details.getByText('Required files and compatibility',{exact:true}).click();
  await expect(details).toContainText('All bundled files have verified hashes.');
  await details.getByRole('button',{name:'Close dialog',exact:true}).click();
  await page.getByRole('button',{name:'Catalog tools',exact:true}).click();
  await expect(page.locator('.catalog-readiness-summary')).toHaveCount(0);
  await expect(page.getByText('A previous source check is kept in history.',{exact:true})).toBeHidden();
  await page.getByText('Model index activity and source status',{exact:true}).click();
  await expect(page.getByText('A previous source check is kept in history.',{exact:true})).toBeVisible();
  await expect(page.locator('main h1')).toHaveCount(1);
  expect(errors).toEqual([]);
});
