"""Native LoRA job contracts without a GPU or real model training."""
import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile
from types import SimpleNamespace
import pytest

np = pytest.importorskip("numpy")
torch = pytest.importorskip("torch")
from mymio_heart.train_worker import (TrainingBudget, TrainingBudgetExceeded, adapter_result,
    encode_dataset, export_adapter, run, validate_training_samples)


def test_cpu_cannot_start_training_or_load_data(monkeypatch):
    monkeypatch.setitem(sys.modules, 'torch', SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False)))
    with pytest.raises(RuntimeError, match='CUDA GPU'):
        run('nonexistent-config-should-never-be-opened.json')


def test_budget_stops_wall_time_and_measured_over_budget_eta():
    moments = iter([100, 200])
    budget = TrainingBudget(100, clock=lambda: next(moments))
    with pytest.raises(TrainingBudgetExceeded):
        budget.check()
    moments = iter([0, 1])
    budget = TrainingBudget(600, clock=lambda: next(moments))
    tracker = SimpleNamespace(intervals=[40,40], total_updates=100, completed_updates=3)
    with pytest.raises(TrainingBudgetExceeded):
        budget.check(tracker)


@pytest.mark.parametrize('value', [0, -1, 7201, True, float('nan')])
def test_invalid_training_budget_is_rejected(value):
    with pytest.raises(ValueError):
        TrainingBudget(value)


def test_repeated_neutral_emotion_takes_are_cloning_references_not_training_variety():
    with pytest.raises(ValueError, match='different transcripts'):
        validate_training_samples([{'transcript':'Hello, world!'}, {'transcript':'Hello world.'}, {'transcript':'HELLO WORLD?'}])
    validate_training_samples([{'transcript':t} for t in ['First recording.', 'Another exact sentence.', 'Third training prompt.']])


def test_adapter_exports_are_small_and_base_is_never_copied_or_modified(tmp_path):
    base = tmp_path / 'base.safetensors'
    base.write_bytes(b'unchanged frozen base')
    class Model:
        def save_pretrained(self, directory, **kwargs):
            assert kwargs['safe_serialization'] is True
            Path(directory,'adapter_config.json').write_text('{"peft_type":"LORA"}',encoding='utf-8')
            Path(directory,'adapter_model.safetensors').write_bytes(b'small adapter')
    class Tokenizer:
        def save_pretrained(self, directory):
            Path(directory,'tokenizer.json').write_text('{}',encoding='utf-8')
    folder = tmp_path / 'output'
    folder.mkdir()
    config = SimpleNamespace(init_from_checkpoint=str(base.parent))
    first = export_adapter(Model(),Tokenizer(),folder,step=1,config=config)
    assert first.is_dir()
    second = export_adapter(Model(),Tokenizer(),folder,step=2,config=config)
    assert not first.exists() and second.is_dir()
    assert export_adapter(Model(),Tokenizer(),folder,step=2,config=config) == second
    assert base.read_bytes() == b'unchanged frozen base'
    assert not list(folder.rglob('model.safetensors'))
    result = adapter_result(second,base.parent,{'revision':'a'*40},completed=2,total=3,scheduled=3,language_ids=['pl'])
    assert result['model'] == 'OmniVoice' and result['base_path'] == str(base.parent)
    assert result['language_ids'] == ['pl'] and result['language_id'] == 'pl'
    assert result['skipped_optimizer_updates'] == 1
    for record in result['adapter_files']:
        actual = (second / record['filename']).read_bytes()
        assert record['sha256'] == hashlib.sha256(actual).hexdigest() and record['size_bytes'] == len(actual)


@pytest.mark.parametrize('sample_language,chosen_language,expected_language', [(None, 'pl', 'pl'), ('fr', 'pl', 'fr')])
def test_encoding_uses_bundled_local_codec_and_writes_native_safe_tokens(tmp_path, monkeypatch, sample_language, chosen_language, expected_language):
    import soundfile as sf
    source = tmp_path / 'source.wav'
    sf.write(source,np.sin(np.linspace(0,50,24000)).astype(np.float32)*.1,24000,subtype='PCM_16')
    original = source.read_bytes()
    called = []
    class Features:
        def __call__(self, **kwargs):
            assert kwargs['sampling_rate'] == 24000
            assert np.max(np.abs(kwargs['raw_audio'])) == pytest.approx(.9,abs=1e-5)
            class Inputs(dict):
                def to(self, device):
                    return self
            return Inputs(input_values=torch.ones((1,1,24000)))
    class Codec:
        device = torch.device('cpu')
        config = SimpleNamespace(num_quantizers=8)
        def eval(self):
            return self
        def encode(self, audio):
            return SimpleNamespace(audio_codes=torch.ones((1,8,20),dtype=torch.long))
    def factory(kind, value):
        def load(path, **kwargs):
            called.append((kind,path,kwargs))
            assert path == str(tmp_path / 'base' / 'audio_tokenizer')
            assert kwargs['local_files_only'] is True
            return value
        return SimpleNamespace(from_pretrained=load)
    monkeypatch.setitem(sys.modules,'transformers',SimpleNamespace(AutoFeatureExtractor=factory('extractor',Features()),HiggsAudioV2TokenizerModel=factory('codec',Codec())))
    manifest = encode_dataset([{'id':'original','path':str(source),'transcript':'Dokładny polski tekst.','duration':1, 'language_id': sample_language}],tmp_path/'base',tmp_path/'voice set',chosen_language,TrainingBudget(60),emit=lambda *a,**kw:None)
    assert manifest['num_items'] == 1 and manifest['labels'][0]['text'] == 'Dokładny polski tekst.'
    assert '%20' in manifest['tar_uri'] and manifest['labels'][0]['language_id'] == expected_language
    with tarfile.open(tmp_path/'voice set'/'audio-tokens.tar') as archive:
        array = np.load(io.BytesIO(archive.extractfile('clip-0001.npy').read()),allow_pickle=False)
    assert array.shape == (8,20) and array.dtype == np.int16
    assert source.read_bytes() == original
    assert not list((tmp_path/'voice set').glob('*.part'))
