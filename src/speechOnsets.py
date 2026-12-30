"""Return speech starts after quiet gaps from streamed reference audio."""
from array import array
from bisect import bisect_left
import json
from math import log1p
from operator import mul
import os
from statistics import median
import subprocess
import sys
import time

import webrtcvad


QUIET_FRAMES = 12
RISE_FRAMES = 8
VOICED_FRAMES = 6


def onsets(audio, power, strict=None):
    vad = webrtcvad.Vad(2)
    cautious = webrtcvad.Vad(3) if strict is not None else None
    quiet = voiced = 0
    for frame, data in enumerate(iter(lambda: audio.read(640), b"")):  # 20 ms of mono 16 kHz PCM
        if len(data) < 640:
            break
        speech = vad.is_speech(data, 16000)
        if cautious is not None:
            strict.append(cautious.is_speech(data, 16000))
        if power is not None:
            samples = memoryview(data).cast("h")
            energy = sum(map(mul, samples, samples))
            # Keep frame energy and the VAD decision together.
            power.append(energy if speech else -energy)
        if speech:
            voiced += 1
            if voiced == 4:
                if quiet >= QUIET_FRAMES:
                    yield (frame - 3) * 20
                quiet = 0
        else:
            quiet = quiet + 1 if not voiced else 1
            voiced = 0


def speech_contrast(power, starts):
    # Compare each detected attack to its own background, then use the track median.
    gains = []
    background = []
    for start in starts:
        i = start // 20
        if i >= 10 and i + 10 <= len(power):
            before = max(1, median(map(abs, power[i-10:i])))
            gains.append(median(map(abs, power[i:i+10])) / before)
            if i >= 20 and max(power[i-20:i]) <= 0:
                earlier = max(1, median(map(abs, power[i-20:i-10])))
                background.append(max(before, earlier) / min(before, earlier))
    typical = median(gains) if gains else 0
    # Do not trust attacks indistinguishable from normal background variation.
    floor = median(background) if background else 1
    return typical if typical > floor else float("inf")


def strong_starts(power, starts, contrast):
    for start in starts:
        i = start // 20
        if i >= 8 and sum(power[i:i+4]) * 2 > contrast * max(1, sum(map(abs, power[i-8:i]))):
            yield start


def sustained_starts(power, markers, strong, contrast):
    # A transient can keep WebRTC active through the actual start of speech.
    sustained_gain = contrast ** 0.5  # Half the attack contrast in dB.
    voice = 0
    for marker in markers:
        while voice < len(strong) and strong[voice] < marker - 2000:
            voice += 1
        if voice == len(strong) or strong[voice] >= marker:
            continue
        first = (marker + 19) // 20
        for i in range(max(first, 25), min(first + 16, len(power) - 19)):
            floor = max(1, median(map(abs, power[i-25:i])))
            if min(power[i:i+2]) < contrast * floor:
                continue
            # A brief spike may be louder, but the earlier sound must not be sustained.
            previous = max(0, i - 70)
            early = max(median(map(abs, power[t:t+20])) for t in range(previous, i - 19, 5))
            if (median(power[i:i+20]) >= sustained_gain * early
                    and sum(level >= sustained_gain * floor for level in power[i:i+20]) >= 14):
                yield marker, i * 20
                break


def strict_starts(flags):
    # A second detector on the same PCM can reject transients without another decode.
    pattern = bytes(QUIET_FRAMES) + bytes([1]) * VOICED_FRAMES
    pos = flags.find(pattern)
    while pos != -1:
        yield (pos + QUIET_FRAMES) * 20
        pos = flags.find(pattern, pos + len(pattern))


def volume_rises(power, contrast):
    # Find level changes inside continuous VAD speech, including pauses too short to reset it.
    peaks = []
    for i in range(RISE_FRAMES, len(power) - RISE_FRAMES + 1):
        if power[i] <= 0:
            continue
        after = power[i:i+RISE_FRAMES]
        if sum(x > 0 for x in after) < VOICED_FRAMES:
            continue
        gain = sum(map(abs, after)) / max(1, sum(map(abs, power[i-RISE_FRAMES:i])))
        if gain < contrast:
            continue
        if peaks and i - peaks[-1][0] < 20:
            if gain <= peaks[-1][1]:
                continue
            peaks.pop()
        peaks.append((i, gain))
    return [i * 20 for i, _ in peaks]


def onset_support(power, starts, contrast):
    # Check sustained voiced power, including softer attacks missed by the first 80 ms.
    for start in starts:
        i = start // 20
        if i < 10 or i + 10 > len(power):
            continue
        threshold = contrast * max(1, median(map(abs, power[i-10:i])))
        if median(power[i:i+10]) >= threshold:
            sustained = i + 20 <= len(power) and median(power[i+10:i+20]) >= threshold
            yield start, 400 if sustained else 200


def attack_edges(power, supported, rises):
    # Compare the power jump with the sustained change in log energy over the same frames.
    window = RISE_FRAMES
    for start in supported:
        rise = bisect_left(rises, start - window * 20)
        if rise == len(rises) or rises[rise] > start + window * 20:
            continue
        i = start // 20
        if i < 2 * window or i + 2 * window > len(power):
            continue
        levels = [log1p(abs(x) / 320) for x in power[i-2*window:i+2*window]]

        def gain(j):
            return sum(levels[j:j+window]) - sum(levels[j-window:j])

        peak = max(range(window, 3 * window + 1), key=gain)
        if gain(peak) > 0:
            edge = (i + peak - 2 * window) * 20
            yield start, (min(start, edge, rises[rise]), max(start, edge, rises[rise]))


def clear_rises(power, rises, contrast):
    # Require twice the typical contrast in dB, even against the previous peak.
    for rise in rises:
        i = rise // 20
        if i < 30 or i + 15 > len(power):
            continue
        peak = max(map(abs, power[i-30:i]))
        if median(power[i:i+15]) >= contrast ** 2 * max(1, peak):
            yield rise


def audio_evidence(power, strong, contrast):
    rises = volume_rises(power, contrast)

    # Reject weak attacks relative to nearby sustained audio.
    prominent = []
    for start in strong:
        i = start // 20
        if i + 15 > len(power):
            continue
        nearby = range(max(0, i - 20), min(len(power) - 14, i + 76), 5)
        if median(power[i:i+15]) * contrast >= max(median(map(abs, power[j:j+15])) for j in nearby):
            prominent.append(start)
    # Search from two frames before each rise to include its leading edge.
    restarts = sorted({t for _, t in sustained_starts(power, (r - 40 for r in rises), strong, contrast)})
    return dict(rises=rises, prominent=prominent, restarts=restarts)


def caption_starts(video, stream, start):
    # Use only an unambiguous PGS track in the selected audio language.
    probe = [os.environ.get('SUBSYNC_FFPROBE_PATH') or 'ffprobe', '-v', 'error']
    try:
        meta = json.loads(subprocess.check_output(probe + [
            '-show_entries', 'format=start_time:stream=index,codec_name:stream_tags=language',
            '-of', 'json', video], timeout=2))
        tracks = meta['streams']
        audio = next(t for t in tracks if stream == f"0:{t['index']}")
        lang = audio['tags']['language']
        if not lang or lang == 'und':
            return []
        captions = [t for t in tracks if t.get('codec_name') == 'hdmv_pgs_subtitle'
                    and t.get('tags', {}).get('language') == lang]
        if len(captions) != 1:
            return []
        origin = float(meta['format']['start_time']) + float(start)
        packets = subprocess.check_output(probe + [
            '-select_streams', str(captions[0]['index']), '-show_entries', 'packet=pts_time,size',
            '-of', 'csv=p=0', video], timeout=6)
        # Exclude tiny PGS clear commands.
        return [round((float(pts) - origin) * 1000) for pts, size in
                (row.split(b',') for row in packets.splitlines()) if int(size) > 100]
    except (OSError, subprocess.SubprocessError, KeyError, ValueError, StopIteration, TypeError, OverflowError):
        return []


if __name__ == '__main__':
    video, stream, start, duration, mode, budget = sys.argv[1:]
    began = time.monotonic()
    power = array("q") if mode == "local" else None
    strict = bytearray() if power is not None else None
    with subprocess.Popen([
        'ffmpeg', '-nostdin', '-v', 'error', '-ss', start, '-i', video,
        # Raw PCM has no timestamps. Pad or trim relative to the seek point.
        '-map', stream, '-af', 'aresample=async=1:first_pts=0',
        '-t', duration, '-ac', '1', '-ar', '16000', '-f', 's16le', '-',
    ], stdout=subprocess.PIPE) as proc:
        starts = list(onsets(proc.stdout, power, strict))
        if proc.wait():
            raise SystemExit(proc.returncode)
        if power is None:
            print(json.dumps(starts))
        else:
            contrast = speech_contrast(power, starts)
            strong = list(strong_starts(power, starts, contrast))
            captions = caption_starts(video, stream, start) if strong and time.monotonic() - began < float(budget) - 10 else []
            evidence = (dict(captions=captions, rises=volume_rises(power, contrast), sustained=dict(sustained_starts(power, captions, strong, contrast)))
                        if captions else audio_evidence(power, strong, contrast))
            evidence["onsetSupport"] = dict(onset_support(power, starts, contrast))
            if not captions:
                evidence["strictStarts"] = list(strict_starts(strict))
                evidence["attackEdges"] = dict(attack_edges(power, evidence["onsetSupport"], evidence["rises"]))
            evidence["clearRises"] = list(clear_rises(power, evidence["rises"], contrast))
            print(json.dumps(dict(starts=starts, strong=strong, **evidence)))
