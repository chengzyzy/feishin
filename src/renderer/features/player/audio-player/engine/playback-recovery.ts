type Playback = {
    position: number;
    server: string;
    status: 'paused' | 'playing' | 'stopped';
    track: string;
};

type RecoveryActions = {
    pause: () => void;
    play: () => void;
    prepare: (position: number, active: () => boolean) => Promise<boolean>;
    read: () => null | Playback;
};

export function createPlaybackRecovery({ pause, play, prepare, read }: RecoveryActions) {
    let pending: null | Playback = null;
    let preparing = false;
    let offline = false;
    let completedAt = -Infinity;

    const reset = () => {
        pending = null;
        preparing = false;
        offline = false;
    };

    function changed() {
        if (!pending) return;
        const now = read();
        if (
            !now ||
            now.status === 'stopped' ||
            now.track !== pending.track ||
            now.server !== pending.server
        ) {
            reset();
            return;
        }
        if (now.status === 'paused') {
            // 更换快照，使暂停前启动的异步加载不能继续播放。
            if (preparing) pending = { ...pending, status: 'paused' };
            preparing = false;
            return;
        }
        if (offline || preparing) return;
        preparing = true;
        const target = pending;
        const active = () => {
            const latest = read();
            return (
                target === pending &&
                latest?.status === 'playing' &&
                latest.track === target.track &&
                latest.server === target.server
            );
        };
        void prepare(target.position, active).then((ready) => {
            if (!active()) return;
            preparing = false;
            if (!ready) {
                pause();
                return;
            }
            reset();
            completedAt = Date.now();
            play();
        });
    }

    return {
        changed,
        interrupted() {
            const now = read();
            if (!now || now.status === 'stopped') return;
            offline = true;
            pending = { ...(pending ?? now) };
            preparing = false;
        },
        reconnect() {
            // 同一次唤醒的系统和浏览器通知可能先后到达。
            if (!pending && Date.now() - completedAt < 2000) return;
            offline = false;
            pending ??= read();
            changed();
        },
        reset,
        get waiting() {
            return !!pending;
        },
    };
}
