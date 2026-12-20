"""Render an episode from its owned, independently synchronized tracks."""
from __future__ import annotations

import math
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Literal

from pydantic import BaseModel, ConfigDict, Field

from .studio_video_media import LOCAL_INPUT, frame_filter, join_video_parts
from .voice_import_source import MediaToolError, ffmpeg_tool, run_process


@dataclass(frozen=True)
class EpisodeInput:
    source_id: str
    participant: str
    kind: str
    path: Path
    offset: float
    duration: float
    has_audio: bool
    has_video: bool
    pickup: bool = False

    @property
    def end(self):
        return self.offset + self.duration


class TrackMix(BaseModel):
    model_config = ConfigDict(extra='forbid',allow_inf_nan=False)
    gain_db: float = Field(default=0,ge=-48,le=12)
    muted: bool = Field(default=False,strict=True)
    cleanup: Literal['off','light','room'] = 'off'
    include_pickup: bool = Field(default=False,strict=True)


class EpisodeEdit(BaseModel):
    model_config = ConfigDict(extra='forbid')
    layout: Literal['program','grid','speaker','presentation'] = 'program'
    featured: str | None = Field(default=None,pattern=r'^[a-f0-9]{32}$')
    switch_pace: Literal['calm','natural','quick'] = 'natural'
    smart_mute: bool = Field(default=False,strict=True)
    mix: dict[str,TrackMix] = Field(default_factory=dict,max_length=24)


AUDIO_INPUT = ['-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm,wav,flac,ogg,mp3']
SOURCE_ID = re.compile(r'^[a-f0-9]{32}$')
WINDOW = 90
HOLD = {'calm':2.4,'natural':1.35,'quick':.75}
SILENCE = re.compile(r'silence_(start|end):\s*(-?\d+(?:\.\d+)?)')


def resolve_tracks(meta,episode:EpisodeEdit,load_source:Callable,root:Path,anchor:Path):
    manifest=meta.get('episode_tracks')
    if not isinstance(manifest,list) or not 1<=len(manifest)<=24:
        raise ValueError('Open an episode recording with synchronized tracks first.')
    seen=set()
    tracks=[]
    for row in manifest:
        if not isinstance(row,dict):
            raise ValueError('The episode track list is incomplete. Prepare it again in Guest Room.')
        identifier=row.get('source_id')
        kind=row.get('kind')
        start=row.get('offset_seconds')
        if (not isinstance(identifier,str) or not SOURCE_ID.fullmatch(identifier) or identifier in seen or
                kind not in ('camera','screen','audio') or type(start) not in (int,float) or
                not math.isfinite(start) or not 0<=start<max(.1,float(meta['duration']))):
            raise ValueError('An episode track has invalid timing or identification. Prepare the episode again.')
        folder,details=load_source(identifier)
        path=folder/'source.media'
        if not path.is_file() or not path.resolve().is_relative_to(root.resolve()):
            raise ValueError('A local episode track is no longer available.')
        end=float(details.get('duration',0))
        is_pickup=row.get('request_type')=='pickup'
        duration=min(end,float(meta['duration'])-start)
        bounds=row.get('pickup_range')
        if is_pickup and isinstance(bounds,(tuple,list)) and len(bounds)==2 and all(type(item) in (int,float) and math.isfinite(item) for item in bounds):
            duration=min(duration,float(bounds[1])-start)
        if not math.isfinite(duration) or duration<.05:
            raise ValueError('An episode track has no playable media.')
        participant=row.get('participant_id')
        participant=str(participant)[:96] if participant else identifier
        has_video=kind!='audio' and bool(details.get('width') and details.get('height'))
        tracks.append(EpisodeInput(identifier,participant,kind,path,float(start),duration,bool(details.get('has_audio')),has_video,is_pickup))
        seen.add(identifier)
    if (episode.featured and episode.featured not in seen) or not set(episode.mix).issubset(seen):
        raise ValueError('The episode tracks changed. Review the saved layout before exporting again.')
    if episode.layout in ('grid','speaker') and not any(t.kind=='camera' and t.has_video for t in tracks):
        raise ValueError('Choose an episode layout with an available camera.')
    if episode.layout=='presentation' and not any(t.kind=='screen' and t.has_video for t in tracks):
        raise ValueError('This episode has no screen recording to feature.')
    if episode.featured and episode.layout in ('speaker','presentation','grid'):
        kind='screen' if episode.layout=='presentation' else 'camera'
        if not any(t.kind==kind and t.has_video and t.source_id==episode.featured for t in tracks):
            raise ValueError('Choose a track that supports the selected episode layout.')
    return tuple(tracks),EpisodeInput(meta['id'],'program','camera',anchor,0,float(meta['duration']),
                                     bool(meta.get('has_audio')),True)


def selected_audio(tracks,settings):
    preferred={track.participant for track in tracks if track.kind=='audio' and track.has_audio}
    return [track for track in tracks if track.has_audio and
            (track.kind!='camera' or track.participant not in preferred or track.source_id in settings.mix)]


def speech_windows(text,duration):
    """Turn FFmpeg silence boundaries into speech intervals in a track's clock."""
    speaking=[]
    start=0.
    for event,number in SILENCE.findall(text):
        point=min(duration,max(0.,float(number)))
        if event=='start' and start is not None:
            if point-start>=.25:
                speaking.append((start,point))
            start=None
        elif event=='end':
            start=point
    if start is not None and duration-start>=.25:
        speaking.append((start,duration))
    return speaking


def analyze_cameras(ffmpeg,tracks,settings,stop,report):
    audio=selected_audio(tracks,settings)
    cameras={track.participant for track in tracks if track.kind=='camera'}
    sources=[track for track in audio if track.participant in cameras and track.kind!='screen' and
             not settings.mix.get(track.source_id,TrackMix()).muted]
    active={}
    for index,track in enumerate(sources):
        report(3+6*index/max(1,len(sources)),'Finding speaker turns from the isolated voices.')
        try:
            text=run_process([ffmpeg,'-hide_banner','-nostdin',*AUDIO_INPUT,'-i',track.path,'-map','0:a:0',
                              '-t',f'{track.duration:.6f}','-af','highpass=f=85,silencedetect=n=-34dB:d=0.28',
                              '-vn','-f','null','-'],capture_stderr=True,max_output=3*1024*1024,
                             timeout=max(60,track.duration*2),cancel=stop)
        except (MediaToolError,TimeoutError):
            continue  # Unusable detection leaves the grid visible for that passage.
        active.setdefault(track.participant,[]).extend((start+track.offset,end+track.offset)
                                                      for start,end in speech_windows(text,track.duration))
    return active


def speaker_turns(cameras,speech,start,end,minimum):
    """Use the grid for overlap and wait for a sustained speaker before switching."""
    events={start:[],end:[]}
    for camera in cameras:
        for left,right in speech.get(camera.participant,[]):
            left,right=max(left,camera.offset,start),min(right,camera.end,end)
            if right-left>=.05:
                events.setdefault(left,[]).append((camera.source_id,1))
                events.setdefault(right,[]).append((camera.source_id,-1))
    counts={}
    results={}
    timeline=sorted(events)
    for left,right in zip(timeline,timeline[1:]):
        for identifier,change in events[left]:
            counts[identifier]=counts.get(identifier,0)+change
        solo=[key for key,value in counts.items() if value>0]
        if len(solo)==1 and right-left>=minimum:
            results.setdefault(solo[0],[]).append((left-start,right-start))
    return results


def dimensions(format_name,master_meta):
    if format_name=='vertical':
        return 720,1280
    if format_name=='square':
        return 720,720
    if format_name=='landscape':
        return 1280,720
    width,height=master_meta['width'],master_meta['height']
    ratio=min(1,1920/width,1080/height)
    return max(2,int(width*ratio)//2*2),max(2,int(height*ratio)//2*2)


def tile_bounds(cameras,width,height):
    columns=min(len(cameras),2 if len(cameras)<=4 or height>width else 3)
    rows=math.ceil(len(cameras)/columns)
    return [(i%columns*(width//columns),i//columns*(height//rows),
             width//columns,height//rows) for i in range(len(cameras))]


def placements(cameras,screens,program,settings,width,height,turns):
    """Return overlays in back-to-front order with optional time windows."""
    if settings.layout=='program':
        return [(program,(0,0,width,height),None)]
    if settings.layout=='presentation' and screens:
        primary=next((s for s in screens if s.source_id==settings.featured),screens[0])
        result=[(primary,(0,0,width,height),None)]
        for i,camera in enumerate(cameras[:2]):
            w,h=width//4,height//4
            result.append((camera,(width-w-12,height-(i+1)*(h+12),w,h),None))
        return result
    if settings.layout=='speaker' and settings.featured:
        choice=next((camera for camera in cameras if camera.source_id==settings.featured),None)
        if choice:
            return [(choice,(0,0,width,height),None)]
    if not cameras:
        if settings.layout=='presentation' and program:
            return [(program,(0,0,width,height),None)]
        return []
    result=[(camera,rect,None) for camera,rect in zip(cameras,tile_bounds(cameras,width,height))]
    if settings.layout=='speaker':
        result.extend((camera,(0,0,width,height),turns[camera.source_id]) for camera in cameras if camera.source_id in turns)
    return result


def branch_video(inputs,used):
    graph=[]
    for position,(track,count) in enumerate(used.items()):
        source=f'{inputs[track]}:V:0'
        if count==1:
            graph.append(f'[{source}]null[v{position}b0]')
        else:
            labels=''.join(f'[v{position}b{i}]' for i in range(count))
            graph.append(f'[{source}]split={count}{labels}')
    return graph


def episode_video(views,inputs,start,end,formats,framing,focus):
    outputs=[]
    counts={}
    for _,overlays in views:
        for track,_,_ in overlays:
            counts[track]=counts.get(track,0)+1
    graph=branch_video(inputs,counts)
    position={track:i for i,track in enumerate(counts)}
    branches={}
    for variant,((width,height),overlays) in enumerate(views):
        layer=f'canvas{variant}'
        graph.append(f'color=c=0x121923:s={width}x{height}:r=30:d={end-start:.6f}[{layer}]')
        for n,(track,(x,y,w,h),windows) in enumerate(overlays):
            w,h=max(2,w//2*2),max(2,h//2*2)
            branch=branches.get(track,0)
            branches[track]=branch+1
            delay=max(0,track.offset-start)
            length=min(end,track.end)-max(start,track.offset)
            slot=f'd{variant}_{n}'
            frame=fit_tile(w,h)
            if track.participant=='program' and formats[variant]!='source':
                frame=frame_filter(formats[variant],framing if formats[variant]!='landscape' else 'fit',focus)
            shifted=f'fps=30,trim=duration={length:.6f},{frame},setpts=PTS-STARTPTS+{delay:.6f}/TB'
            graph.append(f'[v{position[track]}b{branch}]{shifted}[{slot}]')
            visible=''
            if windows:
                time_gate='+'.join(f'between(t,{left:.5f},{right:.5f})' for left,right in windows)
                visible=f":enable='gt({time_gate},0)'"
            next_layer=f'canvas{variant}_{n}'
            graph.append(f'[{layer}][{slot}]overlay=x={x}:y={y}:eof_action=pass:repeatlast=0{visible}[{next_layer}]')
            layer=next_layer
        outputs.append(layer)
    return graph,outputs


def fit_tile(width,height):
    return (f'scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2,'
            f'setsar=1,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=0x121923')


def episode_audio(audio,settings,inputs,start,end):
    graph=[]
    labels=[]
    length=end-start
    pickups={track.participant for track in audio if track.pickup and track in inputs and
             not settings.mix.get(track.source_id,TrackMix()).muted}
    for index,track in enumerate(audio):
        mix=settings.mix.get(track.source_id,TrackMix())
        if mix.muted or track not in inputs:
            continue
        playable=min(end,track.end)-max(start,track.offset)
        if playable<=0:
            continue
        shift=round(max(0,track.offset-start)*48000)
        filters=['aresample=48000:async=1:first_pts=0','aformat=channel_layouts=stereo',f'atrim=duration={playable:.6f}']
        if mix.cleanup!='off':
            floor,reduction,frequency=(-42,7,72) if mix.cleanup=='light' else (-38,12,92)
            # Revoice's spectral path compensates for its two 600-sample analysis hops.
            filters += [f'highpass=f={frequency}','apad=pad_len=1800',f'afftdn=nr={reduction}:nf={floor}:tn=1',
                        f'atrim=start_sample=1200:end_sample={1200+round(48000*playable)}','asetpts=N/SR/TB',
                        'acompressor=threshold=0.11:ratio=3:attack=12:release=155:makeup=1.35']
        if settings.smart_mute and track.kind!='screen':
            filters.append('agate=threshold=0.018:ratio=2.4:attack=16:release=180:range=0.16')
        if mix.gain_db:
            filters.append(f'volume={mix.gain_db:.3f}dB')
        if not track.pickup and track.participant in pickups:
            origin=max(start,track.offset)
            intervals='+'.join(f'between(t,{max(0,pickup.offset-origin):.6f},{pickup.end-origin:.6f})'
                               for pickup in audio if pickup.pickup and pickup.participant==track.participant and
                               pickup in inputs and not settings.mix.get(pickup.source_id,TrackMix()).muted)
            filters.append(f"volume='if(gt({intervals},0),0,1)':eval=frame")
        if shift:
            filters.append(f'adelay={shift}S:all=1')
        filters.extend(('apad',f'atrim=duration={length:.6f}','asetpts=PTS-STARTPTS'))
        name=f'audio{index}'
        labels.append(f'[{name}]')
        graph.append(f'[{inputs[track]}:a:0]{",".join(filters)}[{name}]')
    if labels:
        graph.append(f'{"".join(labels)}amix=inputs={len(labels)}:duration=longest:normalize=0,'
                     'alimiter=limit=.95:attack=5:release=90:level=0:latency=1[episodeaudio]')
    else:
        graph.append(f'anullsrc=r=48000:cl=stereo:d={length:.6f}[episodeaudio]')
    return graph


def render_episode(meta,folder,payload,tracks,program,threads,stop,report):
    ffmpeg=ffmpeg_tool('ffmpeg')
    settings=payload.episode
    if any(not track.pickup for track in tracks):
        tracks=tuple(t for t in tracks if not t.pickup or settings.mix.get(t.source_id,TrackMix()).include_pickup)
    formats=('landscape','vertical') if payload.format=='channel_pair' else (payload.format,)
    frames=[dimensions(name,meta) for name in formats]
    speech=(analyze_cameras(ffmpeg,tracks,settings,stop,report)
            if settings.layout=='speaker' and not settings.featured else {})
    audio=selected_audio(tracks,settings)
    picks=[]
    for cut in payload.ranges:
        position=cut.start
        while position<cut.end-.000001:
            end=min(cut.end,position+WINDOW)
            if cut.end-end<.1:
                end=cut.end
            picks.append(cut.model_copy(update={'start':position,'end':end}))
            position=end
    total=sum(interval.end-interval.start for interval in picks)
    parts=[]
    finished=0.
    base=[ffmpeg,'-hide_banner','-loglevel','error','-nostdin','-y','-filter_complex_threads',str(max(1,threads))]
    for index,clip in enumerate(picks):
        length=clip.end-clip.start
        camera=[t for t in tracks if t.kind=='camera' and t.has_video and t.offset<clip.end and t.end>clip.start]
        screen=[t for t in tracks if t.kind=='screen' and t.has_video and t.offset<clip.end and t.end>clip.start]
        if settings.featured:
            camera.sort(key=lambda t:t.source_id!=settings.featured)
        turns=speaker_turns(camera,speech,clip.start,clip.end,HOLD[settings.switch_pace]) if settings.layout=='speaker' else {}
        layouts=[(bounds,placements(camera,screen,program,settings,*bounds,turns)) for bounds in frames]
        used=dict.fromkeys(t for _,layers in layouts for t,_,_ in layers)
        used.update(dict.fromkeys(t for t in audio if t.offset<clip.end and t.end>clip.start and not settings.mix.get(t.source_id,TrackMix()).muted))
        inputs={t:n for n,t in enumerate(used)}
        arguments=[]
        for track in inputs:
            arguments += [*(LOCAL_INPUT if track.has_video else AUDIO_INPUT),'-threads','1',
                          '-ss',f'{max(0,clip.start-track.offset):.6f}','-i',track.path]
        graph,video=episode_video(layouts,inputs,clip.start,clip.end,formats,payload.framing,payload.focus)
        graph.extend(episode_audio(audio,settings,inputs,clip.start,clip.end))
        part=f'part-{index:03}.mkv'
        parts.append(part)

        def progress(elapsed):
            report(9+81*(finished+min(elapsed,length))/total,f'Editing episode passage {index+1} of {len(picks)}.')

        progress(0.)
        # Use a file for the filter graph so long speaker schedules work with Windows command-line limits.
        graph_file=folder/'episode-filters.txt'
        graph_file.write_text(';'.join(graph),encoding='ascii')
        maps=[flag for label in video for flag in ('-map',f'[{label}]')]
        run_process([*base,*arguments,'-filter_complex_script',graph_file,*maps,'-map','[episodeaudio]',
                     '-c:v','libx264','-threads:v',str(max(1,threads//len(frames))),'-pix_fmt','yuv420p',
                     '-preset','veryfast','-crf','20','-c:a','flac','-ar','48000','-ac','2',
                     '-map_metadata','-1','-map_chapters','-1','-stats_period','2','-progress','pipe:1',
                     '-t',f'{length:.6f}',part],cwd=folder,timeout=max(120,length*12),cancel=stop,ffmpeg_elapsed=progress)
        finished+=length
    return join_video_parts(base,folder,parts,picks,True,len(frames)==2,stop,report)
