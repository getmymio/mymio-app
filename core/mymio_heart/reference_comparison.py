"""Compare locally measured takes with the selected Everyday recording."""
import hashlib
import math


def speech_absent(check):
    activity = check.get('speech_activity')
    return isinstance(activity, dict) and activity.get('status') == 'no_speech'


def reference_speech_problem(reference):
    """Use recorded evidence without requiring optional analysis models."""
    check = (reference or {}).get('speaker_check')
    if not isinstance(check, dict):
        return None
    if speech_absent(check):
        return 'no_speech'
    if check.get('status') == 'multiple_speakers':
        return 'multiple_speakers'
    return None


def compare_pair(primary, item):
    anchor, other = primary.get('speaker_check') or {}, item.get('speaker_check') or {}
    left, right = anchor.get('_speaker_vector'), other.get('_speaker_vector')
    row = {'reference_id': item['id'], 'status': 'unmeasured'}
    if left and right and len(left) == len(right) and anchor.get('embedding_model') == other.get('embedding_model'):
        cosine = sum(a*b for a,b in zip(left, right))
        if math.isfinite(cosine):
            row.update(similarity=round(cosine, 3), status='needs_listening' if cosine < .45 else 'consistent')
            if row['status'] == 'needs_listening':
                signature = (primary['id'], item['id'], anchor['verified_file_sha256'], other['verified_file_sha256'], anchor['embedding_model'])
                row['binding'] = hashlib.sha256('|'.join(signature).encode()).hexdigest()
    return row


def compare_takes(store, primary_id, take_ids):
    rows = []
    primary = store.find('references', primary_id)
    if primary is None:
        raise ValueError('Select a saved Everyday recording to compare voices.')
    for identifier in dict.fromkeys(take_ids):
        if identifier == primary_id:
            continue
        item = store.find('references', identifier)
        if item is None:
            raise ValueError('A selected take is missing. Refresh the recordings and try again.')
        rows.append(compare_pair(primary, item))
    return rows
