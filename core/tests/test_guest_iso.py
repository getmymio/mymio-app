import asyncio
from io import BytesIO
from math import sin, pi
from types import SimpleNamespace
import wave

from fastapi import HTTPException
import pytest

from mymio_heart import guest_iso
from mymio_heart.revoice_media import ffmpeg, input_file
from mymio_heart.storage import Store
from mymio_heart.studio_video import get_source, import_source
from mymio_heart.voice_import_source import ffmpeg_tool


class FakeRoom:
    def __init__(self, folder):
        store = Store(folder)
        self.guest = SimpleNamespace(id='abc', connected=True, stage=False, stage_at=None)
        self.state = SimpleNamespace(store=store)
        self.iso = guest_iso.GuestISO(self)
        self.storage = folder

    def active(self, guest_id=None):
        return self.guest if guest_id in (None, self.guest.id) else None

    def snapshot(self):
        return {'iso':self.iso.snapshot()}

    def recording(self, identifier):
        return {}, self.storage / (identifier+'.wav')


def test_capture_permissions_and_timing(tmp_path, monkeypatch):
    async def flow():
        service = FakeRoom(tmp_path)
        iso = service.iso
        service.state.store.data['studio_show_highlights']={'active':'show-example'}
        monkeypatch.setattr(iso,'free_space',lambda:10*guest_iso.MIN_STORAGE)
        payload = guest_iso.Begin(take='a'*32, mode='video', age_ms=250, roundtrip_ms=60)
        with pytest.raises(HTTPException,match='bring you on screen'):
            await iso.capture_start(service.guest,payload)
        assert iso.arm(True)['iso']['armed']
        with pytest.raises(HTTPException,match='bring you on screen'):
            await iso.capture_start(service.guest,payload)
        service.guest.stage=True
        async def clock():
            return 'session-key',19.4
        monkeypatch.setattr(iso,'obs_position',clock)
        await iso.capture_start(service.guest,payload)
        source={'id':'f'*32,'duration':150}
        guest_iso.bind_program_recording(service.state.store,'session-key',source)
        row = iso.recording_metadata(service.guest,payload.take)
        assert row['offset_seconds']==pytest.approx(19.12,abs=.01)
        assert row['show_id']=='show-example'
        assert row['program_source_id']==source['id']
        assert iso.snapshot()['guests'][service.guest.id]['state']=='recording'
        with pytest.raises(HTTPException,match='not registered'):
            iso.check_upload(SimpleNamespace(id='someone-else'),payload.take)
        iso.arm(False)
        assert iso.recording_metadata(service.guest,payload.take)==row
        service.state.store.data[guest_iso.TRACK_KEY]=[{**row,'size':110}]
        iso.received(service.guest,payload.take)
        assert iso.already_received(service.guest,payload.take,110)
        with pytest.raises(HTTPException,match='different size'):
            iso.already_received(service.guest,payload.take,109)
    asyncio.run(flow())


def test_guest_uploaded_first_is_matched_to_the_final_program(tmp_path):
    store=Store(tmp_path)
    store.data[guest_iso.TRACK_KEY]=[
        {'id':'good','obs_recording_key':'local-key','offset_seconds':14},
        {'id':'past','obs_recording_key':'local-key','offset_seconds':45},
        {'id':'different','obs_recording_key':'other-key','offset_seconds':5},
    ]
    guest_iso.bind_program_recording(store,'local-key',{'id':'source-one','duration':30})
    saved=store.data[guest_iso.TRACK_KEY]
    assert saved[0]['program_source_id']=='source-one'
    assert not saved[1].get('program_source_id')
    assert not saved[2].get('program_source_id')
    assert guest_iso.program_for_key(store,'local-key',10)=='source-one'
    assert guest_iso.program_for_key(store,'local-key',55) is None


def test_aligned_show_keeps_program_video_and_delays_guest_audio(tmp_path):
    if not ffmpeg_tool('ffmpeg',required=False):
        pytest.skip('FFmpeg unavailable')
    service=FakeRoom(tmp_path)
    program_file=tmp_path/'program.mkv'
    ffmpeg(['-f','lavfi','-i','color=black:size=96x64:rate=25:duration=1.2',
            '-f','lavfi','-i','sine=frequency=200:sample_rate=48000:duration=1.2',
            '-c:v','libx264','-c:a','aac','-metadata:s:a:0','title=Program',program_file])
    with program_file.open('rb') as stream:
        program=import_source(service.state.store,stream,'program.mkv')
    clear=BytesIO()
    with wave.open(clear,'wb') as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
        wav.writeframes(b''.join(int(10000*sin(2*pi*650*sample/16000)).to_bytes(2,'little',signed=True)
                                 for sample in range(3200)))
    (tmp_path/'guest.wav').write_bytes(clear.getvalue())
    result=guest_iso.build_aligned_source(service,program['id'],
                                         [{'id':'guest','name':'Klara','offset_seconds':.4}])
    source, _=get_source(service.state.store,result['id'])
    guest_file=tmp_path/'check.wav'
    ffmpeg([*input_file(source/'source.media'),'-map','0:a:1','-ar','16000','-ac','1',guest_file])
    with wave.open(str(guest_file),'rb') as guest:
        quiet=guest.readframes(4800)
        guest.setpos(6900)
        spoken=guest.readframes(1000)
    peak=lambda audio:max(abs(int.from_bytes(audio[i:i+2],'little',signed=True)) for i in range(0,len(audio),2))
    assert peak(quiet)<100
    assert peak(spoken)>1000
    assert result['audio_tracks'][0]['title']=='Program'
    assert 'Klara' in result['audio_tracks'][1]['title']
    assert program_file.exists() and (tmp_path/'guest.wav').exists()
