"""Private, memory-only PCM recognizer in the shared faster-whisper runtime."""
import re
import struct
import sys

SAMPLE_RATE = 16000
MIN_PCM_BYTES = 9600  # 300 ms, mono signed 16-bit samples
MAX_PCM_BYTES = 128000


def matches_command(segments):
    if not segments or any(s.avg_logprob < -.85 or s.no_speech_prob > .85 for s in segments):
        return False
    words = re.findall(r'\w+', ' '.join(s.text for s in segments).casefold())
    return words in (['record', 'video'], ['please', 'record', 'video'], ['record', 'video', 'please'])


def detect(model, pcm):
    import numpy as np

    audio = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768
    if np.max(np.abs(audio)) < .008 or np.mean(audio * audio) < .000003:
        return False
    # Decode the complete utterance without biasing the model toward the command.
    # Otherwise a substring or lost negation could accidentally save a replay.
    segments, _ = model.transcribe(audio, language='en', task='transcribe', beam_size=1, best_of=1,
                                   temperature=0, condition_on_previous_text=False, without_timestamps=True,
                                   vad_filter=False, word_timestamps=False, max_new_tokens=48)
    return matches_command(list(segments))


def main(model_folder, threads):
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
        match = detect(model, pcm)
        del pcm
        reply.write(b'1' if match else b'0')
        reply.flush()


if __name__ == '__main__':
    main(*sys.argv[1:])
