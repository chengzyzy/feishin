import assert from 'node:assert/strict';
import test from 'node:test';

import { checkPackagedReport } from '../check-packaged-report.mjs';

test('D1: missing, failed or timed out checks block the packaged release', () => {
    const evidence = [
        'startup',
        'first.mp3',
        'second.flac',
        'MPV',
        'session',
        'paused',
        'resume',
    ].map((name) => 'PASS: ' + name + ' checked');
    assert.doesNotThrow(() => checkPackagedReport(evidence.join('\n')));
    for (const marker of evidence) {
        for (const replacement of ['', 'FAIL', 'TIMEOUT']) {
            assert.throws(() =>
                checkPackagedReport(
                    evidence.join('\n').replace(marker, marker.replace('PASS', replacement)),
                ),
            );
        }
    }
});
