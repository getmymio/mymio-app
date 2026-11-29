"""Native token exhaustion must remain visible to Live reply admission."""
import pytest

from mymio_heart import chat_worker
from test_chat_runtime import fake_library, worker_payload, native_fixture


@pytest.mark.parametrize('finish,expected', [('stop', 'stop'), ('length', 'length'), (None, None),
                                          ('unknown', None), ('Stop', None), (12, None), ([], None)])
def test_worker_reports_native_completion_status_without_rewriting_text(finish, expected):
    worker = chat_worker.Worker()
    library, models, _, _ = fake_library('This sentence was cut mid')
    construct = library.Llama

    def create(**options):
        model = construct(**options)
        original = model.create_completion

        def completion(**values):
            result = original(**values)
            result['choices'][0]['finish_reason'] = finish
            return result
        model.create_completion = completion
        return model

    library.Llama = create
    worker.library = library
    try:
        result = worker.run(worker_payload(max_tokens=24))
        assert result['finish_reason'] == expected
        assert result['text'] == 'This sentence was cut mid'
        assert models[0].calls[0]['max_tokens'] == 24
    finally:
        worker.close()


def test_missing_native_completion_status_is_unknown_even_at_token_limit():
    worker = chat_worker.Worker()
    worker.library, _, _, _ = fake_library('A complete reply.')
    try:
        result = worker.run(worker_payload(max_tokens=4))
        assert result['usage']['completion_tokens'] == 4
        assert result['finish_reason'] is None
    finally:
        worker.close()


def test_runtime_preserves_completion_status_across_owned_worker_protocol(native_fixture):
    runtime, entry, base, script = native_fixture
    source = script.read_text(encoding='utf-8')
    source = source.replace("'reused_model':reused,", "'finish_reason':'length','reused_model':reused,")
    script.write_text(source, encoding='utf-8')
    result = runtime.run(entry, base, 3)
    assert result['finish_reason'] == 'length'
    assert result['text'] == 'fixture answer'
