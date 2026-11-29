import {test,expect} from '@playwright/test';
import {mockHeart} from './heart-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';

function luminance(color:string){const values=color.match(/[\d.]+/g)!.slice(0,3).map(Number).map(value=>value/255).map(value=>value<=.04045?value/12.92:((value+.055)/1.055)**2.4);return values.reduce((sum,value,index)=>sum+value*[.2126,.7152,.0722][index],0);}
function contrast(a:string,b:string){const values=[luminance(a),luminance(b)].sort((x,y)=>y-x);return(values[0]+.05)/(values[1]+.05);}

test('page titles and panel headings use the same type hierarchy across workspaces',async({page})=>{
  await mockSpeechSandbox(page);
  for(const route of ['/voices/','/sandbox/','/studio/','/streamer/','/settings/','/models/']){
    await page.goto(route);const title=page.locator('main h1');await expect(title).toHaveCSS('font-size','32px');
    await expect(title).toHaveCSS('font-weight','600');expect(await title.evaluate(element=>getComputedStyle(element).fontFamily)).toContain('Segoe UI');
    const headings=page.locator('main .panel-header h2,main .panel-title h2');
    if(await headings.count())await expect(headings.first()).toHaveCSS('font-size','16px');
  }
});

test('enabled controls and primary actions have measurable contrast and visible keyboard focus',async({page})=>{
  await mockHeart(page);await page.goto('/voices/?section=create');
  const button=page.getByRole('button',{name:'Add a voice',exact:true});
  const colors=await button.evaluate(element=>{const s=getComputedStyle(element);return{color:s.color,background:s.backgroundColor};});
  expect(contrast(colors.color,colors.background)).toBeGreaterThanOrEqual(4.5);
  const input=page.getByRole('textbox',{name:'Voice name',exact:true});
  await expect(input).toBeVisible();
  const field=await input.evaluate(element=>{const s=getComputedStyle(element);return{border:s.borderTopColor,background:s.backgroundColor};});
  expect(contrast(field.border,field.background)).toBeGreaterThanOrEqual(3);
  await input.focus();await expect(input).toHaveCSS('outline-style','solid');await expect(input).toHaveCSS('outline-width','2px');
});

test('phone forms and modals share readable text, sized controls and bounded surfaces',async({page})=>{
  await mockSpeechSandbox(page);await page.setViewportSize({width:390,height:844});await page.goto('/studio/');
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Project settings',exact:true}),field=dialog.getByRole('combobox',{name:'Split script by',exact:true});
  await expect(field).toHaveCSS('font-size','16px');expect((await field.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await field.evaluate(element=>{const select=element as HTMLSelectElement,s=getComputedStyle(select),context=document.createElement('canvas').getContext('2d')!;context.font=`${s.fontSize} ${s.fontFamily}`;return context.measureText(select.selectedOptions[0].text).width+parseFloat(s.paddingLeft)+parseFloat(s.paddingRight)<=select.clientWidth+1;})).toBe(true);
  const box=(await dialog.boundingBox())!;expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(390);
  await expect(dialog.locator('.live-chat-dialog-heading h2')).toHaveCSS('font-size','21px');
  await expect(dialog.locator('.select-wrap select').first()).toHaveCSS('border-top-width','0px');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});

test('workspace styling preserves configured overlay text sizes and fonts',async({page})=>{
  await mockHeart(page);await page.goto('/streamer/?tab=overlay');
  await page.getByText('Caption style', {exact:true}).click();
  await page.getByRole('combobox',{name:'Font family',exact:true}).selectOption('mono');
  await page.getByRole('spinbutton',{name:'Text size',exact:true}).fill('47');
  const message=page.locator('.overlay-stage .overlay-message');
  await expect(message).toHaveCSS('font-size','47px');
  expect(await message.evaluate(element=>getComputedStyle(element).fontFamily)).toContain('Consolas');
  await expect(page.locator('.overlay-stage')).toHaveCSS('color','rgb(233, 232, 230)');
});
