"""Private, memory-only PCM recognizer in the shared faster-whisper runtime."""
import re
import struct
import sys
import json

SAMPLE_RATE = 16000
MIN_PCM_BYTES = 9600  # 300 ms, mono signed 16-bit samples
MAX_PCM_BYTES = 128000


def matches_command(segments, phrase='record video'):
    if not segments or any(s.avg_logprob < -.85 or s.no_speech_prob > .85 for s in segments):
        return False
    words = re.findall(r'\w+', ' '.join(s.text for s in segments).casefold())
    command = phrase.split()
    return words in (command, ['please', *command], [*command, 'please'])


def detect(model, pcm, phrase='record video'):
    return matches_command(decode(model, pcm, language='en'), phrase)


def decode(model, pcm, *, language):
    import numpy as np

    audio = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768
    if np.max(np.abs(audio)) < .008 or np.mean(audio * audio) < .000003:
        return []
    # Decode the complete utterance without biasing the model toward the command.
    # Otherwise a substring or lost negation could accidentally save a replay.
    segments, _ = model.transcribe(audio, language=language, task='transcribe', beam_size=1, best_of=1,
                                   temperature=0, condition_on_previous_text=False, without_timestamps=True,
                                   vad_filter=False, word_timestamps=False, max_new_tokens=48)
    return list(segments)


def main(model_folder, threads, phrase='record video', language=''):
    from faster_whisper import WhisperModel

    model = WhisperModel(model_folder, device='cpu', compute_type='int8', cpu_threads=int(threads),
                         num_workers=1, local_files_only=True)
    source, reply = sys.stdin.buffer, sys.stdout.buffer
    reply.write(b'R')
    reply.flush()
    while header := source.read(4):
        if len(header) != 4:
            return
        size = struct.unpack('<I', header)[0]
        if size % 2 or not MIN_PCM_BYTES <= size <= MAX_PCM_BYTES:
            return
        pcm = source.read(size)
        if len(pcm) != size:
            return
        if phrase == '--text':
            segments = decode(model, pcm, language=language or None)
            credible = [segment for segment in segments if segment.no_speech_prob < .82 and segment.avg_logprob > -1.0]
            text = ' '.join(' '.join(segment.text.split()) for segment in credible).strip()[:360]
            packet = json.dumps({'text': text, 'confidence': bool(segments) and len(credible) == len(segments) and all(
                segment.avg_logprob >= -.7 and segment.no_speech_prob <= .6 for segment in segments
            )}, ensure_ascii=False).encode('utf-8')
            reply.write(struct.pack('<I', len(packet)) + packet)
        else:
            match = detect(model, pcm, phrase)
            reply.write(b'1' if match else b'0')
        del pcm
        reply.flush()


if __name__ == '__main__':
    main(*sys.argv[1:])
