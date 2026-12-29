"""Return speech starts after quiet gaps in a bounded reference audio sample."""
import json
import subprocess
import sys

import webrtcvad


def onsets(audio):
    vad = webrtcvad.Vad(2)
    quiet = voiced = 0
    for pos in range(0, len(audio) - 639, 640):  # 20 ms of mono 16 kHz PCM
        if vad.is_speech(audio[pos:pos + 640], 16000):
            voiced += 1
            if voiced == 4:
                if quiet >= 12:
                    yield (pos // 640 - 3) * 20
                quiet = 0
        else:
            quiet = quiet + 1 if not voiced else 1
            voiced = 0


if __name__ == '__main__':
    video, stream, start = sys.argv[1:]
    audio = subprocess.check_output([
        'ffmpeg', '-nostdin', '-v', 'error', '-ss', start, '-i', video,
        # Raw PCM has no timestamps. Pad or trim relative to the seek point.
        '-map', stream, '-af', 'aresample=async=1:first_pts=0',
        '-t', '300', '-ac', '1', '-ar', '16000', '-f', 's16le', '-',
    ])
    print(json.dumps(list(onsets(audio))))
