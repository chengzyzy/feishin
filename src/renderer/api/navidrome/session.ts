import axios, { AxiosResponse, isAxiosError } from 'axios';
import isElectron from 'is-electron';

import i18n from '/@/i18n/i18n';
import { useAuthStore } from '/@/renderer/store/auth.store';
import { logger } from '/@/renderer/utils/logger';
import { toast } from '/@/shared/components/toast/toast';
import { ServerListItemWithCredential, ServerType } from '/@/shared/types/domain-types';

type Server = ServerListItemWithCredential;
type Session = {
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
            const header = reply.headers['x-nd-authorization'];
            if (
                typeof header === 'string' &&
                header &&
                latest.ndCredential === current.ndCredential &&
                latest.credential === current.credential
            ) {
                useAuthStore.getState().actions.updateServer(server.id, { ndCredential: header });
                started.renewedAt = Date.now();
            }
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
