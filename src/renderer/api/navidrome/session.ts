import axios, { AxiosResponse, isAxiosError } from 'axios';
import isElectron from 'is-electron';

import i18n from '/@/i18n/i18n';
import { useAuthStore } from '/@/renderer/store/auth.store';
import { logger } from '/@/renderer/utils/logger';
import { getServerUrl } from '/@/renderer/utils/normalize-server-url';
import { toast } from '/@/shared/components/toast/toast';
import { ServerListItemWithCredential, ServerType } from '/@/shared/types/domain-types';

type Server = ServerListItemWithCredential;
type Session = {
    lastAttempt?: number;
    lastProgress?: { at: number; track: string };
    login?: Promise<Server>;
    renewedAt: number;
};

// 仅用本地序号区分流地址缓存，不把认证参数放进查询键。
let streamRevision = 0;
export const getStreamRevision = () => streamRevision;

const settings = isElectron() ? window.api.localSettings : null;
let session: Session = { renewedAt: Date.now() };

// 切到别的账号再切回来，也不能让上一次登录的异步结果生效。
useAuthStore.subscribe(({ currentServer: next }, { currentServer: prev }) => {
    if (next?.credential !== prev?.credential) streamRevision++;
    if (
        next?.id !== prev?.id ||
        next?.url !== prev?.url ||
        next?.username !== prev?.username ||
        next?.remoteUrl !== prev?.remoteUrl ||
        next?.preferRemoteUrl !== prev?.preferRemoteUrl ||
        next?.savePassword !== prev?.savePassword ||
        next?.type !== prev?.type
    ) {
        session = { renewedAt: Date.now() };
    }
});

export class NavidromeRequestError extends Error {
    readonly status?: number;
    constructor(status?: number) {
        super(i18n.t(status === 401 ? 'error.sessionExpiredError' : 'error.networkError'));
        this.status = status;
    }
}

export async function requestNavidrome(
    server: Server,
    send: (current: Server) => Promise<AxiosResponse>,
    operation: 'read' | 'write',
    signal?: AbortSignal,
): Promise<AxiosResponse> {
    const started = session;
    const active = useAuthStore.getState().currentServer;
    // 非当前服务器的后台查询没有权限切换登录或替换当前凭据。
    if (active?.id !== server.id) {
        const stored = useAuthStore.getState().serverList[server.id];
        if (!stored?.credential || stored.credential !== server.credential)
            throw new NavidromeRequestError();
        return send(server);
    }
    let current = activeServer(server, started);
    if (started.login) current = await started.login;
    for (let attempt = 0; attempt < 2; attempt++) {
        signal?.throwIfAborted();
        activeServer(server, started);
        let reply: AxiosResponse | undefined;
        try {
            reply = await send(current);
        } catch (error) {
            if (
                operation === 'read' &&
                signal &&
                !attempt &&
                isAxiosError(error) &&
                error.code === 'ERR_NETWORK' &&
                window.navigator?.onLine === false
            ) {
                await waitForReconnect(signal);
                current = activeServer(server, started);
                continue;
            }
            if (!isAxiosError(error) || error.response?.status !== 401) {
                if (
                    attempt ||
                    operation === 'write' ||
                    (isAxiosError(error) && [403, 429].includes(error.response?.status ?? 0))
                )
                    throw new NavidromeRequestError(
                        isAxiosError(error) ? error.response?.status : undefined,
                    );
                throw error;
            }
        }
        const latest = activeServer(server, started);
        if (reply && Number(reply.data?.['subsonic-response']?.error?.code) !== 40) {
            acceptRenewal(reply, current, latest, started);
            return reply;
        }
        if (attempt) throw new NavidromeRequestError(401);
        signal?.throwIfAborted();
        if (
            latest.credential !== current.credential ||
            latest.ndCredential !== current.ndCredential
        ) {
            current = latest;
        } else {
            started.login ??= signIn(latest, started).finally(() => {
                started.login = undefined;
            });
            current = await started.login;
        }
        // Subsonic 的写操作也可能使用 GET，不能仅根据 HTTP 方法重放。
        if (operation === 'write') throw new NavidromeRequestError(401);
    }
    throw new NavidromeRequestError(401);
}

function acceptRenewal(reply: AxiosResponse, current: Server, latest: Server, started: Session) {
    const header = reply.headers['x-nd-authorization'];
    if (
        typeof header === 'string' &&
        header &&
        latest.ndCredential === current.ndCredential &&
        latest.credential === current.credential
    ) {
        useAuthStore.getState().actions.updateServer(current.id, { ndCredential: header });
        started.renewedAt = Date.now();
    }
}

function waitForReconnect(signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        signal.throwIfAborted();
        function online() {
            signal.removeEventListener('abort', cancel);
            resolve();
        }
        function cancel() {
            window.removeEventListener('online', online);
            reject(new NavidromeRequestError());
        }
        signal.addEventListener('abort', cancel, { once: true });
        window.addEventListener('online', online, { once: true });
    });
}

const KEEPALIVE_INTERVAL = 30 * 60 * 1000;

// 只根据连续的播放进度续期，不启动后台定时器，也不发送曲名和位置。
export async function playbackProgress(serverId: string, track: string, delta: number) {
    const current = useAuthStore.getState().currentServer;
    if (current?.type !== ServerType.NAVIDROME || current.id !== serverId || !current.ndCredential)
        return;

    const started = session;
    const now = Date.now();
    const previous = started.lastProgress;
    started.lastProgress = delta > 0 && delta <= 3 ? { at: now, track } : undefined;
    if (
        !started.lastProgress ||
        previous?.track !== track ||
        now - previous.at > 3000 ||
        started.login ||
        now - Math.max(started.renewedAt, started.lastAttempt ?? 0) < KEEPALIVE_INTERVAL
    )
        return;

    started.lastAttempt = now;
    try {
        const reply = await axios.get(`${getServerUrl(current)}/api/keepalive/feishin`, {
            headers: { 'x-nd-authorization': `Bearer ${current.ndCredential}` },
            timeout: 10000,
        });
        if (session === started)
            acceptRenewal(reply, current, activeServer(current, started), started);
    } catch (error) {
        if (session !== started) return;
        const status = isAxiosError(error) ? error.response?.status : undefined;
        if (status === 404 || status === 405) started.lastAttempt = Infinity;
        logger.warn('Navidrome keepalive unavailable', { status });
    }
}

export function resetPlaybackProgress() {
    session.lastProgress = undefined;
}

function activeServer(server: Server, started: Session) {
    const active = useAuthStore.getState().currentServer;
    if (
        session !== started ||
        !active ||
        active.id !== server.id ||
        active.username !== server.username ||
        active.url !== server.url ||
        active.type !== ServerType.NAVIDROME
    ) {
        throw new NavidromeRequestError();
    }
    return active;
}

function requireSignIn(server: Server): never {
    const { actions } = useAuthStore.getState();
    actions.updateServer(server.id, { credential: '', ndCredential: undefined });
    actions.setCurrentServer(null);
    toast.error({ id: 'auth-failure', message: i18n.t('error.sessionExpiredError') });
    throw new NavidromeRequestError(401);
}

async function signIn(server: Server, started: Session): Promise<Server> {
    if (!server.savePassword || !settings) return requireSignIn(server);
    const password = await settings.passwordGet(server.id).catch(() => {
        logger.warn('Navidrome password storage unavailable');
        throw new NavidromeRequestError();
    });
    const current = activeServer(server, started);
    if (current.credential !== server.credential || current.ndCredential !== server.ndCredential)
        return current;
    if (!password) return requireSignIn(server);

    // 登录走独立请求，避免登录接口的 401 再次进入恢复流程。
    const reply = await axios
        .post(
            `${server.url.replace(/\/$/, '')}/auth/login`,
            { password, username: server.username },
            { timeout: 30000 },
        )
        .catch((error: unknown) => {
            const latest = activeServer(server, started);
            if (
                latest.credential !== server.credential ||
                latest.ndCredential !== server.ndCredential
            )
                return null;
            const status = isAxiosError(error) ? error.response?.status : undefined;
            logger.warn('Navidrome sign-in failed', { status });
            if (status === 401) return requireSignIn(server);
            throw new NavidromeRequestError(status);
        });
    const latest = activeServer(server, started);
    if (
        !reply ||
        latest.credential !== server.credential ||
        latest.ndCredential !== server.ndCredential
    )
        return latest;
    const { subsonicSalt, subsonicToken, token } = reply.data ?? {};
    if (![token, subsonicSalt, subsonicToken].every((v) => typeof v === 'string' && v.length > 0)) {
        throw new NavidromeRequestError(reply.status);
    }

    useAuthStore.getState().actions.updateServer(server.id, {
        credential: `u=${server.username}&s=${subsonicSalt}&t=${subsonicToken}`,
        ndCredential: token,
    });
    started.renewedAt = Date.now();
    return activeServer(server, started);
}
