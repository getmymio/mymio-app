"""The installed Higgs codec uses acoustic_decoder, not a decoder attribute."""
import ast
from copy import deepcopy
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import threading

import pytest

torch = pytest.importorskip('torch')
np = pytest.importorskip('numpy')

from mymio_heart import omnivoice_runtime as runtime
from mymio_heart.observability import operation
from test_model_progress import NativePassModel, attach
from test_omnivoice_runtime import native


def native_decode_method():
    installed = importlib.util.find_spec('transformers')
    if installed is None:
        pytest.skip('The optional native speech runtime is unavailable.')
    source = Path(installed.origin).parent / 'models' / 'higgs_audio_v2_tokenizer' / 'modeling_higgs_audio_v2_tokenizer.py'
    tree = ast.parse(source.read_text(encoding='utf-8'))
    owner = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == 'HiggsAudioV2TokenizerModel')
    method = deepcopy(next(node for node in owner.body if isinstance(node, ast.FunctionDef) and node.name == 'decode'))
    method.decorator_list = []  # The installed decorator adds documentation only.
    class Output:
        def __init__(self, audio_values):
            self.audio_values = audio_values
    namespace = {'torch': torch, 'HiggsAudioV2TokenizerDecoderOutput': Output}
    exec(compile(ast.Module(body=[method], type_ignores=[]), str(source), 'exec'), namespace)
    return namespace['decode']


class AcousticDecoder(torch.nn.Module):
    def __init__(self):
        super().__init__()
        self.calls, self.probe, self.failure = 0, None, None

    def forward(self, value):
        self.calls += 1
        if self.probe:
            self.probe()
        if self.failure:
            raise self.failure
        return value


def codec_model():
    class Codec(torch.nn.Module):
        decode = native_decode_method()
        def __init__(self):
            super().__init__()
            self.config = SimpleNamespace(return_dict=True)
            self.before_decoder = None
            self.quantizer = SimpleNamespace(decode=self.quantized)
            self.fc2 = torch.nn.Identity()
            self.acoustic_decoder = AcousticDecoder()

        def quantized(self, codes):
            if self.before_decoder:
                self.before_decoder()
            return codes.sum(dim=0).unsqueeze(1)

    class Model(NativePassModel):
        def __init__(self):
            super().__init__()
            self.audio_tokenizer = Codec()

        def generate(self, **kwargs):
            inputs = torch.ones((2, 8, 5), dtype=torch.int64)
            for _ in range(kwargs['num_step']):
                self(input_ids=inputs)
            codes = torch.rand((1, 2, 16)) - .5
            audio = self.audio_tokenizer.decode(codes).audio_values
            return [audio.squeeze(0).squeeze(0).numpy()]

    return Model()


def test_installed_decode_reports_indeterminate_phase_and_preserves_exact_audio(native, monkeypatch):
    native.model = codec_model()
    codec = native.model.audio_tokenizer
    assert not hasattr(codec, 'decoder')
    original_method = codec.decode.__func__
    expected, _ = runtime.generate_audio(native.model, native.reference, 'Polskie nagranie.', 1, native.store,
        {'num_step': 2, 'seed': 41})
    observer, snapshots = attach(native.store, monkeypatch)
    def during_decoder():
        current = observer.operations()[0]
        assert current['stage'] == 'Decoding speech audio' and current['status'] == 'running'
        assert current['progress'] is None and current['eta_seconds'] is None
    codec.acoustic_decoder.probe = during_decoder
    with operation(native.store, 'speech', 'Codec path test'):
        actual, _ = runtime.generate_audio(native.model, native.reference, 'Polskie nagranie.', 1, native.store,
            {'num_step': 2, 'seed': 41})
    assert np.array_equal(actual, expected)
    assert any(row['stage'] == 'Decoding speech audio' for row in snapshots)
    assert any(row['stage'] == 'Finishing decoded audio' for row in snapshots)
    assert codec.decode.__func__ is original_method and 'decode' not in codec.__dict__
    assert not codec.acoustic_decoder._forward_pre_hooks and not codec.acoustic_decoder._forward_hooks


@pytest.mark.parametrize('cancel', [False, True])
def test_installed_decode_failure_or_cancel_removes_all_hooks_without_method_overrides(native, monkeypatch, cancel):
    native.model = codec_model()
    codec, cancelled = native.model.audio_tokenizer, threading.Event()
    original_method = codec.decode.__func__
    observer, _ = attach(native.store, monkeypatch)
    if cancel:
        codec.before_decoder = cancelled.set
        expected_error = runtime.GenerationCancelled
    else:
        codec.acoustic_decoder.failure = ValueError('Original native codec failure')
        expected_error = ValueError
    with pytest.raises(expected_error):
        with operation(native.store, 'speech', 'Codec path test'):
            runtime.generate_audio(native.model, native.reference, 'Polskie nagranie.', 1, native.store,
                {'num_step': 2}, cancelled=cancelled)
    assert observer.operations()[0]['status'] == ('cancelled' if cancel else 'failed')
    assert codec.acoustic_decoder.calls == (0 if cancel else 1)
    assert codec.decode.__func__ is original_method and 'decode' not in codec.__dict__
    assert not codec.acoustic_decoder._forward_pre_hooks and not codec.acoustic_decoder._forward_hooks
    assert not native.model._forward_pre_hooks
    assert not native.model.llm._forward_pre_hooks and not native.model.llm._forward_hooks
