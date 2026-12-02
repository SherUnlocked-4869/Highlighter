"""Run the isolated Windows OCR comparison with Python 3.12 and Pillow."""

import argparse
import ctypes
from ctypes import wintypes
import gzip
import hashlib
import io
import json
import math
import os
from pathlib import Path
import platform
import queue
import shutil
import statistics
import subprocess
import tarfile
import threading
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
KERNEL = ctypes.WinDLL('kernel32', use_last_error=True)
PSAPI = ctypes.WinDLL('psapi', use_last_error=True)
MIB = 2 ** 20
SAMPLE_INTERVAL_MS = 12
TREE_REFRESH_MS = 75
SCENARIOS = (
    'active-1080p', 'active-4k', 'history-2048', 'continuous-4k',
    'history-before-admission', 'history-in-flight', 'arrival-in-reclaim',
)


class Memory(ctypes.Structure):
    _fields_ = [('cb', wintypes.DWORD), ('faults', wintypes.DWORD)] + [
        (name, ctypes.c_size_t) for name in (
            'peak_ws', 'ws', 'peak_paged', 'paged', 'peak_nonpaged', 'nonpaged',
            'pagefile', 'peak_pagefile', 'private',
        )
    ]


class ProcessEntry(ctypes.Structure):
    _fields_ = [
        ('size', wintypes.DWORD), ('usage', wintypes.DWORD), ('pid', wintypes.DWORD),
        ('heap', ctypes.c_size_t), ('module', wintypes.DWORD), ('threads', wintypes.DWORD),
        ('parent', wintypes.DWORD), ('priority', wintypes.LONG), ('flags', wintypes.DWORD),
        ('name', wintypes.WCHAR * 260),
    ]


def signature(library, name, restype, *args):
    function = getattr(library, name)
    function.restype = restype
    function.argtypes = args
    return function


snapshot = signature(KERNEL, 'CreateToolhelp32Snapshot', wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD)
process_first = signature(KERNEL, 'Process32FirstW', wintypes.BOOL, wintypes.HANDLE, ctypes.POINTER(ProcessEntry))
process_next = signature(KERNEL, 'Process32NextW', wintypes.BOOL, wintypes.HANDLE, ctypes.POINTER(ProcessEntry))
open_process = signature(KERNEL, 'OpenProcess', wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
close_handle = signature(KERNEL, 'CloseHandle', wintypes.BOOL, wintypes.HANDLE)
get_memory = signature(PSAPI, 'GetProcessMemoryInfo', wintypes.BOOL, wintypes.HANDLE, ctypes.POINTER(Memory), wintypes.DWORD)
get_times = signature(KERNEL, 'GetProcessTimes', wintypes.BOOL, wintypes.HANDLE, *([ctypes.POINTER(ctypes.c_ulonglong)] * 4))


def wall_ms():
    return time.time_ns() / 1_000_000


def file_hash(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def process_table():
    handle = snapshot(2, 0)
    if handle == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        entry = ProcessEntry()
        entry.size = ctypes.sizeof(entry)
        processes = {}
        valid = process_first(handle, ctypes.byref(entry))
        while valid:
            processes[entry.pid] = (entry.parent, entry.name)
            valid = process_next(handle, ctypes.byref(entry))
        return processes
    finally:
        close_handle(handle)


def process_times(handle):
    created, exited, kernel, user = (ctypes.c_ulonglong() for _ in range(4))
    if not get_times(handle, ctypes.byref(created), ctypes.byref(exited), ctypes.byref(kernel), ctypes.byref(user)):
        raise ctypes.WinError(ctypes.get_last_error())
    return created.value, exited.value, kernel.value + user.value


class TreeMonitor:
    def __init__(self, root):
        self.root = root
        self.handles = {}
        self.names = {}
        self.births = {}
        self.stale_parents = {}
        self.last_refresh = 0

    def refresh(self, stamp):
        table = process_table()
        candidates = set(table) - self.handles.keys() - self.stale_parents.keys()
        frontier = {pid for pid in candidates if pid == self.root or table[pid][0] in self.handles}
        while frontier:
            for pid in frontier:
                parent, name = table[pid]
                limited = open_process(0x1000, False, pid)
                if not limited:
                    self.stale_parents[pid] = {'name': name, 'parent': parent,
                                               'queryError': ctypes.get_last_error()}
                    continue
                try:
                    born, exited, _ = process_times(limited)
                finally:
                    close_handle(limited)
                if exited:
                    continue
                if pid != self.root and born < self.births[parent]:
                    # A PPID stored in an older child can refer to a new process
                    # after Windows reuses that parent's former PID.
                    self.stale_parents[pid] = {'name': name, 'parent': parent,
                                               'bornFileTime': born, 'parentFileTime': self.births[parent]}
                    continue
                handle = open_process(0x410, False, pid)
                if not handle:
                    error = ctypes.get_last_error()
                    if pid in process_table():
                        raise RuntimeError(f'Cannot sample {name} PID {pid}') from ctypes.WinError(error)
                    continue
                self.handles[pid] = handle
                self.names[pid] = name
                self.births[pid] = born
            candidates.difference_update(frontier)
            frontier = {pid for pid in candidates if table[pid][0] in self.handles}
        self.last_refresh = stamp

    def sample(self, force_refresh=False, refresh=True):
        stamp = wall_ms()
        if force_refresh or (refresh and stamp - self.last_refresh >= TREE_REFRESH_MS):
            self.refresh(stamp)
        counters = []
        for pid, handle in sorted(self.handles.items()):
            mem = Memory()
            mem.cb = ctypes.sizeof(mem)
            _, exited, cpu = process_times(handle)
            private = 0
            peak = 0
            if not exited:
                if not get_memory(handle, ctypes.byref(mem), mem.cb):
                    raise ctypes.WinError(ctypes.get_last_error())
                private = mem.private
                peak = mem.peak_pagefile
            counters.append([pid, private, cpu, peak, bool(exited)])
        return [stamp, counters]

    def close(self):
        for handle in self.handles.values():
            close_handle(handle)
        self.handles.clear()


def fixtures(destination):
    from PIL import Image, ImageDraw, ImageFont

    destination.mkdir()
    font = Path(os.environ['WINDIR']) / 'Fonts/msyh.ttc'
    for name, size, ys, font_size in (
        ('small', (640, 112), [13, 61], 24),
        ('fullHD', (1920, 1080), range(45, 1030, 145), 38),
        ('fourK', (3840, 2160), range(105, 2050, 175), 54),
    ):
        image = Image.new('RGB', size, 'white')
        draw = ImageDraw.Draw(image)
        face = ImageFont.truetype(str(font), font_size)
        for index, y in enumerate(ys):
            draw.text((20, y), f'历史识别 跟踪报告 {12345 + index} Test', fill='black', font=face)
            if name == 'fourK':
                draw.text((2100, y), f'识别编号 {56789 + index}', fill='black', font=face)
        image.save(destination / f'{name}.png')
        if name == 'small':
            image.transpose(Image.Transpose.ROTATE_180).save(destination / 'small-rotated.png')
    return {path.name: file_hash(path) for path in sorted(destination.glob('*.png'))}


def tree_private(point):
    return sum(row[1] for row in point[1]) / MIB


def tree_cpu(point):
    return sum(row[2] for row in point[1]) / 10000


class Trial:
    def __init__(self, config, electron, pair, variant, scenario, output, idle_seconds):
        self.pair = pair
        self.variant = variant
        self.scenario = scenario
        self.idle_seconds = idle_seconds
        self.queue = queue.SimpleQueue()
        self.ready = None
        self.settled = None
        self.idle1 = None
        self.idle_end = None
        self.finish_sent = False
        self.evidence = None
        self.samples = []
        profile = output / f'{pair}-{variant}-{scenario}'
        profile.mkdir()
        self.profile = profile
        self.log_path = profile / 'worker.log'
        settings = {**config, 'profile': str(profile), 'candidate': variant == 'candidate',
                    'scenario': scenario, 'angle': pair % 4 >= 2}
        env = {**os.environ, 'HIGHLIGHTER_OCR_PROBE': json.dumps(settings),
               'TMP': str(profile), 'TEMP': str(profile)}
        for name in ('ELECTRON_RUN_AS_NODE', 'HIGHLIGHTER_EXPERIMENT_NO_ARENA', 'HIGHLIGHTER_DET_SHRINK'):
            env.pop(name, None)
        with self.log_path.open('wb') as log:
            self.child = subprocess.Popen(
                [str(electron), '--no-sandbox', '--disable-background-networking', '--disable-breakpad',
                 f'--user-data-dir={profile}', str(HERE / 'ocr-batch-reclaim-worker.cjs')],
                env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=log,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        self.tree = TreeMonitor(self.child.pid)
        self.start_ms = wall_ms()
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()

    def read(self):
        with self.child.stdout as stream:
            for line in stream:
                if not line.strip():
                    continue
                try:
                    self.queue.put(json.loads(line))
                except ValueError:
                    self.queue.put({'stage': 'error', 'error': line.decode('utf-8', 'replace')})
        self.queue.put({'stage': 'exit'})

    def send(self, command):
        (self.profile / 'control' / command).touch()

    def fail(self, detail):
        log = self.log_path.read_text(encoding='utf-8', errors='replace')
        raise RuntimeError(f'{self.variant} {self.pair} {self.scenario}: {detail}\n{log[-4000:]}')

    def advance(self, allow_finish):
        while not self.queue.empty():
            event = self.queue.get()
            stage = event['stage']
            if stage == 'ready':
                self.ready = event
                self.samples.append(self.tree.sample(force_refresh=True))
                self.send('go')
            elif stage == 'settled':
                self.settled = event
            elif stage == 'evidence':
                self.evidence = event
            elif stage == 'error':
                self.fail(event['error'])
            elif stage == 'exit':
                returncode = self.child.wait(timeout=3)
                if returncode or not self.evidence or not self.idle_end:
                    self.fail(f'early worker exit ({returncode})')
                return True
        stamp = wall_ms()
        if not self.settled and stamp - self.start_ms > 20000:
            self.fail('prewarm or recognition timed out')
        if self.ready and not self.idle1 and stamp - self.samples[-1][0] >= SAMPLE_INTERVAL_MS:
            self.samples.append(self.tree.sample(refresh=self.settled is None))
        if self.settled:
            elapsed = stamp - self.settled['settledWallMs']
            if not self.idle1 and elapsed >= 1000:
                self.idle1 = self.tree.sample(force_refresh=True)
            if not self.idle_end and elapsed >= self.idle_seconds * 1000:
                self.idle_end = self.idle1 if self.idle_seconds == 1 else self.tree.sample(force_refresh=True)
            if elapsed > self.idle_seconds * 1000 + 5000:
                self.fail('could not close worker')
        if self.idle_end and allow_finish and not self.finish_sent:
            self.send('finish')
            self.finish_sent = True
        return False

    def row(self):
        def measure(point):
            stamp, counters = point
            _, private, _, peak, exited = next(row for row in counters if row[0] == self.ready['pid'])
            assert not exited
            return {'afterMs': stamp - self.settled['settledWallMs'], 'helperPrivateMiB': private / MIB,
                    'helperOsPeakMiB': peak / MIB, 'treePrivateMiB': tree_private(point),
                    'treeCpuMs': tree_cpu(point) - tree_cpu(self.samples[0])}

        return {'variant': self.variant, 'pair': self.pair, 'scenario': self.scenario,
                'ready': self.ready, 'settled': self.settled, 'wire': self.evidence,
                'rootPid': self.child.pid, 'observedProcesses': self.tree.names,
                'rejectedStaleParents': self.tree.stale_parents,
                'samples': self.samples, 'idleEndSample': self.idle_end, 'idle1Sample': self.idle1,
                'at1s': measure(self.idle1), 'atEnd': measure(self.idle_end),
                'sampledTreePeakMiB': max(map(tree_private, [*self.samples, self.idle1]))}

    def close(self):
        if self.child.poll() is None:
            self.child.kill()
            self.child.wait(timeout=5)
        self.tree.close()


def percentiles(values):
    return {f'p{rank}': sorted(values)[math.ceil(len(values) * rank / 100) - 1] for rank in (50, 95)}


def exclude_unrelated_samples(rows, exclusions):
    corrected = rows.copy()
    for item in exclusions:
        index, row = next((index, row) for index, row in enumerate(corrected)
                          if all(row[key] == item[key] for key in ('pair', 'variant', 'scenario', 'rootPid')))
        assert row['observedProcesses'][str(item['pid'])] == item['name']
        assert item['pid'] not in (row['rootPid'], row['ready']['pid'])
        assert item['createdWallMs'] < item['workerProfileCreatedWallMs'] <= row['samples'][0][0]
        assert item['firstSampleWallMs'] == row['samples'][0][0]

        def without_pid(point):
            return [point[0], [counter for counter in point[1] if counter[0] != item['pid']]]

        samples = [without_pid(point) for point in row['samples']]
        idle1 = without_pid(row['idle1Sample'])
        idle_end = without_pid(row['idleEndSample'])
        processes = row['observedProcesses'].copy()
        del processes[str(item['pid'])]
        corrected[index] = {**row, 'observedProcesses': processes,
                            'sampledTreePeakMiB': max(map(tree_private, [*samples, idle1]))}
        for key, point in (('at1s', idle1), ('atEnd', idle_end)):
            corrected[index][key] = {**row[key], 'treePrivateMiB': tree_private(point),
                                     'treeCpuMs': tree_cpu(point) - tree_cpu(samples[0])}
    return corrected


def summarize(rows, scenarios, repeats):
    summary = {}
    for scenario in scenarios:
        runs = [row for row in rows if row['scenario'] == scenario and row['pair'] >= 0]
        variants = {name: [row for row in runs if row['variant'] == name] for name in ('baseline', 'candidate')}
        baseline, candidate = variants.values()
        assert len(baseline) == len(candidate) == repeats
        for left, right in zip(sorted(baseline, key=lambda row: row['pair']), sorted(candidate, key=lambda row: row['pair'])):
            def content(row):
                return {call['label']: call['content'] for call in row['settled']['calls']}

            assert content(left) == content(right), f'Output mismatch {scenario}, pair {left["pair"]}'
            for field in ('persisted', 'cancelled'):
                assert left['settled'][field] == right['settled'][field], (scenario, field, left['pair'])
        outcome = {}
        for name, trials in variants.items():
            groups = {}
            for row in trials:
                for call in row['settled']['calls']:
                    groups.setdefault(call['label'], []).append(call['elapsedMs'])
                if row['settled'].get('history'):
                    history = row['settled']['history']
                    groups.setdefault('history-enqueue-to-write', []).append(history['settledAt'] - history['startedAt'])
                groups.setdefault('batch', []).append(row['settled']['elapsedMs'])
            outcome[name] = {'n': len(trials), 'latencyMs': {key: percentiles(value) for key, value in groups.items()},
                             'prewarmMs': percentiles([r['ready']['prewarmMs'] for r in trials]),
                             'treePeakMedianMiB': statistics.median(r['sampledTreePeakMiB'] for r in trials)}
            for sample in ('at1s', 'atEnd'):
                outcome[name][sample] = {key: statistics.median(r[sample][key] for r in trials)
                                         for key in trials[0][sample]}
                outcome[name][sample]['helperPrivateMaxMiB'] = max(r[sample]['helperPrivateMiB'] for r in trials)
            if trials[0]['wire']['reclaim']:
                outcome[name]['reclaimMs'] = percentiles([
                    r['wire']['reclaim'][0]['ackAt'] - r['wire']['reclaim'][0]['sentAt'] for r in trials
                ])
            if 'arrival' in trials[0]['settled']:
                outcome[name]['smallArrivalAfterLargeMs'] = percentiles([
                    r['settled']['arrival']['at'] - r['settled']['precedingLargeEnd'] for r in trials
                ])
        a, b = outcome['baseline'], outcome['candidate']
        outcome['deltaP95Percent'] = {key: (b['latencyMs'][key]['p95'] / a['latencyMs'][key]['p95'] - 1) * 100
                                      for key in a['latencyMs']}
        outcome['deltaTreePeakPercent'] = (b['treePeakMedianMiB'] / a['treePeakMedianMiB'] - 1) * 100
        summary[scenario] = outcome
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--baseline-revision', default='HEAD')
    parser.add_argument('--baseline-exe', type=Path)
    parser.add_argument('--candidate-exe', type=Path)
    parser.add_argument('--electron', type=Path, default=ROOT / 'node_modules/electron/dist/electron.exe')
    parser.add_argument('--quiet-ms', type=int, default=200, help='matching baseline small-image arrival after the large result')
    parser.add_argument('--repeats', type=int, default=20)
    parser.add_argument('--first-pair', type=int, default=0, help='start at this pair number when resuming a series')
    parser.add_argument('--idle-seconds', type=int, choices=(1, 30), default=30)
    parser.add_argument('--max-live', type=int, default=32, help='limit on isolated profiles including idle observation tails')
    parser.add_argument('--scenarios', nargs='+', choices=(*SCENARIOS, 'cancellation'), default=SCENARIOS)
    parser.add_argument('--out', type=Path, help='copy the full gzip JSON evidence to this path')
    parser.add_argument('--recompute', type=Path, help='recompute the summary of an archived raw JSON document')
    parser.add_argument('--exclude-processes', type=Path, help='exclude verified unrelated PIDs with archived creation times')
    args = parser.parse_args()
    if args.recompute:
        opener = gzip.open if args.recompute.suffix == '.gz' else open
        with opener(args.recompute, 'rt', encoding='utf-8') as stream:
            data = json.load(stream)
        manifest = data['manifest']
        exclusions = manifest.get('processAttributionExclusions', [])
        if args.exclude_processes:
            with args.exclude_processes.open(encoding='utf-8-sig') as stream:
                additional = json.load(stream)
                exclusions = [*exclusions, *(additional if isinstance(additional, list) else [additional])]
        rows = exclude_unrelated_samples(data['runs'], exclusions)
        print(json.dumps(summarize(rows, manifest['scenarios'], manifest['repeats']), indent=2))
        return
    if not args.baseline_exe or not args.candidate_exe or args.exclude_processes:
        parser.error('both executables are required for a run; exclusions apply only to recomputation')
    if args.repeats < 1 or args.max_live < 1:
        parser.error('repeats and max-live must be positive')

    work = ROOT / '.tmp-ocr-phase1' / ('bench-' + time.strftime('%Y%m%d-%H%M%S'))
    work.mkdir(parents=True)
    print(f'Evidence scratch path {work}', flush=True)
    baseline = work / 'baseline-source'
    baseline.mkdir()
    revision = subprocess.check_output(['git', 'rev-parse', args.baseline_revision], cwd=ROOT, text=True).strip()
    archived = subprocess.check_output(['git', 'archive', revision, 'main', 'shared'], cwd=ROOT)
    with tarfile.open(fileobj=io.BytesIO(archived)) as archive:
        archive.extractall(baseline, filter='data')
    candidate = work / 'candidate-source'
    for name in ('main', 'shared'):
        shutil.copytree(ROOT / name, candidate / name)
    models = ROOT / 'ocr/models/ppocr-v4-ch'
    fixture_path = work / 'fixtures'
    rows = []
    live = []
    args.electron = args.electron.resolve(strict=True)
    exes = {'baseline': args.baseline_exe.resolve(strict=True), 'candidate': args.candidate_exe.resolve(strict=True)}
    sources = {'baseline': baseline, 'candidate': candidate}
    manifest = {'baselineRevision': revision, 'os': platform.platform(), 'cpu': os.environ.get('PROCESSOR_IDENTIFIER'),
                'logicalCpus': os.cpu_count(), 'idleSeconds': args.idle_seconds, 'sampleTargetMs': SAMPLE_INTERVAL_MS,
                'treeRefreshTargetMs': TREE_REFRESH_MS, 'maxLive': args.max_live, 'repeats': args.repeats,
                'scenarios': args.scenarios, 'quietMs': args.quiet_ms, 'firstPair': args.first_pair,
                'fixtures': fixtures(fixture_path),
                'models': {path.name: file_hash(path) for path in models.iterdir() if path.is_file()},
                'electronSha256': file_hash(args.electron), 'python': platform.python_version(),
                'variants': {name: {'exe': file_hash(exe), 'dll': file_hash(exe.with_name('onnxruntime.dll')),
                                    'source': {path.relative_to(sources[name]).as_posix(): file_hash(path)
                                               for path in sorted(sources[name].rglob('*.js'))}}
                             for name, exe in exes.items()},
                'sampleColumns': ['wallTimeMs', ['pid', 'privateBytes', 'cpu100ns', 'osPeakCommitBytes', 'exited']]}
    assert manifest['variants']['baseline']['dll'] == manifest['variants']['candidate']['dll']
    (work / 'manifest.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')

    with (work / 'results.jsonl').open('w', encoding='utf-8') as journal:
        def tick(condition):
            while not condition():
                allow_finish = all(trial.settled is not None for trial in live)
                for trial in live[:]:
                    if trial.advance(allow_finish):
                        row = trial.row()
                        rows.append(row)
                        journal.write(json.dumps(row, ensure_ascii=False, separators=(',', ':')) + '\n')
                        journal.flush()
                        trial.close()
                        live.remove(trial)
                time.sleep(0.003)

        def launch(pair, name, scenario, idle):
            # Finish expired profiles between measured workloads. Their idle
            # samples are collected on time even when another workload is active.
            tick(lambda: len(live) < args.max_live and not any(trial.idle_end for trial in live))
            config = {'source': str(sources[name]), 'exe': str(exes[name]), 'models': str(models),
                      'fixtures': str(fixture_path), 'baselineArrivalMs': args.quiet_ms}
            trial = Trial(config, args.electron, pair, name, scenario, work, idle)
            live.append(trial)
            tick(lambda: trial.settled is not None)

        try:
            for name in ('baseline', 'candidate'):
                launch(-1, name, 'active-4k', 1)
            tick(lambda: not live)
            for pair in range(args.first_pair, args.first_pair + args.repeats):
                order = ('baseline', 'candidate') if pair % 2 == 0 else ('candidate', 'baseline')
                offset = pair % len(args.scenarios)
                for scenario in (*args.scenarios[offset:], *args.scenarios[:offset]):
                    for name in order:
                        launch(pair, name, scenario, args.idle_seconds)
                print(f'Pair {pair + 1}/{args.first_pair + args.repeats} submitted ({len(rows)} samples final, {len(live)} in idle observation)', flush=True)
            tick(lambda: not live)
        finally:
            for trial in live:
                trial.close()

    summary = summarize(rows, args.scenarios, args.repeats)
    (work / 'summary.json').write_text(json.dumps(summary, indent=2), encoding='utf-8')
    archive = work / 'raw.json.gz'
    with gzip.open(archive, 'wt', encoding='utf-8') as result:
        json.dump({'manifest': manifest, 'summary': summary, 'runs': rows}, result, ensure_ascii=False, separators=(',', ':'))
    if args.out:
        shutil.copyfile(archive, args.out)
    print(json.dumps(summary, indent=2), flush=True)


if __name__ == '__main__':
    main()
