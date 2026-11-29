import {test,expect} from '@playwright/test';
import {mockObservability,sourceState} from './observability-fixture';

// Opt in when all three local consumer dev servers are available.
const enabled=process.env.MYMIO_OBSERVABILITY_ALL_APPS==='1';
for(const app of [{name:'Mymio',origin:'http://127.0.0.1:3000',prefix:''},{name:'Mymio Live',origin:'http://127.0.0.1:3002',prefix:'/live'},{name:'Mymio Studio',origin:'http://127.0.0.1:3001',prefix:'/studio'}]){
  for(const mode of ['simple','advanced'] as const)test(`${app.name} exposes Observability in ${mode} view and releases its page stream on navigation`,async({page})=>{
    test.skip(!enabled,'Set MYMIO_OBSERVABILITY_ALL_APPS=1 with the three consumer servers running.');
    await mockObservability(page);await page.addInitScript(value=>localStorage.setItem('mymio-interface-mode',value),mode);
    await page.goto(`${app.origin}${app.prefix}/voices/`);
    const navigation=page.getByRole('navigation',{name:'Main navigation',exact:true});
    const logs=navigation.getByRole('link',{name:'Observability',exact:true});
    await expect(logs).toBeVisible();await expect(logs).toHaveAttribute('href',`${app.prefix}/observability/`);
    await logs.click();await expect(page.getByRole('heading',{name:'Observability',exact:true})).toBeVisible();
    await expect(page.getByRole('group',{name:'Interface view',exact:true}).getByRole('button',{name:mode==='simple'?'Simple':'Advanced',exact:true})).toHaveAttribute('aria-pressed','true');
    await expect.poll(async()=>(await sourceState(page)).length).toBe(1);await expect(page.locator('.observability-footer')).toHaveCount(0);
    await navigation.getByRole('link',{name:'My voices',exact:true}).click();
    await expect(page.getByRole('heading',{name:'My voices.',exact:true})).toBeVisible();
    await expect.poll(async()=>(await sourceState(page)).every(source=>source.closed)).toBe(true);
  });
}
