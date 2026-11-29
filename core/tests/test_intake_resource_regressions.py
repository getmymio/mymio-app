import hashlib

import pytest

from mymio_heart.voice_import_cache import trim_analysis_cache
from mymio_heart.voice_import_analysis import mono_audio, quality, resample, waveform
from mymio_heart.voice_import_pcm import prepare_analysis_signal
from mymio_heart.training_checks import selected_training_samples, dataset_readiness
from mymio_heart.storage import Store


@pytest.mark.parametrize('rate,phase', [(16000,1),(44100,-1),(48000,.5),(11025,.3),(192000,-1)])
def test_blocked_resampling_preserves_samples_boundaries_stats_and_peaks(tmp_path,rate,phase):
    np=pytest.importorskip('numpy')
    sf=pytest.importorskip('soundfile')
    frames = max(131399,rate)
    x=np.random.default_rng(16).normal(0,.08,frames).astype('float32')
    x[65531:65538]=.9995
    src=tmp_path/'test.wav'
    sf.write(src,np.column_stack((x, x*phase)),rate,subtype='FLOAT')
    original, _=sf.read(src,dtype='float32',always_2d=True)
    mono,expected_channel=mono_audio(original)
    output,sr,channels,seconds,channel,stats,peaks=prepare_analysis_signal(src)
    assert (sr,channels,seconds)==(rate,2,frames/rate)
    assert channel['method']==expected_channel['method'] and channel['channel']==expected_channel['channel']
    assert stats['warnings']==quality(original)['warnings']
    for key in ('rms_dbfs','peak','dc_offset','clipped_fraction'):
        assert stats[key]==pytest.approx(quality(original)[key],abs=1e-5)
    np.testing.assert_allclose(output,resample(mono,rate,16000),atol=1e-6,rtol=1e-6)
    assert peaks==waveform(mono)
    with pytest.raises(InterruptedError):
        prepare_analysis_signal(src,lambda:True)


def test_stereo_change_of_polarity_preserves_the_second_spoken_passage(tmp_path):
    np = pytest.importorskip('numpy')
    sf = pytest.importorskip('soundfile')
    rate = 48000
    x = np.random.default_rng(61).normal(0,.08,rate*3).astype('float32')
    source = np.column_stack((np.r_[x,x], np.r_[x,-x]))
    path = tmp_path/'mixed-phase.wav'
    sf.write(path,source,rate,subtype='FLOAT')
    mono, _, _, _, choice, _, _ = prepare_analysis_signal(path)
    assert abs(choice['correlation']) < .05 and choice['local_phase_loss']
    assert choice['method'] == 'single-channel'
    expected, in_memory = mono_audio(source, rate)
    assert in_memory['channel'] == choice['channel']
    np.testing.assert_allclose(mono,resample(expected,rate,16000),atol=1e-6)
    assert np.std(mono[3*16000:]) > .03


def test_cache_retention_separates_owned_active_and_orphan_results(tmp_path):
    def cached(name):
        digest=hashlib.sha256(name.encode()).hexdigest()
        folder=tmp_path/'cache'/digest
        folder.mkdir(parents=True)
        (folder/'sample.json').write_bytes(b'spoken words')
        return digest,folder
    shared,first=cached('shared')
    orphan,second=cached('orphan')
    running,third=cached('running')
    stopping,fourth=cached('cancelling')
    records=[{'sha256':shared,'status':'complete'},{'sha256':running,'status':'running'},
             {'sha256':stopping,'status':'cancelling'}]
    trim_analysis_cache(tmp_path,records,removed={'sha256':shared})
    assert first.exists()
    assert trim_analysis_cache(tmp_path,records,clear_unused=True,budget=0)==1
    assert first.exists() and third.exists() and not second.exists()
    trim_analysis_cache(tmp_path,records,budget=0)
    assert fourth.exists()
    assert not first.exists() and third.exists()
    trim_analysis_cache(tmp_path,[],removed={'source_sha256':running})
    assert not third.exists()


def test_workspace_removal_purges_only_the_last_copy_of_recognition(tmp_path):
    from mymio_heart.voice_import import VoiceImportManager

    manager = VoiceImportManager(Store(tmp_path))
    digest = 'a' * 64
    folder = manager.root / 'cache' / digest
    folder.mkdir(parents=True)
    receipt = folder / 'transcript-abcd.json'
    receipt.write_text('{"text":"previously recognized words"}', encoding='utf-8')
    for identifier in ('first', 'second'):
        manager.save({'id':identifier, 'status':'complete','sha256':digest,'source_id':'source'})
    manager.remove('first')
    assert receipt.is_file()
    manager.remove('second')
    assert not folder.exists()


def test_original_float_quality_keeps_source_clipping_warnings(tmp_path):
    sf=pytest.importorskip('soundfile')
    np=pytest.importorskip('numpy')
    from mymio_heart.training_data import original_quality
    file=tmp_path/'source.wav'
    sf.write(file,np.full((16000,2),1.03,dtype='float32'),16000,subtype='FLOAT')
    stats=original_quality(file)
    assert stats['clipped_fraction']==1 and stats['warnings'] and stats['peak_dbfs']>0


def test_lora_uses_take_labels_and_surfaces_unresolved_conflicts(tmp_path):
    sf=pytest.importorskip('soundfile')
    np=pytest.importorskip('numpy')
    store=Store(tmp_path)
    path=tmp_path/'voice.wav'
    sf.write(path,np.sin(np.arange(16000)*.05)*.2,16000)
    codes=['en','pl','sv','de','fr','it','es']
    store.data['references']=[{'id':c,'name':c,'path':str(path),'transcript':'Sentence '+c} for c in codes]
    store.data['profiles']=[{'reference_id':'en','generation':{'language_id':'en'},
        'samples':[{'reference_id':c,'language_id':c} for c in codes]}]
    takes=selected_training_samples(store,codes,[],language_id='en')
    assert [(t['language_id'],t['language_source']) for t in takes]==[(c,'voice take') for c in codes]
    store.data['profiles'].append({'reference_id':'pl','samples':[{'reference_id':'pl','language_id':'fr'}]})
    takes=selected_training_samples(store,codes,[],language_id='en')
    assert takes[1]['language_conflict']==['fr','pl']
    assert not dataset_readiness(takes[:1]+takes[2:],held=takes[1:2])['ready']
    store.data['references'][1]['language_id']='pl'
    assert selected_training_samples(store,['pl'],[])[0]['language_source']=='recording'
