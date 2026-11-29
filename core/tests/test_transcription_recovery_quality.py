"""Recovery retries measured decoder loops; it never invents replacement words."""
from types import SimpleNamespace

import numpy as np
import pytest

from mymio_heart.voice_import_analysis import AcousticModels, RATE, transcript_loop


def segment(text, collapsed=False):
    tokens = text.split()
    return SimpleNamespace(text=text, avg_logprob=-.2, words=[SimpleNamespace(word=word,
        start=4. if collapsed else index * 4 / len(tokens),
        end=4. if collapsed else (index + .8) * 4 / len(tokens), probability=.9) for index, word in enumerate(tokens)])


class Recognizer:
    def __init__(self, *answers):
        self.answers, self.calls = list(answers), []

    def transcribe(self, audio, **kwargs):
        self.calls.append(kwargs)
        answer = self.answers[min(len(self.calls) - 1, len(self.answers) - 1)]
        if isinstance(answer, Exception):
            raise answer
        return iter([answer]), SimpleNamespace(language='pl', language_probability=.99, all_language_probs=[('pl', .99)])


def analyse(tmp_path, recognizer, **kwargs):
    models = AcousticModels(tmp_path, {'quality_mode': 'fast'}, **kwargs)
    models._transcriber = recognizer
    return models.transcribe(np.zeros(5 * RATE, dtype=np.float32))


def test_clear_transcription_uses_one_fast_pass(tmp_path):
    model = Recognizer(segment('Cześć wszystkim! Dziękuję za wspólny wieczór.'))
    result = analyse(tmp_path, model)
    assert result['text'] == 'Cześć wszystkim! Dziękuję za wspólny wieczór.'
    assert len(model.calls) == 1 and model.calls[0]['beam_size'] == 1
    assert model.calls[0]['multilingual'] is False
    assert 'transcription_recovery' not in result


def test_collapsed_repetition_retries_once_with_existing_model_and_keeps_evidence(tmp_path):
    model = Recognizer(segment('dzisiejsze ' * 24, collapsed=True), segment('Zobaczmy, co przyniesie dzisiejszy dzień.'))
    result = analyse(tmp_path, model)
    assert result['text'] == 'Zobaczmy, co przyniesie dzisiejszy dzień.'
    assert len(model.calls) == 2
    assert model.calls[-1]['beam_size'] == 3 and model.calls[-1]['no_repeat_ngram_size'] == 6
    assert result['transcription_recovery'] == {'attempted': True, 'reason': 'repeated_words', 'improved': True, 'requires_listening': True}
    assert [word['word'] for word in result['words']] == result['text'].split()


def test_a_failed_retry_keeps_original_evidence_and_remains_reviewable(tmp_path):
    model = Recognizer(segment('dzisiejsze ' * 24, collapsed=True), RuntimeError('decoder unavailable'))
    result = analyse(tmp_path, model)
    assert result['text'].split() == ['dzisiejsze'] * 24
    assert result['transcription_recovery']['failed'] is True
    assert result['transcription_recovery']['improved'] is False
    assert len(model.calls) == 2


def test_another_loop_cannot_be_claimed_as_a_corrected_transcript(tmp_path):
    model = Recognizer(segment('dzisiejsze ' * 24, collapsed=True))
    result = analyse(tmp_path, model)
    assert result['transcription_recovery']['improved'] is False
    assert len(model.calls) == 2


@pytest.mark.parametrize('text,seconds', [('nie ' * 16, 8), ('Bardzo bardzo dziękuję za ten miły wieczór!', 3), ('Tak jest! ' * 4, 5)])
def test_deliberate_repetition_with_real_word_spacing_does_not_trigger_repair(text, seconds):
    words = [SimpleNamespace(start=index * .3, end=index * .3 + .2) for index, _ in enumerate(text.split())]
    assert not transcript_loop(text, seconds, words)


def test_missing_timed_words_retry_requires_independent_voiced_coverage(tmp_path):
    model = Recognizer(segment(''), segment('Cześć, zaczynamy transmisję już teraz.'))
    models = AcousticModels(tmp_path, {'quality_mode': 'fast'})
    models._transcriber = model
    audio = np.zeros(5 * RATE, dtype=np.float32)
    short_sound = models.transcribe(audio, speech_intervals=[(2, 2.6)], allow_missing_word_recovery=True)
    assert short_sound['text'] == '' and 'transcription_recovery' not in short_sound
    assert len(model.calls) == 1
    model.calls.clear()
    recovered = models.transcribe(audio, speech_intervals=[(.3, 4.5)], allow_missing_word_recovery=True)
    assert recovered['text'] == 'Cześć, zaczynamy transmisję już teraz.'
    assert recovered['transcription_recovery'] == {
        'attempted': True, 'reason': 'missing_timed_words', 'improved': True, 'requires_listening': True,
    }
    assert [call['no_speech_threshold'] for call in model.calls] == [.6, .8]


def test_short_balanced_sample_checks_two_speech_supported_windows_for_language_switch(tmp_path):
    class Bilingual(Recognizer):
        def __init__(self, second_probability=.95):
            super().__init__(segment('Cześć i dzień dobry. We are on air.'))
            self.probes = []
            self.second_probability = second_probability

        def detect_language(self, *, audio, vad_filter):
            lang, probability = ('pl', .97) if not self.probes else ('en', self.second_probability)
            self.probes.append(len(audio))
            return lang, probability, [(lang, probability), ('de', 1 - probability)]

    models = AcousticModels(tmp_path, {'quality_mode': 'balanced'})
    audio = np.zeros(5 * RATE, dtype=np.float32)
    for probability, expected, possible in ((.95, True, False), (.72, False, True), (.59, False, False)):
        models._transcriber = Bilingual(probability)
        receipt = models.transcribe(audio, speech_intervals=[(.3, 2.1), (2.8, 4.9)])
        assert receipt['language_mixed'] is expected
        assert receipt['language_possible_switch'] is possible
        assert [row['language_id'] for row in receipt['language_spans']] == ['pl', 'en']
        first, second = receipt['language_spans']
        assert first['start'] == .3 and second['start'] > first['end']


def test_silence_around_one_speech_burst_does_not_trigger_language_partition(tmp_path):
    models = AcousticModels(tmp_path, {'quality_mode': 'balanced'})
    models._transcriber = Recognizer(segment('Tak, teraz sprawdzimy tę próbkę.'))
    receipt = models.transcribe(np.zeros(10 * RATE, dtype=np.float32), speech_intervals=[(.4, 2.3)])
    assert receipt['language_spans'] == [] and not receipt['language_mixed']


def test_later_voiced_words_are_recovered_with_exact_timestamps(tmp_path):
    class TailRecognizer(Recognizer):
        def detect_language(self, *, audio, vad_filter):
            language = 'pl' if not np.average(audio) > .5 else 'en'
            return language, .99, [(language, .99)]

        def transcribe(self, audio, **options):
            segments, info = super().transcribe(audio, **options)
            info.language = 'en' if len(audio)<5*RATE else 'pl'
            return segments, info

    recognizer = TailRecognizer(segment('Dzisiaj gramy w gry.'), segment('Thank you for joining us.'))
    models = AcousticModels(tmp_path, {'quality_mode': 'fast'})
    models._transcriber = recognizer
    audio = np.concatenate([np.zeros(5*RATE, np.float32), np.ones(5*RATE, np.float32)])
    receipt = models.transcribe(audio, speech_intervals=[(.1, 3.9), (5.2, 9.8)], allow_missing_word_recovery=True)
    assert len(recognizer.calls) == 2
    assert receipt['text'] == 'Dzisiaj gramy w gry. Thank you for joining us.'
    recovery = receipt['transcription_recovery']
    assert recovery['start'] == 5.1 and recovery['reason'] == 'uncovered_tail' and recovery['requires_listening']
    assert receipt['words'][4]['start'] == recovery['start']
    assert receipt['language_mixed'] and recovery['language'] == 'en'


def test_cancellation_is_not_treated_as_a_recoverable_decoder_failure(tmp_path):
    model = Recognizer(segment('dzisiejsze ' * 24, collapsed=True))
    with pytest.raises(InterruptedError):
        analyse(tmp_path, model, cancelled=lambda: True)
    assert len(model.calls) == 1


def test_recovered_import_candidate_still_needs_transcript_review(tmp_path):
    from test_voice_import_analysis import FakeModels, source
    from mymio_heart.voice_import_analysis import analyse as analyse_import
    class Recovered(FakeModels):
        def transcribe(self, audio, language=None):
            return {**super().transcribe(audio, language), 'transcription_recovery':
                {'attempted': True, 'reason': 'repeated_words', 'improved': True, 'requires_listening': True}}
    result = analyse_import(tmp_path, source(tmp_path, seconds=8), tmp_path / 'work', adapters=Recovered())
    assert result['candidates']
    assert all(row['status'] == 'needs_review' and not row['recommended'] for row in result['candidates'])
    assert all(any('retried repeated words' in reason for reason in row['reasons']) for row in result['candidates'])
