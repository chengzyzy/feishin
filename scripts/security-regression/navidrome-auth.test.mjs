/* eslint-disable @typescript-eslint/explicit-function-return-type */
import axios from 'axios';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileFunction } from 'node:vm';
import ts from 'typescript';

const script = (name) =>
    compileFunction(
        ts.transpileModule(
            readFileSync(new URL('../../src/renderer/' + name + '.ts', import.meta.url), 'utf8'),
            {
                compilerOptions: {
                    esModuleInterop: true,
                    module: ts.ModuleKind.CommonJS,
                    target: ts.ScriptTarget.ES2022,
                },
            },
        ).outputText,
        ['exports', 'require', 'window'],
    );

const compile = script('api/navidrome/session');
const initial = {
    credential: 'first',
    id: 'a',
    ndCredential: 'old',
    savePassword: true,
    type: 'navidrome',
    url: 'https://example.invalid',
    username: 'fixture',
};
const reject = (status) =>
    Promise.reject(new axios.AxiosError('mock', 'ERR_BAD_RESPONSE', {}, null, { status }));
const ok = (body = {}, headers = {}) => ({ data: body, headers, status: 200 });
const login = () => ok({ subsonicSalt: 'salt', subsonicToken: 'ss', token: 'new' });

function fixture(post = login, server = initial) {
    const calls = { delete: 0, login: 0, notices: 0 };
    const state = { currentServer: server, serverList: { a: server } };
    const subscribers = new Set();
    const publish = (currentServer) => {
        const prev = { ...state };
        state.currentServer = currentServer;
        for (const fn of subscribers) fn(state, prev);
    };
    state.actions = {
        setCurrentServer: publish,
        updateServer(id, patch) {
            state.serverList[id] = { ...state.serverList[id], ...patch };
            if (state.currentServer?.id === id) publish(state.serverList[id]);
        },
    };
    const api = {};
    const st = { useAuthStore: { getState: () => state, subscribe: (fn) => subscribers.add(fn) } };
    const imports = {
        '/@/i18n/i18n': { t: (k) => k },
        '/@/renderer/store/auth.store': st,
        '/@/renderer/utils/logger': { logger: { warn: () => undefined } },
        '/@/shared/components/toast/toast': { toast: { error: () => calls.notices++ } },
        '/@/shared/types/domain-types': { ServerType: { NAVIDROME: 'navidrome' } },
        axios: {
            isAxiosError: axios.isAxiosError,
            post: async () => {
                calls.login++;
                return post();
            },
        },
        'is-electron': () => true,
    };
    compile(
        api,
        (k) => {
            assert.ok(imports[k], k);
            return imports[k];
        },
        {
            api: {
                localSettings: {
                    passwordGet: async () => 'test',
                    passwordRemove: () => calls.delete++,
                },
            },
        },
    );
    return {
        api,
        calls,
        publish,
        request: (send, kind = 'read') => api.requestNavidrome(server, send, kind),
        state,
    };
}

test('A1: native 401 and Subsonic 40 share one slow login, then retry with fresh credentials', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { calls, request, state } = fixture(
        () => new Promise((r) => setTimeout(() => r(login()), 8000)),
    );
    const pending = Promise.all([
        request((s) => (s.ndCredential === 'old' ? reject(401) : ok())),
        request((s) =>
            s.credential === 'first'
                ? ok({ 'subsonic-response': { error: { code: '40' } } })
                : ok(),
        ),
    ]);
    await new Promise(setImmediate);
    assert.equal(calls.login, 1);
    t.mock.timers.tick(8000);
    await pending;
    assert.equal(state.currentServer.ndCredential, 'new');
    assert.equal(state.currentServer.savePassword, true);
    assert.deepEqual(calls, { delete: 0, login: 1, notices: 0 });
});
test('A2: transient login failures, restricted resources and failed retries preserve settings', async () => {
    for (const status of [429, 502, 503, 504, undefined]) {
        const { calls, request, state } = fixture(() => reject(status));
        await assert.rejects(request(() => reject(401)));
        assert.equal(state.currentServer, initial);
        assert.equal(calls.delete, 0);
    }
    for (const status of [403, 404, 503, 401]) {
        const { calls, request, state } = fixture();
        let n = 0;
        await assert.rejects(request(() => reject(++n === 1 ? 401 : status)));
        assert.equal(n, 2);
        assert.equal(state.currentServer.ndCredential, 'new');
        assert.equal(calls.login, 1);
        assert.equal(calls.delete, 0);
    }
});
test('A2: no replay for writes, no login for cancellation or a forbidden resource', async () => {
    const { calls, request } = fixture();
    let writes = 0;
    await assert.rejects(
        request(() => {
            writes++;
            return reject(401);
        }, 'write'),
    );
    assert.equal(writes, 1);
    const before = calls.login;
    await assert.rejects(request(() => reject(403)));
    await assert.rejects(request(() => Promise.reject(new axios.CanceledError())));
    assert.equal(calls.login, before);
});
test('A3: only a rejected sign-in or missing saved password requires user input', async () => {
    for (const savePassword of [true, false]) {
        const { calls, request, state } = fixture(() => reject(401), { ...initial, savePassword });
        await Promise.allSettled([request(() => reject(401)), request(() => reject(401))]);
        assert.equal(calls.login, Number(savePassword));
        assert.equal(calls.notices, 1);
        assert.equal(state.currentServer, null);
        assert.equal(state.serverList.a.ndCredential, undefined);
    }
});
test('A4: stale successes, including a late token header, cannot change another session', async () => {
    for (const next of [null, { ...initial, id: 'b' }, initial]) {
        const { calls, publish, request, state } = fixture();
        const pending = Promise.withResolvers();
        const response = request(() => pending.promise);
        publish(null);
        publish(next);
        pending.resolve(ok({}, { 'x-nd-authorization': 'stale' }));
        await Promise.allSettled([response]);
        assert.equal(state.currentServer, next);
        assert.equal(calls.delete, 0);
    }
});
test('A4: logout cancels a delayed successful or rejected login', async () => {
    for (const accept of [true, false]) {
        const loginReply = Promise.withResolvers();
        const { calls, publish, request, state } = fixture(() => loginReply.promise);
        const response = request(() => reject(401));
        await new Promise(setImmediate);
        publish(null);
        publish({ ...initial, id: 'other' });
        loginReply.resolve(accept ? login() : reject(401));
        await assert.rejects(response);
        assert.equal(state.currentServer.id, 'other');
        assert.equal(state.serverList.a, initial);
        assert.equal(calls.notices, 0);
    }
});
