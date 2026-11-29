import{test,expect}from'@playwright/test';
import{mockHeart}from'./heart-fixture';

const view=(page:import('@playwright/test').Page)=>page.getByRole('group',{name:'Interface view',exact:true});

test('new browser starts Simple; switching retains a voice draft and persists through navigation and reload',async({page})=>{
 const heart=await mockHeart(page,{interfaceMode:null});
 await page.goto('/voices/');
 await expect(view(page).getByRole('button',{name:'Simple',exact:true})).toHaveAttribute('aria-pressed','true');
 await expect(page.locator('.sidebar a[href="/fine-tuning/"]')).toBeHidden();
 const name=page.getByRole('textbox',{name:'Voice name',exact:true});await name.fill('Keep this voice draft');
 await view(page).getByRole('button',{name:'Advanced',exact:true}).click();
 await expect(name).toHaveValue('Keep this voice draft');
 await expect(page.locator('.sidebar a[href="/fine-tuning/"]')).toBeVisible();
 await view(page).getByRole('button',{name:'Simple',exact:true}).click();await expect(name).toHaveValue('Keep this voice draft');
 await view(page).getByRole('button',{name:'Advanced',exact:true}).click();
 await page.goto('/settings/');await page.reload();
 await expect(view(page).getByRole('button',{name:'Advanced',exact:true})).toHaveAttribute('aria-pressed','true');
 expect(await page.evaluate(()=>localStorage.getItem('mymio-interface-mode'))).toBe('advanced');
 expect(heart.requests).toEqual([]);
});

test('view choice synchronizes between open tabs without clearing an unfinished voice name',async({page,context})=>{
 await mockHeart(page,{interfaceMode:null});await page.goto('/voices/');
 const name=page.getByRole('textbox',{name:'Voice name',exact:true});await name.fill('Still editing this');
 const other=await context.newPage();await mockHeart(other,{interfaceMode:null});await other.goto('/settings/');
 await view(other).getByRole('button',{name:'Advanced',exact:true}).click();
 await expect(view(page).getByRole('button',{name:'Advanced',exact:true})).toHaveAttribute('aria-pressed','true');
 await expect(name).toHaveValue('Still editing this');
 await view(page).getByRole('button',{name:'Simple',exact:true}).click();
 await expect(view(other).getByRole('button',{name:'Simple',exact:true})).toHaveAttribute('aria-pressed','true');
 await other.close();
});

test('view control remains usable when browser preference storage is unavailable',async({page})=>{
 await mockHeart(page,{interfaceMode:null});
 await page.addInitScript(()=>{Storage.prototype.getItem=()=>{throw new DOMException('Unavailable','SecurityError');};Storage.prototype.setItem=()=>{throw new DOMException('Unavailable','SecurityError');};});
 await page.goto('/settings/');
 await view(page).getByRole('button',{name:'Advanced',exact:true}).click();
 await expect(view(page).getByRole('button',{name:'Advanced',exact:true})).toHaveAttribute('aria-pressed','true');
 await view(page).getByRole('button',{name:'Simple',exact:true}).click();
 await expect(view(page).getByRole('button',{name:'Simple',exact:true})).toHaveAttribute('aria-pressed','true');
});

test('switching from a contextual Advanced notice retains keyboard focus on the visible mode control',async({page})=>{
 await mockHeart(page,{interfaceMode:null});await page.goto('/training/');
 const button=page.getByRole('button',{name:'Switch to Advanced',exact:true}).first();await expect(button).toBeEnabled();await button.focus();await page.keyboard.press('Enter');
 await expect(view(page).getByRole('button',{name:'Advanced',exact:true})).toBeFocused();
 await expect(page.locator('.training-workflow')).toBeVisible();
});

for(const width of[320,1024])test(`both view controls fit and remain keyboard-operable at ${width}px`,async({page})=>{
 await mockHeart(page,{interfaceMode:null});await page.setViewportSize({width,height:900});await page.goto('/voices/');
 const advanced=view(page).getByRole('button',{name:'Advanced',exact:true});await expect(advanced).toBeEnabled();await advanced.focus();await page.keyboard.press('Enter');
 await expect(advanced).toHaveAttribute('aria-pressed','true');
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await view(page).getByRole('button',{name:'Simple',exact:true}).click();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
