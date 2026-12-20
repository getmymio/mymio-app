import os
import re

import pytest

from mymio_heart.studio_episode_media import EpisodeEdit, EpisodeInput, TrackMix, render_episode, resolve_tracks, speaker_turns, speech_windows
from mymio_heart.studio_video import VideoEdit
from mymio_heart.studio_video_media import inspect_source
from mymio_heart.voice_import_source import ffmpeg_tool, run_process


def test_speaker_plan_holds_during_overlap_and_brief_turns(tmp_path):
    path=tmp_path/'recording.mp4'
    left=EpisodeInput('a','ada','camera',path,0.,8.,True,True)
    right=EpisodeInput('b','ben','camera',path,.5,8.,True,True)
    assert speech_windows('silence_start: 1.0\nsilence_end: 1.8\nsilence_start: 4.0',5)==[(0.,1.),(1.8,4.)]
    plan=speaker_turns([left,right],{'ada':[(.2,2.2),(3.,5.5)],'ben':[(1.2,2.9),(5.8,7.8)]},0.,8.,1.)
    assert plan=={'a':[(.2,1.2),(3.,5.5)],'b':[(5.8,7.8)]}


def test_episode_manifest_rejects_unowned_paths_and_unknown_adjustments(tmp_path):
    root=tmp_path/'sources'
    folder=root/('a'*32)
    folder.mkdir(parents=True)
    (folder/'source.media').write_bytes(b'test')
    meta={'duration':2,'id':'b'*32,'episode_tracks':[{'source_id':'a'*32,'kind':'audio','offset_seconds':.25}]}
    track_meta={'duration':2,'has_audio':True}
    def lookup(_):
        return folder,track_meta
    tracks,_=resolve_tracks(meta,EpisodeEdit(),lookup,root,folder/'source.media')
    assert tracks[0].offset==.25 and tracks[0].duration==1.75 and not tracks[0].has_video
    with pytest.raises(ValueError,match='tracks changed'):
        resolve_tracks(meta,EpisodeEdit(mix={'d'*32:TrackMix()}),lookup,root,folder/'source.media')
    with pytest.raises(ValueError,match='no longer available'):
        resolve_tracks(meta,EpisodeEdit(),lookup,tmp_path/'another',folder/'source.media')


def test_episode_export_preserves_order_late_angles_and_clean_audio(tmp_path):
    ffmpeg=ffmpeg_tool('ffmpeg',required=False)
    if not ffmpeg:
        pytest.skip('FFmpeg is required for the independent media check.')
    def fixture(color,tone,duration):
        target=tmp_path/f'{color}.mp4'
        run_process([ffmpeg,'-hide_banner','-loglevel','error','-y','-f','lavfi','-i',f'color={color}:s=160x90:r=30:d={duration}',
                     '-f','lavfi','-i',f'sine=frequency={tone}:sample_rate=48000:duration={duration}',
                     '-c:v','libx264','-c:a','aac','-shortest',target])
        return target
    red=fixture('red',440,2.8)
    blue=fixture('blue',630,1.8)
    master=EpisodeInput('c'*32,'master','camera',red,0.,2.8,True,True)
    tracks=(EpisodeInput('a'*32,'ada','camera',red,0.,2.8,True,True),
            EpisodeInput('b'*32,'ben','camera',blue,.8,1.8,True,True))
    edition=VideoEdit(ranges=[{'start':0,'end':.55},{'start':.7,'end':2.8}],
                      episode={'layout':'grid','smart_mute':True,'mix':{'a'*32:{'cleanup':'room'},'b'*32:{'muted':True}}})
    statuses=[]
    assert render_episode({'width':160,'height':90},tmp_path,edition,tracks,master,2,None,
                          lambda value,message:statuses.append(value))==pytest.approx(2.65)
    final=tmp_path/'edit.mp4'
    measured=inspect_source(final)
    assert measured['has_audio'] and measured['duration']==pytest.approx(2.65,abs=.12)
    def color_at(second):
        output=run_process([ffmpeg,'-v','error','-ss',str(second),'-i',final,'-frames:v','1',
                            '-vf','crop=2:2:120:44,signalstats,metadata=print:file=-','-f','null','-'])
        return int(re.search(r'lavfi.signalstats.UAVG=(\d+)',output)[1])
    assert color_at(1.4)>color_at(.2)+30
    assert 92 in statuses and os.path.getsize(final)>1000
