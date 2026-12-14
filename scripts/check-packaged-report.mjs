/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

export function checkPackagedReport(log) {
    const lines = log.split(/\r?\n/);
    for (const check of [
        'startup',
        'first.mp3',
        'second.flac',
        'MPV',
        'session',
        'paused',
        'resume',
    ]) {
        assert.equal(
            lines.filter((line) => line.startsWith('PASS: ' + check + ' ')).length,
            1,
            'Missing or duplicate packaged check: ' + check,
        );
    }
}

if (import.meta.main) checkPackagedReport(readFileSync(process.argv[2], 'utf8'));
