/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'This test runs only in GitHub Actions');
assert.equal(process.platform, 'darwin');
assert.equal(process.arch, 'arm64');
const [bundlePath, startupLog] = process.argv.slice(2);
assert(bundlePath && startupLog, 'Usage: verify-packaged-macos.mjs Feishin.app startup.log');
const bundle = await realpath(bundlePath);
const work = await mkdtemp(join(process.env.RUNNER_TEMP, 'feishin-regression-'));
const profile = join(work, 'profile');
const fixturePaths = ['first.mp3', 'second.flac'].map((name) => join(work, name));
const coverPath = join(work, 'cover.png');
const ffmpeg = (...args) =>
    execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args], {
        stdio: 'inherit',
        timeout: 15000,
    });

async function rendererSocket() {
    const port = Number(
        (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0],
    );
    assert(Number.isInteger(port) && port > 0 && port < 65536);
    const origin = `http://127.0.0.1:${port}`;
    const response = await fetch(`${origin}/json/list`, { signal: AbortSignal.timeout(1000) });
    assert(response.ok);
    const rendererUrl = pathToFileURL(
        join(bundle, 'Contents/Resources/app.asar/out/renderer/'),
    ).href;
    const pages = await response.json();
    const page = pages.find(
        (candidate) => candidate.type === 'page' && candidate.url.startsWith(rendererUrl),
    );
    if (!page) return null;
    // Use our loopback endpoint even if the diagnostics response reports another host.
    const endpoint = new URL(page.webSocketDebuggerUrl);
    assert.match(endpoint.pathname, /^\/devtools\/page\/[A-Z0-9]+$/i);
    const socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint.pathname}`);
    try {
        await once(socket, 'open', { signal: AbortSignal.timeout(2000) });
        return socket;
    } catch (error) {
        socket.close();
        throw error;
    }
}

async function waitFor(label, probe, timeout = 15000) {
    const deadline = Date.now() + timeout;
    let lastError;
    do {
        try {
            const value = await probe();
            if (value) return value;
        } catch (error) {
            lastError = error;
        }
        await delay(150);
    } while (Date.now() < deadline);
    throw new Error(`Timed out: ${label}`, { cause: lastError });
}

let commandId = 0;
function devTools(socket, method, params) {
    const id = ++commandId;
    return new Promise((resolveCommand, rejectCommand) => {
        const cleanup = () => {
            clearTimeout(timeout);
            socket.removeEventListener('message', receive);
        };
        const receive = ({ data: message }) => {
            const reply = JSON.parse(message);
            if (reply.id !== id) return;
            cleanup();
            if (reply.error) rejectCommand(new Error(`${method}: ${reply.error.message}`));
            else resolveCommand(reply.result);
        };
        const timeout = setTimeout(() => {
            cleanup();
            rejectCommand(new Error(`DevTools command timed out: ${method}`));
        }, 10000);
        socket.addEventListener('message', receive);
        socket.send(JSON.stringify({ id, method, params }));
    });
}

async function evaluate(socket, action, ...args) {
    const { exceptionDetails, result } = await devTools(socket, 'Runtime.evaluate', {
        awaitPromise: true,
        expression: `(${action.toString()})(...${JSON.stringify(args)})`,
        returnByValue: true,
    });
    if (exceptionDetails)
        throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
}

const title = 'CI edited title';
const artists = ['CI artist one', 'CI artist two'];
const lyrics = 'CI embedded lyrics';

async function mpvProperty(appPid, property) {
    const socket = createConnection(`/tmp/node-mpv-${appPid}.sock`);
    socket.setTimeout(1500, () => socket.destroy(new Error('MPV IPC timed out')));
    const lines = createInterface({ input: socket });
    try {
        await once(socket, 'connect');
        socket.write(`${JSON.stringify({ command: ['get_property', property], request_id: 1 })}\n`);
        for await (const line of lines) {
            const reply = JSON.parse(line);
            if (reply.request_id === 1) return reply.error === 'success' ? reply.data : undefined;
        }
        throw new Error('MPV IPC closed');
    } finally {
        lines.close();
        socket.destroy();
    }
}

// Fixture audio is small enough to keep in memory. Support byte ranges so MPV can seek.
function serveAudio(response, bytes, range) {
    if (!bytes) {
        response.writeHead(404).end();
        return;
    }
    if (!range) {
        response
            .writeHead(200, { 'Accept-Ranges': 'bytes', 'Content-Length': bytes.length })
            .end(bytes);
        return;
    }
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = match ? Number(match[1]) : bytes.length;
    const end = match?.[2] ? Math.min(Number(match[2]), bytes.length - 1) : bytes.length - 1;
    if (start > end) {
        response.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` }).end();
        return;
    }
    response
        .writeHead(206, {
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
        })
        .end(bytes.subarray(start, end + 1));
}

async function verifyMpv(socket, appPid, streams) {
    const initialize = await evaluate(socket, () =>
        window.api.mpvPlayer.initialize({ extraParameters: ['--audio-device=null/default'] }),
    );
    assert.equal(initialize.success, true, JSON.stringify(initialize));
    const property = (name) => mpvProperty(appPid, name);
    const time = () => property('time-pos');
    await evaluate(
        socket,
        (urls) => window.api.mpvPlayer.setQueue(urls[0], urls[1], false),
        streams,
    );
    const playing = await waitFor('MP3 playback', async () => {
        if ((await property('audio-codec-name')) !== 'mp3') return null;
        const position = await time();
        return position > 0.3 ? position : null;
    });
    assert.equal(await property('current-ao'), 'null');
    await waitFor('MP3 progress', async () => (await time()) > playing + 0.5);
    await evaluate(socket, () => window.api.mpvPlayer.next());
    await waitFor(
        'next track is FLAC',
        async () => (await property('audio-codec-name')) === 'flac',
    );
    const next = await waitFor('FLAC begins playing', async () => {
        const position = await time();
        return position > 0.3 && position < 8 ? position : null;
    });
    await evaluate(socket, () => window.api.mpvPlayer.seekTo(15));
    const sought = await waitFor('seek to 15 seconds', async () => {
        const position = await time();
        return position >= 14.5 && position < 19 ? position : null;
    });
    await waitFor('FLAC progress after seek', async () => (await time()) > sought + 0.5);
    await evaluate(socket, () => window.api.mpvPlayer.pause());
    await waitFor('MPV paused', async () => (await property('pause')) === true);
    console.log(
        `PASS: MPV streamed MP3, switched to FLAC at ${next.toFixed(2)}s, sought to ${sought.toFixed(2)}s, advanced and paused`,
    );
}

async function verifyTags(socket, file, cover) {
    await waitFor('select audio fixture', async () => {
        // A Runtime object stays tied to the input without a separate DOM node-map lookup.
        const { result } = await devTools(socket, 'Runtime.evaluate', {
            expression: `(() => {
                document.querySelector('#ci-media')?.remove();
                const input = document.createElement('input');
                input.id = 'ci-media';
                input.type = 'file';
                document.body.append(input);
                return input;
            })()`,
            returnByValue: false,
        });
        assert(result.objectId, 'Audio fixture input was not created');
        try {
            await devTools(socket, 'DOM.setFileInputFiles', {
                files: [file],
                objectId: result.objectId,
            });
        } finally {
            await devTools(socket, 'Runtime.releaseObject', { objectId: result.objectId });
        }
        return true;
    });
    const { after, artwork, before, mimeType } = await evaluate(
        socket,
        async (edits, artworkBase64) => {
            const { files, utils } = window.api;
            const media = document.querySelector('#ci-media').files[0];
            const grant = await files.authorizeDroppedFiles([media], 'audio');
            if (!grant) throw new Error('Fixture file grant refused');
            try {
                const initial = await utils.readSongMetadataBatch(grant.grantId);
                if (!initial.success) throw new Error(`Read failed: ${initial.error}`);
                const write = await utils.writeSongTagsBatch(
                    grant.grantId,
                    grant.paths,
                    edits,
                    [],
                    {
                        bytes: Uint8Array.from(atob(artworkBase64), (byte) => byte.charCodeAt(0)),
                        mimeType: 'image/png',
                        type: 'set',
                    },
                );
                if (!write.success)
                    throw new Error(`Write failed: ${JSON.stringify(write.failedFiles)}`);
                // Each read opens the audio file again in the application's main process.
                const reopened = await utils.readSongMetadataBatch(grant.grantId);
                if (!reopened.success) throw new Error(`Reopen failed: ${reopened.error}`);
                return {
                    after: Object.values(reopened.fileTags)[0],
                    artwork: reopened.artworkData,
                    before: Object.values(initial.fileTags)[0],
                    mimeType: reopened.artworkMimeType,
                };
            } finally {
                await files.releaseGrant(grant.grantId);
            }
        },
        { artist: artists, lyrics, title },
        cover,
    );
    assert.equal(before.title, 'CI original title');
    assert.equal(before.album, 'CI preserved album');
    assert.deepEqual(after, { ...before, artist: artists, lyrics, title });
    assert.equal(mimeType, 'image/png');
    assert.equal(artwork, cover);
    ffmpeg('-xerror', '-i', file, '-map', '0:a:0', '-f', 'null', '-');
    console.log(
        `PASS: ${file.split('/').at(-1)} tag and cover round trip, unchanged tags, audio decode`,
    );
}

let app;
let server;
let socket;
try {
    for (const [index, file] of fixturePaths.entries()) {
        ffmpeg(
            '-f',
            'lavfi',
            '-i',
            `sine=frequency=${440 + 100 * index}:duration=${30 + 5 * index}`,
            '-metadata',
            'title=CI original title',
            '-metadata',
            'album=CI preserved album',
            '-c:a',
            index ? 'flac' : 'libmp3lame',
            file,
        );
    }
    ffmpeg('-f', 'lavfi', '-i', 'color=blue:s=32x32', '-frames:v', '1', '-threads', '1', coverPath);
    const cover = await readFile(coverPath, 'base64');
    const tracks = new Map();
    for (const [index, file] of fixturePaths.entries()) {
        tracks.set(`/${index}`, await readFile(file));
    }
    server = createServer((request, response) =>
        serveAudio(response, tracks.get(request.url), request.headers.range),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    const output = openSync(startupLog, 'w');
    try {
        app = spawn(
            join(bundle, 'Contents/MacOS/Feishin'),
            [
                `--user-data-dir=${profile}`,
                '--remote-debugging-address=127.0.0.1',
                '--remote-debugging-port=0',
            ],
            { stdio: ['ignore', output, output] },
        );
        await once(app, 'spawn');
    } finally {
        closeSync(output);
    }
    socket = await waitFor('packaged Electron renderer', rendererSocket, 30000);
    await waitFor('preload API and window', () =>
        evaluate(socket, () =>
            Boolean(
                document.readyState === 'complete' &&
                document.querySelector('#root > :not(script):not(style)') &&
                window.api?.files &&
                window.api?.mpvPlayer,
            ),
        ),
    );
    console.log('PASS: startup from original DMG with a fresh profile');

    for (const file of fixturePaths) {
        await verifyTags(socket, file, cover);
    }
    await verifyMpv(
        socket,
        app.pid,
        [0, 1].map((index) => `http://127.0.0.1:${port}/${index}`),
    );
} finally {
    socket?.close();
    if (app?.pid && app.exitCode === null && app.signalCode === null) {
        app.kill('SIGTERM');
        try {
            await once(app, 'exit', { signal: AbortSignal.timeout(6000) });
        } catch {
            app.kill('SIGKILL');
        }
    }
    if (server?.listening) {
        server.close();
        server.closeAllConnections();
    }
    await rm(work, { force: true, recursive: true });
}
