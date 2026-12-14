/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createPlaybackRecovery } from '../../src/renderer/features/player/audio-player/engine/playback-recovery.ts';

const fixture = (status) => {
    let snapshot = { position: 15, server: 'n', status, track: 'a' };
    const pending = Promise.withResolvers();
    const calls = [];
    const recovery = createPlaybackRecovery({
        pause: () => calls.push('pause'),
        play: () => calls.push('play'),
        prepare: async (position, active) => {
            calls.push(position);
            const ready = await pending.promise;
            return ready && active();
        },
        read: () => snapshot,
    });
    return {
        calls,
        change: (patch) => {
            snapshot = patch && { ...snapshot, ...patch };
            recovery.changed();
        },
        pending,
        recovery,
    };
};
test('C1: repeated wake and reconnect while paused defer loading until user play', async () => {
    const { calls, change, pending, recovery } = fixture('paused');
    recovery.interrupted();
    recovery.reconnect();
    recovery.reconnect();
    assert.deepEqual(calls, []);
    change({ status: 'playing' });
    pending.resolve(true);
    await new Promise(setImmediate);
    assert.deepEqual(calls, [15, 'play']);
    const stopped = fixture('stopped');
    stopped.recovery.reconnect();
    assert.deepEqual(stopped.calls, []);
});
test('C2: offline and wake share one recovery and the last position', async () => {
    const { calls, change, pending, recovery } = fixture('playing');
    recovery.interrupted();
    change({ position: 0 });
    assert.deepEqual(calls, []);
    recovery.reconnect();
    recovery.reconnect();
    pending.resolve(true);
    await new Promise(setImmediate);
    recovery.reconnect();
    assert.deepEqual(calls, [15, 'play']);
});
test('C3: a stale or failed preparation cannot start the old song', async () => {
    for (const patch of [
        { status: 'paused' },
        { status: 'stopped' },
        { track: 'b' },
        { server: 'm' },
        null,
    ]) {
        const { calls, change, pending, recovery } = fixture('playing');
        recovery.reconnect();
        change(patch);
        pending.resolve(true);
        await new Promise(setImmediate);
        assert.deepEqual(calls, [15]);
    }
    const { calls, pending, recovery } = fixture('playing');
    recovery.reconnect();
    pending.resolve(false);
    await new Promise(setImmediate);
    assert.deepEqual(calls, [15, 'pause']);
});
