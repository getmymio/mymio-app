"""Native sounds survive preparation; reaction evidence stays bounded and literal."""
from itertools import product
import pytest
from mymio_heart import donation_analysis as analysis
from mymio_heart.native_controls import NONVERBAL_TAGS,control_strings
from mymio_heart.moderation import filtered_text
from mymio_heart.schemas import ModerationSettings
from mymio_heart.speech_reactions import (
    REACTION_TAGS, is_emoji_reaction, native_reaction_tag, reaction_emote_labels,
    reaction_face_labels, reaction_face_pattern, reaction_label, source_reactions, tone_context,
)

def options(**changes):return analysis.AnalysisSettings(enabled=True,**changes).model_dump()

@pytest.mark.parametrize('tag',NONVERBAL_TAGS)
@pytest.mark.parametrize('punctuation,symbol',list(product(('pause','speak','skip'),('preserve','speak','skip'))))
def test_all_native_tags_survive_reading_modes(tag,punctuation,symbol):
    value=options(punctuation_mode=punctuation,symbol_mode=symbol)
    text='Cześć '+tag+' ponownie'
    spoken,*_=analysis.prepare_reading(text,value,'pl',{})
    assert spoken==text and control_strings(spoken)==(tag,)

def test_compressed_polish_reaction_preparation_is_sparse_and_keeps_source():
    text='Cześć wszystkim! Dziękuję za super stream :) ❤️ KEKW'
    spoken,changes,_,_=analysis.prepare_reading(text,options(express_reactions=True),'pl',{})
    assert spoken=='Cześć wszystkim! Dziękuję za super stream [laughter]'
    assert text.endswith(':) ❤️ KEKW') and len(changes)==3
    assert '[happy]' not in spoken and '[tender]' not in spoken

def test_repeated_reactions_cannot_generate_a_native_tag_storm():
    spoken,*_=analysis.prepare_reading('Tak! '+('KEKW 😂 😮 '*20),options(express_reactions=True),'pl',{})
    assert spoken.count('[laughter]')==1 and spoken.count('[surprise-oh]')==1
    assert len(control_strings(spoken))==2

def test_automatic_quota_follows_message_order_across_reaction_types():
    spoken, changes, *_ = analysis.prepare_reading(
        'First 👍, then :D, then Pog again!', options(), 'en', {})
    assert spoken == 'First [confirmation-en], then [laughter], then again!'
    assert [(edit['before'], edit['after']) for edit in changes] == [
        ('👍', '[confirmation-en]'), (':D', '[laughter]'), ('Pog', '')]


def test_first_reaction_location_wins_over_later_synonymous_emote():
    spoken, changes, *_ = analysis.prepare_reading(
        'First 😂 middle phrase KEKW finishes here. Then 😮.', options(), 'en', {})
    assert spoken == 'First [laughter] middle phrase finishes here. Then [surprise-oh].'
    assert [(edit['before'], edit['after']) for edit in changes] == [
        ('😂', '[laughter]'), ('KEKW', ''), ('😮', '[surprise-oh]')]


@pytest.mark.parametrize(('last', 'setting'), [
    ('[laughter]', {}),
    ('HAHA', {'replacements': [{'find': 'HAHA', 'replace': '[laughter]'}]}),
    ('KEKW', {'seven_tv_mode': 'speak', 'seven_tv_pronunciations': {'KEKW': '[laughter]'}}),
])
def test_authored_reaction_keeps_its_location_and_uses_no_automatic_budget(last, setting):
    spoken, changes, *_ = analysis.prepare_reading(
        f'Pierwszy 😂, drugi 👍, trzeci 😮. Końcowy {last}', options(**setting), 'pl', {})
    assert control_strings(spoken) == ('[confirmation-en]', '[surprise-oh]', '[laughter]')
    assert spoken.endswith('Końcowy [laughter]')
    assert {'kind': 'emoji', 'before': '😂', 'after': ''} in changes


@pytest.mark.parametrize('mode', ['preserve', 'speak', 'skip'])
def test_reaction_spelling_in_urls_and_mentions_stays_literal(mode):
    text = 'https://example.com/Pog www.example.com/KEKW @Pog https://example.com/:D'
    emotes = {'Pog': {'name': 'Pog'}, 'KEKW': {'name': 'KEKW'}}
    spoken, changes, _, visual_emotes = analysis.prepare_reading(text, options(seven_tv_mode=mode), 'en', emotes)
    assert spoken == text and changes == [] and visual_emotes == []


def test_explicit_global_alias_for_link_can_still_change_its_spoken_wording():
    text = 'https://example.com/Pog'
    spoken, changes, *_ = analysis.prepare_reading(
        text, options(replacements=[{'find': text, 'replace': 'our website'}]), 'en', {})
    assert spoken == 'our website'
    assert changes == [{'kind': 'pronunciation', 'before': text, 'after': 'our website'}]


def test_identity_pronunciation_does_not_reintroduce_visual_emoji():
    spoken, changes, *_ = analysis.prepare_reading(
        'Hello 🎁', options(replacements=[{'find': '🎁', 'replace': '🎁'}]), 'en', {})
    assert spoken == 'Hello'
    assert changes and changes[0]['after'].strip() == ''


def test_skip_and_explicit_pronunciation_take_precedence_over_performing():
    spoken,*_=analysis.prepare_reading('Dzięki KEKW 😂',options(express_reactions=True,emoji_mode='skip',seven_tv_mode='speak',seven_tv_pronunciations={'KEKW':'mój śmiech'}),'pl',{})
    assert spoken=='Dzięki mój śmiech' and not control_strings(spoken)

def test_pronunciation_inserted_tags_remain_native_controls():
    spoken,*_=analysis.prepare_reading('Cześć HAHA',options(punctuation_mode='speak',symbol_mode='skip',replacements=[{'find':'HAHA','replace':'[laughter]'}]),'pl',{})
    assert spoken=='Cześć [laughter]'

def test_missing_native_emotion_is_a_hint_instead_of_an_invented_tag():
    text='Tęsknię 😢 ❤️'
    spoken,*_=analysis.prepare_reading(text,options(express_reactions=True),'pl',{})
    assert spoken=='Tęsknię' and not control_strings(spoken)
    labels=source_reactions(text,analysis._EMOJI,analysis._EMOTICONS,analysis._TV_LABELS,emoji_key=analysis._emoji_key)
    assert set(tone_context(labels)['tone_hints'])=={'sadness','affection'}

def test_native_speech_character_exemption_does_not_disable_word_filters():
    settings=ModerationSettings(special_char_mode='allow_list',special_characters='!',filter_mode='scrub',banned_words=['bad'])
    assert filtered_text('Hello [laughter] bad @',settings,native_speech=True)=='Hello [laughter] [filtered] '
    assert filtered_text('Hello [laughter]',settings)=='Hello laughter'
    assert filtered_text('Hello [happy]',settings,native_speech=True)=='Hello happy'

def test_unknown_codes_and_urls_do_not_supply_reaction_hints():
    text='https://example.com/KEKW @KEKW me@KEKW a\u0301KEKW SomeKEKW KEKW2 😢'
    labels=source_reactions(text,analysis._EMOJI,analysis._EMOTICONS,analysis._TV_LABELS,emoji_key=analysis._emoji_key)
    assert labels==['cry']
    assert analysis.prepare_reactions(text) == text.removesuffix(' 😢')


@pytest.mark.parametrize('language', ['en', 'pl', 'de', 'fr', 'it', 'sv', 'es'])
def test_sigh_emoji_is_only_a_delivery_hint_never_a_forced_breath(language):
    spoken, *_ = analysis.prepare_reading('Długi dzień 😮‍💨', options(express_reactions=True), language, {})
    assert spoken == 'Długi dzień' and not control_strings(spoken)
    assert tone_context(['sigh']) == {'tone_hints': ['uncertain']}


def test_explicit_sigh_and_custom_reaction_rules_remain_intentional():
    spoken, *_ = analysis.prepare_reading('Czekaj [sigh] 😮‍💨', options(express_reactions=True), 'pl', {})
    assert spoken == 'Czekaj [sigh]' and control_strings(spoken) == ('[sigh]',)
    custom, *_ = analysis.prepare_reading('Czekaj ODDECH', options(express_reactions=True,
        replacements=[{'find': 'ODDECH', 'replace': '[sigh]'}]), 'pl', {})
    assert custom == 'Czekaj [sigh]'


@pytest.mark.parametrize(('kind','token','expected'), [
    ('emoji','😂','[laughter]'), ('emoji','👍','[confirmation-en]'),
    ('emoji','👎','[dissatisfaction-hnn]'), ('emoji','🙄','[dissatisfaction-hnn]'),
    ('emoji','❓','[question-en]'), ('emoji','😮','[surprise-oh]'),
    ('emoji','😲','[surprise-ah]'), ('seven_tv','PogU','[surprise-wa]'),
    ('seven_tv','PogChamp','[surprise-wa]'), ('seven_tv','LULW','[laughter]'),
    ('emoticon',':?','[question-en]'), ('emoticon',':D','[laughter]'),
    ('emoji','🤨',None), ('emoji','❤',None), ('emoji','🎁',None), ('emoji','😮‍💨',None),
])
def test_visual_reactions_only_use_documented_unambiguous_sounds(kind,token,expected):
    source = {'emoji':analysis._EMOJI, 'seven_tv':analysis._TV_LABELS, 'emoticon':analysis._EMOTICONS}[kind]
    label = reaction_label(token,kind,source.get(token))
    assert native_reaction_tag(label, token) == expected
    assert set(REACTION_TAGS.values()) <= set(NONVERBAL_TAGS)
    assert expected is None or expected in NONVERBAL_TAGS


@pytest.mark.parametrize(('token','expected'), [
    ('©',False), ('™',False), ('©️',True), ('7',False), ('7️',False),
    ('7️⃣',True), ('❤',True), ('🇵🇱',True), ('👩‍💻',True), ('🎁',True), ('?',False),
])
def test_emoji_presentation_distinguishes_plain_symbols_and_graphemes(token,expected):
    assert is_emoji_reaction(token) is expected


def test_reaction_hints_follow_source_order_and_use_the_same_face_boundaries():
    faces = reaction_face_labels(analysis._EMOTICONS)
    assert reaction_face_pattern(faces).findall('2<3 ID_XD XD2 Pytanie? :? dobry:D') == [':?', ':D']
    assert reaction_emote_labels(analysis._TV_LABELS)['LULW'] == 'laugh'
    message = 'No dobra ❓, to było śmieszne LULW, widzisz👍? Poszło słabo 👎'
    labels = source_reactions(message,analysis._EMOJI,analysis._EMOTICONS,analysis._TV_LABELS,
                              emoji_key=analysis._emoji_key)
    assert labels == ['question','laugh','thumbs_up','thumbs_down']
    assert tone_context(labels) == {'tone_hints':['uncertain','playful','positive']}
