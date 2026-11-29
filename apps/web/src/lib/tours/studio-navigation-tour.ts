import type {Tour,TourContext} from './types';
import {toolsDialogGuideId,toolsVisit} from './tools-navigation';
import {toolDestinationTour} from './tool-destinations';

export function studioNavigationTour(ctx:TourContext):Tour|null{
  if(ctx.view!=='studio')return null;
  const id=ctx.dialogId?toolsDialogGuideId(ctx.dialogId,ctx.root):toolsVisit(ctx);
  return toolDestinationTour(id);
}
