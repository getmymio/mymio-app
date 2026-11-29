import type {Page} from '@playwright/test';

export async function openModels(page:Page){
  const dialog=page.getByRole('dialog',{name:'Choose your reply model',exact:true});
  if(!await dialog.isVisible())await page.getByRole('button',{name:'Choose model',exact:true}).click();
  return page.getByRole('region',{name:'Local chat model and settings',exact:true});
}
export async function openPersona(page:Page){
  const dialog=page.getByRole('dialog',{name:'Shape your AI persona',exact:true});
  if(!await dialog.isVisible())await page.getByRole('button',{name:/^(Create persona|Edit persona|Continue persona)$/}).click();
  return page.getByRole('region',{name:'Twenty-question persona setup',exact:true});
}
export async function closeChatDialog(page:Page){
  const button=page.getByRole('button',{name:/^Close (persona setup|model selection)$/});
  if(await button.isVisible())await button.click();
}
