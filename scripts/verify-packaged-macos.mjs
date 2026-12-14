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

// 只绑定回环地址。测试流量按接口类型计数，日志中不输出 URL 或认证参数。
function navidromeFixture(tracks) {
    const counts = {
        current: 0,
        expired: 0,
        keepalive: 0,
        library: 0,
        login: 0,
        next: 0,
        ping: 0,
        user: 0,
    };
    const songs = ['mp3', 'flac'].map((suffix, i) => ({
        album: 'CI album',
        albumArtist: 'CI artist',
        albumArtistId: 'artist',
        albumId: 'album',
        artist: 'CI artist',
        artistId: 'artist',
        bitRate: 128,
        channels: 1,
        createdAt: '2025-01-01T00:00:00Z',
        discNumber: 1,
        duration: 30 + i * 5,
        genres: [],
        id: 'ci' + i,
        orderTitle: 'CI music ' + i,
        sampleRate: 44100,
        size: tracks.get('/' + i).length,
        suffix,
        title: 'CI music ' + i,
        trackNumber: i + 1,
        updatedAt: '2025-01-01T00:00:00Z',
    }));
    const serve = (request, response) => {
        const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1');
        response.setHeader('Access-Control-Allow-Origin', '*');
        response.setHeader(
            'Access-Control-Allow-Headers',
            'content-type,x-nd-authorization,authorization,range',
        );
        response.setHeader('Access-Control-Allow-Methods', 'POST,GET,OPTIONS');
        response.setHeader('Access-Control-Expose-Headers', 'X-Total-Count');
        if (request.method === 'OPTIONS') return response.writeHead(204).end();
        if (tracks.has(pathname))
            return serveAudio(response, tracks.get(pathname), request.headers.range);
        const json = (body, code = 200) =>
            response
                .writeHead(code, { 'Content-Type': 'application/json' })
                .end(JSON.stringify(body));
        if (pathname === '/auth/login' && request.method === 'POST') {
            counts.login++;
            let body = '';
            request.on('data', (chunk) => {
                body += chunk;
            });
            request.on('end', () => {
                try {
                    const login = JSON.parse(body);
                    if (login.username === 'ci' && login.password === 'synthetic') {
                        return json({
                            id: 'ci',
                            subsonicSalt: 'salt',
                            subsonicToken: 'fresh',
                            token: 'renewed',
                            username: 'ci',
                        });
                    }
                } catch {
                    return json({}, 400);
                }
                return json({}, 401);
            });
            return;
        }
        if (pathname.startsWith('/api/')) {
            if (pathname.startsWith('/api/keepalive/')) counts.keepalive++;
            if (request.headers['x-nd-authorization'] !== 'Bearer renewed') return json({}, 401);
            if (pathname === '/api/song') {
                counts.library++;
                response.setHeader('X-Total-Count', String(songs.length));
                return json(songs);
            }
            if (pathname.startsWith('/api/song/'))
                return json(songs.find((item) => pathname.endsWith('/' + item.id)));
            response.setHeader('X-Total-Count', '0');
            return json([]);
        }
        if (pathname === '/rest/stream.view') {
            const id = searchParams.get('id');
            if (searchParams.get('t') !== 'fresh' || !['ci0', 'ci1'].includes(id))
                return json({}, 401);
            counts[id === 'ci0' ? 'current' : 'next']++;
            return serveAudio(response, tracks.get('/' + id.slice(-1)), request.headers.range);
        }
        const reply = {
            serverVersion: '0.64.2',
            status: 'ok',
            type: 'navidrome',
            version: '1.16.1',
        };
        if (pathname === '/rest/getUser.view') {
            if (searchParams.get('t') !== 'fresh') {
                counts.expired++;
                return json({
                    'subsonic-response': {
                        ...reply,
                        error: { code: 40, message: 'Expired fixture' },
                        status: 'failed',
                    },
                });
            }
            counts.user++;
            reply.user = { adminRole: false, username: 'ci' };
        }
        if (pathname === '/rest/ping.view') counts.ping++;
        if (pathname === '/rest/getMusicFolders.view')
            reply.musicFolders = { musicFolder: [{ id: 1, name: 'CI' }] };
        if (pathname === '/rest/getCoverArt.view') return response.writeHead(404).end();
        return json({ 'subsonic-response': reply });
    };
    return { counts, serve };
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

async function verifyRecovery(socket, pid, port, counts) {
    // 预置过期的临时会话，登录、重试和曲库加载均由打包应用执行。
    const saved = await evaluate(
        socket,
        async (url) => {
            const server = {
                credential: 'u=ci&s=expired&t=expired',
                features: {},
                id: 'ci-server',
                name: 'CI',
                ndCredential: 'expired',
                savePassword: true,
                type: 'navidrome',
                url,
                userId: 'ci',
                username: 'ci',
            };
            if (!(await window.api.localSettings.passwordSet('synthetic', server.id))) return false;
            localStorage.setItem(
                'store_authentication',
                JSON.stringify({
                    state: {
                        currentServer: server,
                        deviceId: 'ci-device',
                        serverList: { [server.id]: server },
                    },
                    version: 2,
                }),
            );
            localStorage.setItem(
                'store_settings',
                JSON.stringify({
                    state: {
                        lyrics: { fetch: false },
                        playback: {
                            mpvAudioDeviceId: 'null/default',
                            scrobble: { enabled: false },
                            type: 'local',
                        },
                    },
                    version: 34,
                }),
            );
            history.replaceState(null, '', '#/library/songs');
            return true;
        },
        'http://127.0.0.1:' + port,
    );
    assert.equal(saved, true, 'Encrypted test storage unavailable');

    const library = async () => {
        const before = counts.user;
        await devTools(socket, 'Page.reload', { ignoreCache: true });
        await waitFor('Navidrome user check', () => counts.user > before, 30000);
        await waitFor(
            'packaged library and MPV',
            () =>
                evaluate(socket, () => {
                    if (location.hash !== '#/library/songs') location.hash = '/library/songs';
                    return (
                        !!document.querySelector('#mpv-player-engine') &&
                        Array.from(document.querySelectorAll('[data-row-index]')).some((cell) =>
                            cell.textContent.includes('CI music 0'),
                        )
                    );
                }),
            30000,
        );
        await waitFor('MPV running', () =>
            evaluate(socket, () => window.api.mpvPlayer.isRunning()),
        );
    };
    await library();
    await library();
    assert.equal(counts.expired, 1);
    assert.equal(counts.login, 1);
    assert.ok(counts.library >= 2);
    assert.equal(
        await evaluate(
            socket,
            async () => (await window.api.localSettings.passwordGet('ci-server')) === 'synthetic',
        ),
        true,
    );
    console.log(
        'PASS: session recovered via Subsonic 40 and one login, encrypted password retained on renderer reload',
    );

    const prop = (name) => mpvProperty(pid, name);
    const time = () => prop('time-pos');
    const toggle = async (state) => {
        const selector = 'button.player-state-' + state + ':not(:disabled)';
        await waitFor('visible player control ' + state, () =>
            evaluate(
                socket,
                (css) => {
                    const button = Array.from(document.querySelectorAll(css)).find(
                        (el) => el.getClientRects().length,
                    );
                    if (!button) return false;
                    button.click();
                    return true;
                },
                selector,
            ),
        );
    };
    const reconnect = () =>
        evaluate(socket, () => {
            window.dispatchEvent(new Event('offline'));
            window.dispatchEvent(new Event('online'));
            window.dispatchEvent(new Event('online'));
        });
    await evaluate(socket, () => {
        const cell = Array.from(document.querySelectorAll('[data-row-index]')).find((el) =>
            el.textContent.includes('CI music 0'),
        );
        cell.click();
        cell.click();
    });
    await waitFor(
        'play via song table',
        async () => counts.current > 0 && (await prop('pause')) === false && (await time()) > 0.5,
    );
    assert.equal(await prop('current-ao'), 'null');
    assert.equal(await prop('audio-codec-name'), 'mp3');
    // 只用 seek 安排测试起点。之后所有加载和恢复都必须由应用自行触发。
    await evaluate(socket, () => window.api.mpvPlayer.seekTo(15));
    await waitFor('pause fixture at 15 seconds', async () => (await time()) >= 14.5);
    await delay(600);
    await toggle('playing');
    await waitFor('paused via app', async () => (await prop('pause')) === true);
    await delay(400);
    const paused = await time();
    assert.ok(Math.abs(paused - 15) < 2);
    const before = { ...counts };
    await reconnect();
    await reconnect();
    await delay(1200);
    assert.equal(await prop('pause'), true);
    assert.ok(Math.abs((await time()) - paused) < 0.2);
    for (const key of ['current', 'next', 'login', 'keepalive', 'user', 'ping'])
        assert.equal(counts[key], before[key], key);
    console.log(
        'PASS: paused reconnect did not log in, probe or load streams at ' +
            paused.toFixed(2) +
            's',
    );
    const verifyPosition = async (start, previous) => {
        const first = await waitFor('same track resumed', async () => {
            if (
                counts.current <= previous ||
                (await prop('pause')) !== false ||
                (await prop('audio-codec-name')) !== 'mp3'
            )
                return null;
            const at = await time();
            return at > 0 ? at : null;
        });
        assert.ok(
            Math.abs(first - start) <= 2,
            'Expected ' + start + 's, resumed at ' + first + 's',
        );
        await waitFor('resumed progress', async () => (await time()) >= first + 1, 5000);
        return first;
    };
    await toggle('paused');
    const manual = await verifyPosition(paused, before.current);
    const playing = await time();
    const previous = counts.current;
    await reconnect();
    const automatic = await verifyPosition(playing, previous);
    assert.equal(counts.login, 1);
    assert.equal(counts.keepalive, 0);
    console.log(
        'PASS: resume via app UI and simulated reconnect at ' +
            manual.toFixed(2) +
            's and ' +
            automatic.toFixed(2) +
            's, advanced >1s, requests ' +
            JSON.stringify(counts),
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
    const fixture = navidromeFixture(tracks);
    server = createServer(fixture.serve);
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
    await evaluate(socket, () => window.api.mpvPlayer.quit());
    await verifyRecovery(socket, app.pid, port, fixture.counts).catch((error) => {
        console.error('Navidrome request counts', fixture.counts);
        throw error;
    });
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
