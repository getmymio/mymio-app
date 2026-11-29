"""Deterministic speech-only dictionaries, localized money and explicit clocks."""
import asyncio
from copy import deepcopy

from fastapi.testclient import TestClient
import pytest

from mymio_heart import donation_analysis as analysis
from mymio_heart.app import create_app
from mymio_heart.pronunciation import amount_parts
from mymio_heart.storage import Store


def settings(**values):
    return analysis.AnalysisSettings(enabled=True, **values).model_dump()


def reading(text, language='en', **values):
    return analysis.prepare_reading(text, settings(**values), language, {})


def bank(language='en', **values):
    return {'id': 'game-names', 'name': 'Names & games', 'language': language, 'enabled': True,
            'entries': [{'find': 'Qwen', 'replace': 'Quinn'}, {'find': 'LoL', 'replace': 'League of Legends'}], **values}


@pytest.mark.parametrize('language,expected', [
    ('en', 'twelve euros and thirty-four cents'),
    ('pl', 'dwanaście euro i trzydzieści cztery centy'),
    ('de', 'zwölf Euro und vierunddreißig Cent'),
    ('fr', 'douze euros et trente-quatre centimes'),
    ('it', 'dodici euro e trentaquattro centesimi'),
    ('sv', 'tolv euro och trettiofyra cent'),
    ('es', 'doce euros y treinta y cuatro céntimos'),
])
def test_money_uses_each_requested_language_without_rewriting_visual_text(language, expected):
    spoken, changes, warnings, _ = reading('12,34 EUR', language, currency_mode='speak')
    assert spoken == expected
    assert changes == [{'kind': 'currency', 'before': '12,34 EUR', 'after': expected}]
    assert not warnings


@pytest.mark.parametrize('language', analysis.LANGUAGES)
@pytest.mark.parametrize('currency', ['EUR', 'PLN', 'GBP', 'USD', 'SEK'])
def test_all_thirty_five_currency_language_pairs_expand_locally(language, currency):
    spoken, changes, warnings, _ = reading('21.02 '+currency, language, currency_mode='speak')
    assert not any(char.isdecimal() for char in spoken)
    assert changes[0]['kind'] == 'currency' and not warnings
    assert spoken != '21.02 '+currency


@pytest.mark.parametrize('text,expected', [
    ('1 PLN', 'jeden złoty'), ('2 PLN', 'dwa złote'), ('5 PLN', 'pięć złotych'),
    ('12 PLN', 'dwanaście złotych'), ('22 PLN', 'dwadzieścia dwa złote'),
    ('1 SEK', 'jedna korona szwedzka'), ('2 SEK', 'dwie korony szwedzkie'),
    ('1.01 USD', 'jeden dolar amerykański i jeden cent'),
    ('0.02 PLN', 'zero złotych i dwa grosze'),
])
def test_polish_currency_inflection_and_minor_units(text, expected):
    assert reading(text, 'pl', currency_mode='speak')[0] == expected


@pytest.mark.parametrize('language,text,expected', [
    ('de', '1 SEK', 'eine schwedische Krone'), ('fr', '21 GBP', 'vingt et une livres sterling'),
    ('it', '21 GBP', 'ventuna sterline'), ('sv', '1 SEK', 'en svensk krona'),
    ('sv', '1 GBP', 'ett brittiskt pund'), ('sv', '21 SEK', 'tjugoen svenska kronor'),
    ('es', '21 GBP', 'veintiuna libras esterlinas'), ('es', '21 EUR', 'veintiún euros'),
])
def test_currency_gender_forms(language, text, expected):
    assert reading(text, language, currency_mode='speak')[0] == expected


@pytest.mark.parametrize('text,value', [
    ('1,234.56', ('', 1234, 56)), ('1.234,56', ('', 1234, 56)),
    ('12 345,6', ('', 12345, 60)), ('12\u202f345,67', ('', 12345, 67)),
    ('12.345', ('', 12345, 0)), ('-12,34', ('-', 12, 34)),
    ('1.23.45', None), ('12 34', None), ('1,234,56', None), ('1234567890', None),
])
def test_amount_parser_never_guesses_malformed_grouping(text, value):
    assert amount_parts(text) == value


@pytest.mark.parametrize('text,expected', [
    ('$12.50', 'twelve US dollars and fifty cents'), ('12,50 zł', 'twelve Polish zlotys and fifty groszy'),
    ('EUR 1,234.56', 'one thousand, two hundred and thirty-four euros and fifty-six cents'),
    ('-£2.01', 'minus two British pounds and one penny'), ('+2 EUR', 'plus two euros'),
])
def test_explicit_symbols_codes_signs_and_grouped_values(text, expected):
    assert reading(text, 'en', currency_mode='speak')[0] == expected


def test_unicode_minus_is_read_as_a_sign_even_when_other_symbols_are_skipped():
    assert reading('−12,50 EUR', 'pl', currency_mode='speak', symbol_mode='skip')[0] == 'minus dwanaście euro i pięćdziesiąt centów'
    assert reading('−$12.50', currency_mode='speak', symbol_mode='skip')[0] == 'minus twelve US dollars and fifty cents'


@pytest.mark.parametrize('text', ['1,234,56 EUR', 'abc12 EUR', 'xUSD12.00', '12USDtool', '12:50 EUR', '1.234.5678 EUR', '21 kr'])
def test_ambiguous_or_embedded_currency_tokens_stay_as_written(text):
    assert reading(text, currency_mode='speak')[0] == text


@pytest.mark.parametrize('language,text,expected', [
    ('en', 'at 18:30', 'at eighteen thirty'), ('en', 'at 3:05 pm', 'at three oh five p m'),
    ('pl', 'o 18:30', 'o osiemnastej trzydzieści'), ('pl', '18:05', 'osiemnasta zero pięć'),
    ('de', 'um 18:30', 'um achtzehn Uhr dreißig'), ('fr', 'à 18h30', 'à dix-huit heures trente'),
    ('it', 'alle 18:30', 'alle diciotto e trenta'), ('sv', 'kl. 18.30', 'kl. arton trettio'),
    ('es', 'a las 18:30', 'a las dieciocho y treinta'), ('pl', '3:05 pm', 'piętnasta zero pięć'),
])
def test_explicit_clock_times_have_localized_readings(language, text, expected):
    assert reading(text, language, time_mode='speak')[0] == expected


@pytest.mark.parametrize('text', [
    '3:2', '3:02', 'score 18:30', 'wynik 18:30', 'timestamp 18:30', '18:30:05',
    'version 18.30', '3.14', '25:30', '23:60', '2026-11-13T18:30', 'UTC+18:30', '13:30pm',
])
def test_scores_versions_dates_elapsed_timestamps_and_invalid_times_are_not_clocks(text):
    assert reading(text, time_mode='speak')[0] == text


def test_default_modes_and_disabled_analysis_do_not_change_existing_reading(tmp_path):
    original = 'Qwen paid 12.50 USD at 18:30 [laughter]'
    assert reading(original)[0] == original
    store = Store(tmp_path)
    value = settings(currency_mode='speak', time_mode='speak', pronunciation_banks=[bank()])
    value['enabled'] = False
    result = asyncio.run(analysis.analyse_text(store, original, settings_override=value, emotes={}))
    assert result['spoken_text'] == original and not result['changes']


def test_global_alias_then_first_enabled_matching_language_bank_and_no_recursive_aliases():
    banks = [bank(entries=[{'find': 'Qwen', 'replace': 'bank override'}, {'find': 'LoL', 'replace': 'League'}]),
             bank(id='second', entries=[{'find': 'LoL', 'replace': 'wrong'}, {'find': 'League', 'replace': 'wrong twice'}]),
             bank(id='polish', language='pl', entries=[{'find': 'English', 'replace': 'wrong language'}]),
             bank(id='off', enabled=False, entries=[{'find': 'words', 'replace': 'wrong disabled'}])]
    result = reading('Qwen LoL League English words', replacements=[{'find': 'Qwen', 'replace': 'Quinn'}], pronunciation_banks=banks)
    assert result[0] == 'Quinn League wrong twice English words'
    assert [item['kind'] for item in result[1]] == ['pronunciation', 'pronunciation_bank', 'pronunciation_bank']


def test_dictionary_terms_use_literal_case_sensitive_word_boundaries_and_nfc():
    rules = bank(entries=[{'find': 'LoL', 'replace': 'League'}, {'find': 'Łukasz', 'replace': 'woo cash'}, {'find': 'a.b', 'replace': 'literal'}])
    assert reading('LoL LoLers lol Łukasz a.b aXb', pronunciation_banks=[rules])[0] == 'League LoLers lol woo cash literal aXb'


def test_canonical_equivalent_words_match_without_rewriting_url_or_mention_bytes():
    original = 'Cafe\u0301 https://site.test/Cafe\u0301 @Cafe\u0301'
    expected = 'coffee https://site.test/Cafe\u0301 @Cafe\u0301'
    value = bank(entries=[{'find': 'Café', 'replace': 'coffee'}])
    assert reading(original, pronunciation_banks=[value])[0] == expected
    assert reading(original, replacements=[{'find': 'Café', 'replace': 'coffee'}])[0] == expected


def test_new_passes_keep_native_tags_urls_mentions_and_private_placeholder_tokens_opaque():
    text = '[q] [laughter] [question-en] https://x.test/18:30?amount=12USD @USD 12.50 USD at 18:30'
    rules = bank(entries=[{'find': 'laughter', 'replace': 'wrong'}, {'find': '0', 'replace': 'zero'}, {'find': 'USD', 'replace': 'wrong'}])
    result = reading(text, pronunciation_banks=[rules], replacements=[{'find': '0', 'replace': 'zero'}], currency_mode='speak', time_mode='speak')
    assert result[0].startswith('[q] [laughter] [question-en] https://x.test/18:30?amount=12USD @USD')
    # The explicit dictionary USD alias has priority over the amount reader.
    assert 'wrong' in result[0] and 'eighteen thirty' in result[0]


def test_numbers_and_aliases_need_no_repair_model_and_keep_original_and_display_text(tmp_path, monkeypatch):
    async def forbidden(*args, **kwargs):
        pytest.fail('Deterministic reading called an AI model.')
    monkeypatch.setattr(analysis, 'infer_repair', forbidden)
    store = Store(tmp_path)
    original = 'LoL: 12,34 zł o 18:30! [sigh]'
    before = store.path.read_bytes()
    result = asyncio.run(analysis.analyse_text(store, original, settings_override=settings(language='pl', pronunciation_banks=[bank('pl')], currency_mode='speak', time_mode='speak'), emotes={}))
    assert result['original_text'] == result['repaired_text'] == original
    assert result['spoken_text'] == 'League of Legends: dwanaście złotych i trzydzieści cztery grosze o osiemnastej trzydzieści! [sigh]'
    assert {row['kind'] for row in result['changes']} == {'pronunciation_bank', 'currency', 'clock_time'}
    assert store.path.read_bytes() == before and not result['repair']['requested']


@pytest.mark.parametrize('patch', [
    {'currency_mode': 'guess'}, {'time_mode': 'skip'},
    {'pronunciation_banks': [bank(language='hi')]},
    {'pronunciation_banks': [bank(), bank()]},
    {'pronunciation_banks': [bank(entries=[{'find': 'a', 'replace': 'b'}, {'find': 'a', 'replace': 'c'}])]},
])
def test_dictionary_schema_rejects_invalid_or_duplicate_settings(patch):
    with pytest.raises(ValueError):
        analysis.AnalysisSettings(**patch)


def test_full_presets_keep_dictionary_options_and_apply_only_when_requested(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        state = client.get('/api/processing-presets').json()['current']
        state['review']['mode'] = 'off'
        state['speech']['mode'] = 'natural'
        state['analysis'].update(enabled=True, pronunciation_banks=[bank('pl')], currency_mode='speak', time_mode='speak')
        store = client.app.state.store
        previous = deepcopy(store.data.get(analysis.KEY))
        created = client.post('/api/processing-presets', json={'name': 'Polish dictionary', 'settings': state})
        assert created.status_code == 201, created.text
        assert store.data.get(analysis.KEY) == previous
        item = next(row for row in created.json()['presets'] if row['name'] == 'Polish dictionary')
        assert item['settings']['analysis']['pronunciation_banks'] == [bank('pl')]
        assert client.post('/api/processing-presets/'+item['id']+'/apply').status_code == 200
        saved = client.get('/api/donation-analysis/settings').json()
        assert saved['pronunciation_banks'] == [bank('pl')]
        assert saved['currency_mode'] == saved['time_mode'] == 'speak'
        before = store.path.read_bytes()
        for route in ['/api/donation-analysis/settings', '/api/processing-presets', '/api/sandbox/config']:
            assert client.get(route).status_code == 200
        assert store.path.read_bytes() == before


@pytest.mark.parametrize('text,options,blocked', [
    ('LoL', {'pronunciation_banks': [bank(entries=[{'find': 'LoL', 'replace': 'blocked'}])]}, 'blocked'),
    ('$12.34', {'currency_mode': 'speak'}, 'dollars'),
    ('18:30', {'time_mode': 'speak'}, 'eighteen'),
])
def test_new_reading_cannot_bypass_the_final_donation_moderation(tmp_path, text, options, blocked):
    from mymio_heart.donation_flow import prepare_alert
    store = Store(tmp_path)
    store.data['live_settings'].update(banned_words=[blocked], filter_mode='reject')
    item = {'id': 'reading-alert', 'text': text, 'original_text': text,
            '_analysis_settings': settings(**options), '_analysis_language': 'en'}
    result = asyncio.run(prepare_alert(store, item))
    assert result['status'] == 'held'
    assert 'blocked' in result['review_reason'].lower()
    assert result['spoken_text'] == text


def test_missing_number_package_keeps_input_and_explains_recovery(monkeypatch):
    from mymio_heart import pronunciation
    def missing(*args):
        raise ImportError('Package unavailable in this private fixture.')
    monkeypatch.setattr(pronunciation, 'number', missing)
    spoken, changes, warnings, _ = reading('$12.34 at 18:30 [sigh]', currency_mode='speak', time_mode='speak')
    assert spoken == '$12.34 at 18:30 [sigh]' and not changes
    assert len(warnings) == 1 and 'Setup / repair' in warnings[0]


def test_large_amount_expansion_keeps_whole_original_instead_of_truncating_words():
    original = '999999999.99 USD ' * 100
    spoken, changes, warnings, _ = reading(original, currency_mode='speak')
    assert spoken == original and not changes
    assert any('speech limit' in warning for warning in warnings)
