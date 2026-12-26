import type {Tour,TourContext,TourStep} from './types';
import {toolsDialogGuideId,toolsVisit} from './tools-navigation';
import {toolDestinationTour} from './tool-destinations';

function shot(visual:TourStep['visual'],title:string,instruction:string,from:string,action:string,to:string):TourStep{
  return {visual,title,instruction,from,to,demo:{action,before:from,after:to}};
}

const clipFarm:Tour={
  id:'studio-clip-farm',title:'Turn a stream into clips',steps:[
    shot('capture','Start from a link','Import a YouTube recording or a Twitch VOD. Choose Prepare Shorts after import for automatic cuts. A Twitch clips page opens the original clips directly.','YouTube or Twitch link','Import recording','Review'),
    shot('capture','Plan your uploads','Open Prepare my week. Check the cuts, approve your picks and review the channel and release times before sending anything to YouTube.','Prepare my week','Approve & next','Review upload'),
    shot('inspect','Find the moment people noticed','Choose Recording + Twitch to compare chat with the stream. Set the clip length and minimum score, then choose Find clips. Lower the score for quieter streams.','Recording + Twitch','Find clips','Highlights ranked by score'),
    shot('timeline','Keep the setup and the payoff','In Review, play the strongest clip first. Adjust its start and end in Cut. Keep the suggested title or choose Edit title to change it.','Suggested cut','Preview the cut','A complete moment'),
    shot('design','Frame the Short','Choose a vertical layout. Check the camera box in Regions after each scene change. Use Chat to show messages and Subtitles to place captions away from faces.','Landscape source','Adjust regions','Portrait preview'),
    shot('queue','Decide which clips to keep','Press A to accept or R to reject. You can return to a clip and change your decision. After editing an accepted clip, accept it again.','Pending clips','Accept or reject','Review complete'),
    shot('storage','Download the shortlist','In Exports, render your accepted clips. Open Saved clips to preview past versions, download MP4s and subtitles, or review Twitch originals.','Accepted clips','Export this clip','Saved clips'),
  ],
};

const videoEditor:Tour={
  id:'studio-video-cut',title:'Find and edit a stream highlight',steps:[
    shot('capture','Find your first cut','Choose a recording or drop a file into the editor. Play to the first frame you want, mark the start and end, then choose Add to edit.','Morning ride.mp4','Add to edit','Selected range'),
    shot('inspect','Ask Studio for a draft','Choose Make an edit draft to find highlights or tighten speech. Listen to each suggestion and keep the cuts that tell your story.','Recording','Make an edit draft','Suggested cuts'),
    shot('route','Find highlights with Clip Farm','For a long recording, open Clip Farm. Choose the reactions to look for, then review the scored clips before exporting. You can also import a Twitch VOD with chat.','Stream recording','Find clips','Clips to review'),
    shot('timeline','Keep a second version','Reorder the cuts, then choose Preview edit. Save a named version before trying a shorter sequence or a different crop.','Three cuts','Preview edit','Saved version'),
    shot('storage','Make the clip and the Short','Choose the landscape and vertical pair in the export controls. Check both previews so the subject stays in frame, then export both sizes.','Export framing','Export video','Two MP4 files'),
  ],
};

const sources:Tour={
  id:'studio-stream-sources',title:'Bring a stream into Studio',steps:[
    shot('capture','Save what just happened','Connect OBS and start Replay Buffer before the action. When the moment happens, choose Save replay to Studio, then Edit replay.','Replay Buffer','Save replay to Studio','Editable replay'),
    shot('route','Bring in a channel moment','Open a Twitch clip to edit its video directly. A Twitch marker or Kick broadcast mark gives you a time to find in your own recording.','Channel moments','Choose a marker','Broadcast time'),
    shot('timeline','Match the clocks','Choose the matching recording. Find a moment you recognize on both clocks and align them. Preview the range before adding it to your edit.','Broadcast time','Match one moment','Recording time'),
  ],
};

export function studioNavigationTour(ctx:TourContext):Tour|null{
  if(ctx.view!=='studio')return null;
  if(ctx.dialogId==='studio-clip-farm')return clipFarm;
  if(!ctx.dialogId){
    const room=ctx.root.querySelector('.studio-room-tabs')?.getAttribute('data-room');
    if(room==='video')return videoEditor;
    if(room==='sources')return sources;
  }
  const id=ctx.dialogId?toolsDialogGuideId(ctx.dialogId,ctx.root):toolsVisit(ctx);
  return toolDestinationTour(id);
}
