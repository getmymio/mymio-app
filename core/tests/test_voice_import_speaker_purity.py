"""Known local-turn and independent-embedding disagreements cannot look pure."""
from types import SimpleNamespace

import numpy as np
import pytest

from mymio_heart.voice_import_speaker_purity import evidence_from_logits, verify_reference_speaker

RATE = 16000
META = {'sample_rate': '16000', 'window_size': '160000', 'receptive_field_shift': '160',
        'receptive_field_size': '160', 'num_classes': '7', 'num_speakers': '3', 'powerset_max_classes': '2'}


def logits(seconds=6, label=1):
    scores = np.full((1000, 7), -8.)
    scores[:, 0] = 8
    scores[:round(seconds * 100)] = -8
    scores[:round(seconds * 100), label] = 8
    return scores


class Session:
    def __init__(self, scores, metadata=None):
        self.scores = scores
        self.metadata = metadata or META
        self.inputs = []

    def get_modelmeta(self):
        return SimpleNamespace(custom_metadata_map=self.metadata)

    def get_inputs(self):
        return [SimpleNamespace(name='audio')]

    def get_outputs(self):
        return [SimpleNamespace(name='classes')]

    def run(self, outputs, inputs):
        self.inputs.append(inputs['audio'])
        return [self.scores[None]]


class Extractor:
    def __init__(self, transform=None, ready=True):
        self.transform = transform or (lambda signal: np.array([1., 0., 0.]))
        self.ready = ready
        self.calls = []

    def create_stream(self):
        class Stream:
            def accept_waveform(self, *, sample_rate, waveform):
                assert sample_rate == RATE
                self.signal = waveform

            def input_finished(self):
                pass
        return Stream()

    def is_ready(self, stream):
        return self.ready

    def compute(self, stream):
        self.calls.append(len(stream.signal))
        return self.transform(stream.signal)


def verify(audio=None, scores=None, extractor=True, **kwargs):
    if audio is None:
        audio = np.ones(RATE * 6, np.float32)
    session = Session(logits(len(audio) / RATE) if scores is None else scores)
    result = verify_reference_speaker(audio, session,
        embedding_extractor=Extractor() if extractor is True else extractor, **kwargs)
    return result, session


def test_silero_hysteresis_retains_quiet_syllables_and_preserves_a_real_pause():
    from mymio_heart.voice_import_analysis import silero_intervals
    scores = [.1] * 10 + [.8] * 8 + [.42] * 10 + [.82] * 8 + [.06] * 22 + [.7] * 8
    ends = silero_intervals(scores, len(scores) * .032)
    assert len(ends) == 2
    assert ends[0] == pytest.approx([.26, 1.212])
    assert ends[1] == pytest.approx([1.796, 2.112])


@pytest.mark.parametrize('different_embeddings', [True, False])
def test_global_diarization_embeds_whole_local_turns_inside_continuous_vad(tmp_path, different_embeddings):
    from mymio_heart.voice_import_analysis import AcousticModels
    source = np.repeat(np.array([.1, .5], np.float32), RATE * 3)
    scores = logits()
    scores[300:600] = -8
    scores[300:600, 2] = 8
    # An incompatible identity still needs separation in the independent
    # embedding stage. A different local index alone must not split a person.
    def embedding(audio):
        return np.array([0., 1., 0.]) if different_embeddings and audio.mean() > .3 else np.array([1., 0., 0.])
    model = AcousticModels(tmp_path, {})
    extractor = Extractor(embedding)
    model.speaker_tools = lambda: (Session(scores), extractor)
    model._speech_intervals = [(0., 6.)]
    result = model.speakers(source)
    assert extractor.calls == [RATE * 3, RATE * 3]
    expected = [('persona-1', 0, 3), ('persona-2', 3, 6)] if different_embeddings else [('persona-1', 0, 6)]
    assert [(turn['speaker_id'], turn['start'], turn['end']) for turn in result['turns']] == expected


def test_global_diarization_ignores_local_label_permutation_between_windows(tmp_path):
    from mymio_heart.voice_import_analysis import AcousticModels
    session = Session(logits(10.))
    calls = iter([logits(10), logits(10, label=2), logits(10, label=3)])
    session.run = lambda *_: [next(calls)[None]]
    model = AcousticModels(tmp_path, {})
    model.speaker_tools = lambda: (session, Extractor())
    model._speech_intervals = [(0., 20.)]
    result = model.speakers(np.ones(RATE * 20))
    assert not result['local_turn_boundaries']
    assert [(turn['speaker_id'], turn['start'], turn['end']) for turn in result['turns']] == [('persona-1', 0., 20.)]


def test_overlap_cannot_make_a_provisional_group_look_well_supported():
    from mymio_heart.voice_import_quality import speaker_support
    speakers = {'turns': [{'speaker_id': 'a', 'start': 0., 'end': 6.4}, {'speaker_id': 'b', 'start': 6.4, 'end': 7.}]}
    result = speaker_support(speakers, [(0, 7)], exclusive_speech=[(0., .7), (1.7, 7.)])
    assert result['a']['support_seconds'] == 5.4
    assert result['a']['source_speech_ratio'] == .7714
    assert not result['a']['adequate_support']


def test_segmentation_alone_never_marks_a_reference_single_speaker():
    result, _ = verify(extractor=None)
    assert result['status'] == 'uncertain'
    assert not result['embedding']['available']
    assert any('Independent' in reason for reason in result['reasons'])


def test_consistent_independent_regions_and_local_label_pass_without_mutation():
    audio = np.ones(RATE * 6, dtype='>f4')[::-1]
    original = audio.copy()
    result, session = verify(audio)
    assert result['status'] == 'single_speaker'
    assert result['embedding']['scales']['window-2s']['independent_pairs'] >= 3
    assert result['segmentation']['measured_frame_coverage'] == 1
    assert np.array_equal(audio, original)
    assert session.inputs[0].shape == (1, 1, RATE * 10)
    assert np.all(session.inputs[0][0, 0, len(audio):] == 0)
    assert len(result['source_sha256']) == 64 and not result['identity_verified']
    assert all(0 <= row['start'] < row['end'] <= 6 for row in result['turns'])


def test_two_local_labels_but_consistent_embeddings_need_review_not_a_definite_count():
    scores = logits()
    scores[300:600] = -8
    scores[300:600, 2] = 8
    result, _ = verify(scores=scores)
    assert result['status'] == 'uncertain'
    assert result['segmentation']['local_speaker_count'] == 2
    assert result['transition_points'] == [3.0]
    assert any('do not agree' in reason for reason in result['reasons'])


def test_local_overlap_requires_independent_agreement_and_does_not_invent_a_fourth_person():
    scores = logits()
    scores[200:240] = -8
    scores[200:240, 4] = 8
    result, _ = verify(scores=scores)
    assert result['status'] == 'uncertain'
    assert result['segmentation']['overlap_seconds'] == pytest.approx(.4)
    assert all(row['local_speaker'] != 'local-4' for row in result['turns'])


def test_local_multiple_labels_without_embeddings_never_assert_multiple_people():
    scores = logits()
    scores[300:600] = -8
    scores[300:600, 2] = 8
    result, _ = verify(scores=scores, extractor=None)
    assert result['status'] == 'uncertain'
    assert result['segmentation']['multiple_speaker_evidence']


def test_local_and_independent_temporal_disagreement_together_reject():
    audio = np.concatenate([np.ones(RATE * 3), np.ones(RATE * 3) * 2]).astype('float32')
    scores = logits()
    scores[300:600] = -8
    scores[300:600, 2] = 8
    def embedding(signal):
        fraction = float(np.mean(signal)) - 1
        return np.array([1 - fraction, fraction, 0])
    result, _ = verify(audio, scores, extractor=Extractor(embedding))
    assert result['status'] == 'multiple_speakers'


def test_short_possible_second_voice_needs_review_instead_of_silently_passing():
    scores = logits()
    scores[200:212] = -8
    scores[200:212, 2] = 8
    result, _ = verify(scores=scores)
    assert result['status'] == 'uncertain'
    assert any('short possible second voice' in reason for reason in result['reasons'])


def test_padding_speaker_labels_do_not_count_as_a_second_voice():
    scores = logits(4)
    scores[400:, :] = -8
    scores[400:, 2] = 8
    result, _ = verify(np.ones(RATE * 4), scores)
    assert result['status'] == 'single_speaker'
    assert result['segmentation']['local_speaker_count'] == 1
    assert all(row['end'] <= 4 for row in result['turns'])


def test_ambiguous_speech_probabilities_never_pass_even_with_identical_embeddings():
    scores = np.zeros((1000, 7))
    result, _ = verify(scores=scores)
    assert result['status'] == 'uncertain'


def test_no_speech_or_insufficient_frames_cannot_pass_from_embedding_agreement():
    for scores in (logits(0), logits()[:100]):
        result, _ = verify(scores=scores)
        assert result['status'] == 'uncertain'


def test_same_segmentation_label_but_three_disagreeing_speech_islands_are_blocked():
    # This recreates the failure: every local class is S1, but the clip has
    # three independent utterances. Their embeddings carry different voices.
    audio = np.concatenate([np.ones(RATE), np.zeros(RATE // 4),
                            np.ones(RATE) * 2, np.zeros(RATE // 4), np.ones(RATE) * 3]).astype('float32')
    def embedding(signal):
        value = float(np.median(signal))
        return np.eye(3)[min(2, max(0, int(round(value)) - 1))]
    result, _ = verify(audio, extractor=Extractor(embedding),
        speech_intervals=[(0, 1), (1.25, 2.25), (2.5, 3.5)])
    assert result['segmentation']['local_speaker_count'] == 1
    assert result['status'] == 'multiple_speakers'
    assert result['embedding']['scales']['speech-island']['low_pair_count'] == 3
    assert result['transition_points']


def test_continuous_blended_segmentation_still_checks_independent_short_windows():
    audio = np.concatenate([np.ones(RATE * 3), np.ones(RATE * 3) * 2]).astype('float32')
    def embedding(signal):
        fraction = float(np.mean(signal)) - 1
        return np.array([1 - fraction, fraction, 0])
    result, _ = verify(audio, extractor=Extractor(embedding))
    assert result['status'] in ('multiple_speakers', 'uncertain')
    assert result['status'] != 'single_speaker'


def test_one_extreme_pair_does_not_alone_claim_multiple_people():
    from mymio_heart.voice_import_speaker_purity import _embedding_checks
    # Mimics a single expressive voice with one brief low-cosine region.
    calls = [0]
    def embedding(signal):
        calls[0] += 1
        return np.array([0., 1., 0.]) if calls[0] == 3 else np.array([1., 0., 0.])
    result = _embedding_checks(np.ones(RATE * 8), Extractor(embedding), [(0, 8)], lambda: None)
    assert not result['multiple_speakers']


@pytest.mark.parametrize('extractor', [Extractor(ready=False), Extractor(lambda _: np.zeros(3)),
                                     Extractor(lambda _: np.array([np.nan, 0, 0]))])
def test_missing_or_invalid_embeddings_leave_the_clip_uncertain(extractor):
    result, _ = verify(extractor=extractor)
    assert result['status'] == 'uncertain'


def test_short_reference_with_only_one_embedding_cannot_self_verify():
    result, _ = verify(np.ones(RATE))
    assert result['status'] == 'uncertain'


def test_brief_unchecked_reply_cannot_hide_inside_consistent_long_windows():
    result, _ = verify(speech_intervals=[(0, 2.5), (3, 3.3), (3.6, 6)])
    assert result['status'] == 'uncertain'
    assert result['embedding']['unchecked_short_speech_seconds'] == .3


def test_longer_than_one_local_window_does_not_compare_unrelated_local_labels():
    session = Session(logits())
    result = verify_reference_speaker(np.ones(RATE * 12), session, embedding_extractor=Extractor())
    assert result['status'] == 'uncertain'
    assert session.inputs == []


def test_cancellation_before_inference_or_between_region_checks_propagates():
    class Cancelled(RuntimeError):
        pass
    session = Session(logits())
    def stop():
        raise Cancelled('Stopped')
    with pytest.raises(Cancelled):
        verify_reference_speaker(np.ones(RATE * 6), session, check=stop)
    assert not session.inputs
    calls = [0]
    def delayed():
        calls[0] += 1
        if calls[0] == 4:
            raise Cancelled('Stopped')
    with pytest.raises(Cancelled):
        verify_reference_speaker(np.ones(RATE * 6), session, embedding_extractor=Extractor(), check=delayed)


@pytest.mark.parametrize('source', [np.ones((2, 16000)), np.array([np.inf]), np.array([np.nan]),
                                   np.array([], dtype=float), np.ones(RATE * 31), np.array(['x'])])
def test_invalid_audio_is_rejected_before_native_inference(source):
    session = Session(logits())
    with pytest.raises(ValueError):
        verify_reference_speaker(source, session, embedding_extractor=Extractor())
    assert not session.inputs


@pytest.mark.parametrize('scores', [np.zeros((10, 6)), np.full((10, 7), np.inf), np.zeros((2, 10, 7))])
def test_invalid_model_output_fails_closed(scores):
    with pytest.raises(ValueError):
        evidence_from_logits(scores, META, RATE * 4)


def test_changed_model_metadata_does_not_guess_a_class_mapping():
    with pytest.raises(ValueError, match='metadata changed'):
        evidence_from_logits(logits(), {**META, 'num_speakers': '4'}, RATE * 6)
